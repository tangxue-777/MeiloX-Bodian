'use strict';
// playback.resolve and playback.qualities.
//
// The host asks for one quality and, on UNAVAILABLE, asks again for a lower one,
// so a call only tries to deliver what was asked. What comes back is labelled by
// what it actually is, and a lower quality than asked is refused.
//
// Bodian's bit rates: 128 is the ordinary MP3; 20000 is its top tier (FLAC where
// the song has one, otherwise 320 kbps MP3); 2000 is FLAC; 320 tends to come
// back as 128.
//
// Two request forms are known. The plain one is tried first; the signed one (and
// for the lowest tier, the song's own `freeSign`) are fallbacks. Whether the
// account may play a song is Bodian's decision: when it says no, that is final,
// and preview clips are never passed off as the song.

const { define, send, done, fail } = require('../core/flow');
const { get, unwrap } = require('../api/client');
const { isObject, str, pick, uniq } = require('../lib/text');
const { numeric } = require('../model/ids');
const { firstUrl } = require('../model/urls');
const { deviceId } = require('../model/session');
const { signedIn, signedStep } = require('./session-op');
const { rows } = require('./common');

const AGENT = 'Dart/3.3 (dart:io)';
const URL_PATH = 'play/music/v2/audioUrl';
const LIFETIME_MS = 10 * 60 * 1000;
const RANK = { standard: 0, exhigh: 1, lossless: 2 };
const MIME = { mp3: 'audio/mpeg', flac: 'audio/flac', aac: 'audio/aac', m4a: 'audio/mp4' };
// Qualities Bodian has no counterpart for.
const ABSENT = ['jyeffect', 'sky', 'jymaster', 'dolby'];

function wanted(quality) {
  if (quality === 'exhigh') return { tier: 'exhigh', br: 20000, signedBr: '320kmp3', format: 'mp3' };
  if (quality === 'lossless' || quality === 'hires') {
    return { tier: 'lossless', br: quality === 'hires' ? 20000 : 2000, signedBr: '2000kflac', format: 'flac' };
  }
  return { tier: 'standard', br: 128, signedBr: '128kmp3', format: 'mp3' };
}

/** A request for the stream; `signed` picks the second form. */
function streamRequest(ctx, d, signed) {
  const query = { devId: deviceId(ctx), musicId: d.id };
  if (signed) {
    query.format = d.format;
    query.br = d.signedBr;
  } else query.br = d.br;
  query.freeSign = d.freeSign;
  return get(ctx, URL_PATH, query, { sign: signed, lenient: false });
}

const extensionOf = (url) => {
  const match = /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(url);
  return match ? match[1].toLowerCase() : '';
};

/** The stream an answer describes: {resource}, or {kind} saying why not. */
function read(data, d) {
  if (!isObject(data)) return { kind: 'server' };
  if (Number(data.status) === 3) return { kind: 'stream' };
  const url = firstUrl(data.audioHttpsUrl, data.audioUrl, data.url);
  if (!url) return { kind: 'server' };
  const format = str(data.format).toLowerCase() || extensionOf(url) || 'mp3';
  if (!MIME[format]) return { kind: 'server' };
  const bitrate = parseInt(str(pick(data.bitrate, data.br)), 10) || 0;
  const actual = format === 'flac' ? 'lossless' : bitrate >= 320 ? 'exhigh' : 'standard';
  if (RANK[actual] < RANK[d.tier]) return { kind: 'lower' };
  return {
    resource: {
      uri: url,
      quality: actual,
      headers: { 'user-agent': AGENT },
      mimeType: MIME[format],
      expiresAtMs: Date.now() + LIFETIME_MS,
      contentId: 'bodian-' + d.id + '-' + actual,
      cachePolicy: 'NO_STORE',
    },
  };
}

/** The end of the chain. Only the lowest tier can say the account is refused. */
const refused = (d) =>
  fail('UNAVAILABLE', d.denied && d.tier === 'standard' ? 'PLAYBACK_RESTRICTED' : undefined);

/**
 * Turns one answer into the next step: done when it is a stream, an end when
 * nothing further can change the result, otherwise `otherwise(kind)`.
 */
function judge(response, d, ctx, otherwise) {
  const r = unwrap(response, ctx);
  if (!r.ok && (r.kind === 'network' || r.kind === 'auth')) return r.out;
  const found = r.ok ? read(r.data, d) : { kind: r.kind };
  if (found.resource) return done(found.resource);
  // The server chose a lower quality; asking another way will not change that.
  if (found.kind === 'lower') return fail('UNAVAILABLE');
  if (found.kind === 'stream') d.denied = true;
  return otherwise(found.kind);
}

const songInfo = (ctx, d) => get(ctx, 'service/music/info', { musicId: d.id });

function freeSignOf(data) {
  const raw = str(isObject(data) ? pick(data.freeSign, data.fsig) : '');
  try {
    return decodeURIComponent(raw);
  } catch (_) {
    return raw;
  }
}

define('playback.resolve', {
  start: signedIn((params, ctx) => {
    const id = numeric(params.trackId);
    if (!id) return fail('NOT_FOUND');
    if (ABSENT.indexOf(params.quality) >= 0) return fail('UNAVAILABLE');
    const d = Object.assign({ id, freeSign: '' }, wanted(params.quality));
    return send(streamRequest(ctx, d, false), 'plain', d);
  }),
  steps: {
    plain: signedStep((response, d, ctx) => judge(response, d, ctx, (kind) => {
      // The lowest tier is the one that has to work, so it gets the longer chain.
      if (d.tier === 'standard') return send(songInfo(ctx, d), 'info', d);
      return kind === 'stream' ? refused(d) : send(streamRequest(ctx, d, true), 'signed', d);
    })),
    info: signedStep((response, d, ctx) => {
      const r = unwrap(response, ctx);
      if (!r.ok && (r.kind === 'network' || r.kind === 'auth')) return r.out;
      d.freeSign = r.ok ? freeSignOf(r.data) : '';
      return d.freeSign ? send(streamRequest(ctx, d, false), 'free', d) : send(streamRequest(ctx, d, true), 'signed', d);
    }),
    free: signedStep((response, d, ctx) =>
      judge(response, d, ctx, () => send(streamRequest(ctx, d, true), 'signed', d))),
    signed: signedStep((response, d, ctx) => judge(response, d, ctx, () => refused(d))),
  },
});

/** The host's quality names for the files a song is listed with. */
function qualitiesOf(data) {
  const audios = rows(data, 'audios');
  if (!audios.length) return ['standard', 'exhigh', 'lossless'];
  const found = ['standard'];
  for (const audio of audios) {
    if (!isObject(audio)) continue;
    const bitrate = parseInt(str(audio.bitrate), 10) || 0;
    if (str(audio.format).toLowerCase() === 'flac') found.push('lossless', 'exhigh');
    else if (bitrate >= 320) found.push('exhigh');
  }
  return uniq(found).sort((a, b) => RANK[a] - RANK[b]);
}

define('playback.qualities', {
  start(params, ctx) {
    const id = numeric(params.trackId);
    return id ? send(songInfo(ctx, { id }), 'info', null) : done([]);
  },
  steps: {
    info(response, d, ctx) {
      const r = unwrap(response, ctx);
      return r.ok ? done(qualitiesOf(r.data)) : r.out;
    },
  },
});
