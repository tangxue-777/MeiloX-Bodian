// 波点音乐 source for MeiloX 0.2.1. Generated from src/ by build.mjs.
// SPDX-License-Identifier: MIT
(function () {
'use strict';
var modules = {
'main': function (module, exports, require) {
// Entry point: registers every operation and hands the host what it calls,
// sourcePlugin.<operation>(params, context) and sourcePlugin.onResponse(...).

const { start, resume, operations } = require('core/flow');

require('ops/search');
require('ops/catalog');
require('ops/browse');
require('ops/detail');
require('ops/library');
require('ops/edit');
require('ops/account');
require('ops/login');
require('ops/playback');
require('ops/lyrics');

const plugin = {
  onResponse: (operation, response, state, context) => resume(operation, response, state, context),
};
for (const name of Object.keys(operations)) plugin[name] = (params, context) => start(name, params, context);

globalThis.sourcePlugin = plugin;
},
'core/flow': function (module, exports, require) {
// The host talks to a source in turns: it calls an operation, the operation
// either answers or asks for one HTTP request, the host performs it and calls
// onResponse with the result, and so on (at most four requests per operation).
// This module turns that into steps. An operation is
//
//   { start(params, ctx) -> Outcome, steps: { name(response, data, ctx) -> Outcome } }
//
// and an Outcome is one of
//
//   done(value[, storage])      answer; `storage` replaces the stored values
//   send(request, step, data)   perform `request`, then run steps[step] with `data`
//   fail(error[, reason])       end the operation with a host error code
//
// `data` travels through the host as JSON (the host caps it at 64 KiB), so it
// carries ids and small results, never credentials: every evaluation re-reads
// the session from storage instead.

const { sessionUid } = require('model/session');

const done = (value, storage) => ({ k: 'done', value, storage });
const send = (request, step, data) => ({ k: 'send', request, step, data });
const fail = (error, reason) => ({ k: 'fail', error, reason });

const operations = Object.create(null);

// The host allows an operation this many requests.
const MAX_REQUESTS = 4;
const NO_ANSWER = { status: 0, headers: {}, body: '', error: 'NETWORK' };

// The app's HTTP client does not retry by itself, so one failed connection would
// reach the listener as an error. api/client.js marks every read that has nothing
// to fall back on with `retry`, and such a read is sent once more before the
// failure is believed. Writes are never resent: the first one may have arrived.
let rebuild = null;
const onRetry = (build) => { rebuild = build; };

function define(name, operation) {
  operations[name] = operation;
  return operation;
}

// `sent` counts the requests this operation has made so far.
function render(operation, outcome, ctx, sent) {
  if (!outcome || typeof outcome.k !== 'string') return { error: 'INVALID_RESPONSE' };
  if (outcome.k === 'done') {
    const value = outcome.value === undefined ? null : outcome.value;
    return outcome.storage ? { result: value, storage: outcome.storage } : value;
  }
  if (outcome.k === 'send') {
    const request = Object.assign({}, outcome.request);
    const retry = request.retry;
    delete request.retry;
    const data = outcome.data === undefined ? null : outcome.data;
    if (sent >= MAX_REQUESTS) {
      // Only a resent read can use up the allowance early. An optional request
      // is then treated as unanswered; a required one ends the operation.
      if (!request.errorResponse || retry) return { error: 'NETWORK' };
      return render(operation, guarded(() => operation.steps[outcome.step](NO_ANSWER, data, ctx)), ctx, sent);
    }
    const state = { s: outcome.step, d: data, u: sessionUid(ctx), n: sent + 1 };
    if (retry) state.r = retry;
    return { request, state };
  }
  return outcome.reason ? { error: outcome.error, reason: outcome.reason } : { error: outcome.error };
}

// An exception inside a plugin is reported by the host as a plugin failure and
// counts against the source, so unexpected data is turned into an ordinary
// INVALID_RESPONSE instead. Tests set globalThis.__BODIAN_DEBUG__ to see them.
function guarded(run) {
  try {
    return run();
  } catch (error) {
    if (globalThis.__BODIAN_DEBUG__) throw error;
    return fail('INVALID_RESPONSE');
  }
}

function start(name, params, ctx) {
  const operation = operations[name];
  if (!operation) return { error: 'UNSUPPORTED' };
  const input = params && typeof params === 'object' ? params : {};
  return render(operation, guarded(() => operation.start(input, ctx)), ctx, 0);
}

function resume(name, response, state, ctx) {
  const operation = operations[name];
  if (!operation || !state || typeof state !== 'object') return { error: 'INVALID_RESPONSE' };
  const step = typeof state.s === 'string' ? operation.steps[state.s] : undefined;
  if (!step) return { error: 'INVALID_RESPONSE' };
  // The login this operation began under is not the one in storage any more
  // (someone signed in or out meanwhile): its answer would be for the wrong account.
  if ((state.u || '') !== sessionUid(ctx)) return { error: 'CANCELLED' };
  const sent = Number(state.n) || 1;
  if (state.r && response && response.status === 0) {
    if (sent >= MAX_REQUESTS) return { error: response.error === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK' };
    return render(operation, guarded(() => send(rebuild(ctx, state.r), state.s, state.d)), ctx, sent);
  }
  return render(operation, guarded(() => step(response, state.d, ctx)), ctx, sent);
}

module.exports = { done, send, fail, define, start, resume, operations, onRetry };
},
'model/session': function (module, exports, require) {
// What the plugin remembers between operations, and how it identifies the
// device. Storage layout:
//
//   session  (listed in manifest.sessionKeys) {"uid","token","devid"}; written
//            only when a QR login completes and cleared on logout. Nothing
//            volatile may live here: the host treats any change to a session
//            key as a different login and drops what it cached for the old one.
//   profile  display data refreshed by account.get (nickname, avatar,
//            membership); free to change without invalidating anything.

const { md5 } = require('lib/md5');
const { isObject, plain, label } = require('lib/text');
const { safeUrl } = require('model/urls');

const UID = /^[1-9][0-9]{0,17}$/;
const DEVID = /^[0-9a-f]{32}$/;
const TOKEN = /^[\x21-\x7e]{1,512}$/;

function parseJson(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const value = JSON.parse(raw);
    return isObject(value) ? value : null;
  } catch (_) {
    return null;
  }
}

/** The stored login as {uid, token, devid}, or null when signed out. */
function readSession(ctx) {
  const value = parseJson(ctx && ctx.storage && ctx.storage.session);
  if (!value) return null;
  if (typeof value.uid !== 'string' || !UID.test(value.uid)) return null;
  if (typeof value.token !== 'string' || !TOKEN.test(value.token)) return null;
  if (typeof value.devid !== 'string' || !DEVID.test(value.devid)) return null;
  return { uid: value.uid, token: value.token, devid: value.devid };
}

/** Serialised with a fixed key order so an unchanged login is byte-identical. */
function encodeSession(session) {
  return JSON.stringify({ uid: session.uid, token: session.token, devid: session.devid });
}

/** The uid of the stored login, or '' when signed out. */
function sessionUid(ctx) {
  const session = readSession(ctx);
  return session ? session.uid : '';
}

/**
 * Bodian binds a token to the device id it was issued to. Before a login the id
 * is derived from this installation, so it is the same on every evaluation; at
 * login it is copied into the session and used from then on.
 */
function guestDevid(ctx) {
  const id = ctx && ctx.device && ctx.device.installationId;
  return md5('meilox-bodian:' + (typeof id === 'string' && id ? id : 'unknown'));
}

function deviceId(ctx) {
  const session = readSession(ctx);
  return session ? session.devid : guestDevid(ctx);
}

/** Opaque, changes with the login but reveals nothing usable about the token. */
function sessionRevision(session) {
  return md5('revision:' + session.uid + ':' + session.token).slice(0, 16);
}

function readProfile(ctx) {
  return parseJson(ctx && ctx.storage && ctx.storage.profile) || {};
}

const PAY_FLAGS = ['isVip', 'isVipBoolean', 'payVipType', 'actVipType', 'vipType'];

/** When the membership in a pay block runs out, in ms; 0 when it does not say. */
function expiryOf(pay) {
  const p = isObject(pay) ? pay : {};
  let latest = 0;
  for (const raw of [p.payExpireDate, p.actExpireDate, p.expireDate]) {
    let at = Number(raw);
    if (!Number.isFinite(at) && typeof raw === 'string') at = Date.parse(raw);
    if (!(at > 0)) continue;
    latest = Math.max(latest, at < 1e11 ? at * 1000 : at); // seconds or milliseconds
  }
  return latest;
}

/** Wire profile fields -> what is cached under `profile`. */
function profileFrom(user, pay) {
  const u = isObject(user) ? user : {};
  const out = { n: plain(u.nickname, 200), a: plain(u.headImg, 2048) };
  const vip = membershipOf(u, pay);
  if (vip !== undefined) out.v = vip;
  const until = expiryOf(pay);
  if (until) out.x = until;
  return out;
}

/**
 * Which membership to believe, the profile just read or the one remembered.
 * account.get reads a public profile, which may leave the pay block out, so its
 * bare "not a member" does not cancel a period the login reported that has not
 * run out. A pay block that says so does, and so does the date.
 */
function settleMembership(fresh, pay, known, now) {
  const running = known.x > now;
  if (fresh.v) return { v: fresh.v, x: fresh.x || (running ? known.x : undefined) };
  if (fresh.v === null) {
    const stated = isObject(pay) && PAY_FLAGS.some((f) => pay[f] !== undefined && pay[f] !== null);
    return !stated && known.v && running ? { v: known.v, x: known.x } : { v: null };
  }
  return known.v && known.x && !running ? { v: null } : { v: known.v, x: known.x };
}

const yes = (v) => v === true || v === 1 || v === '1' || v === 'true';

/**
 * Membership from whatever the server sent: undefined when it said nothing
 * either way, null when the account has none, {label} when it has one.
 */
function membershipOf(user, pay) {
  const u = isObject(user) ? user : {};
  const p = isObject(pay) ? pay : {};
  const flags = [u.isVip, p.isVipBoolean, p.isVip].filter((v) => v !== undefined && v !== null);
  const kinds = [p.payVipType, p.actVipType, p.vipType, u.vipType, u.payVipType].filter((v) => v !== undefined && v !== null);
  if (!flags.length && !kinds.length) return undefined;
  const active = flags.some(yes) || kinds.some((v) => Number(v) > 0);
  if (!active) return null;
  const named = plain(u.vipName || p.vipName, 64);
  if (named) return { label: named };
  const paid = Number(p.payVipType) > 0;
  const activity = Number(p.actVipType) > 0;
  return { label: !paid && activity ? '活动会员' : '波点会员' };
}

/** The Account the host wants, from the live profile and whatever is cached. */
function accountOf(session, user, pay, cached, now) {
  const fresh = profileFrom(user, pay);
  const known = cached || {};
  const membership = settleMembership(fresh, pay, known, now);
  const merged = { n: fresh.n || known.n || '', a: fresh.a || known.a || '', v: membership.v, x: membership.x };
  const account = {
    accountId: session.uid,
    displayName: label(merged.n, '波点用户 ' + session.uid, 200),
    sessionRevision: sessionRevision(session),
  };
  const avatar = safeUrl(merged.a);
  if (avatar) account.avatarUrl = avatar;
  if (merged.v === null) account.membership = null;
  else if (isObject(merged.v) && merged.v.label) account.membership = { label: label(merged.v.label, '波点会员', 64) };
  return { account, profile: merged };
}

/** Storage as it should be after signing out. */
function signedOutStorage(storage) {
  const next = Object.assign({}, storage || {});
  delete next.profile;
  delete next.qr;
  next.session = '';
  return next;
}

module.exports = {
  readSession, encodeSession, sessionUid, guestDevid, deviceId, sessionRevision,
  readProfile, profileFrom, membershipOf, accountOf, signedOutStorage,
};
},
'lib/md5': function (module, exports, require) {
// MD5 (RFC 1321). Bodian signs some requests with it and QuickJS has no crypto.
// The round constants are the usual floor(2^32 * abs(sin(i + 1))), written out
// so that no engine's libm can disagree about them; test/lib.test.mjs checks
// the whole function against node:crypto.

const { utf8Bytes } = require('lib/text');

const K = [
  0xd76aa478 | 0, 0xe8c7b756 | 0, 0x242070db | 0, 0xc1bdceee | 0, 0xf57c0faf | 0, 0x4787c62a | 0, 0xa8304613 | 0, 0xfd469501 | 0,
  0x698098d8 | 0, 0x8b44f7af | 0, 0xffff5bb1 | 0, 0x895cd7be | 0, 0x6b901122 | 0, 0xfd987193 | 0, 0xa679438e | 0, 0x49b40821 | 0,
  0xf61e2562 | 0, 0xc040b340 | 0, 0x265e5a51 | 0, 0xe9b6c7aa | 0, 0xd62f105d | 0, 0x02441453 | 0, 0xd8a1e681 | 0, 0xe7d3fbc8 | 0,
  0x21e1cde6 | 0, 0xc33707d6 | 0, 0xf4d50d87 | 0, 0x455a14ed | 0, 0xa9e3e905 | 0, 0xfcefa3f8 | 0, 0x676f02d9 | 0, 0x8d2a4c8a | 0,
  0xfffa3942 | 0, 0x8771f681 | 0, 0x6d9d6122 | 0, 0xfde5380c | 0, 0xa4beea44 | 0, 0x4bdecfa9 | 0, 0xf6bb4b60 | 0, 0xbebfbc70 | 0,
  0x289b7ec6 | 0, 0xeaa127fa | 0, 0xd4ef3085 | 0, 0x04881d05 | 0, 0xd9d4d039 | 0, 0xe6db99e5 | 0, 0x1fa27cf8 | 0, 0xc4ac5665 | 0,
  0xf4292244 | 0, 0x432aff97 | 0, 0xab9423a7 | 0, 0xfc93a039 | 0, 0x655b59c3 | 0, 0x8f0ccc92 | 0, 0xffeff47d | 0, 0x85845dd1 | 0,
  0x6fa87e4f | 0, 0xfe2ce6e0 | 0, 0xa3014314 | 0, 0x4e0811a1 | 0, 0xf7537e82 | 0, 0xbd3af235 | 0, 0x2ad7d2bb | 0, 0xeb86d391 | 0,
];

const SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

function hexLE(word) {
  let out = '';
  for (let i = 0; i < 4; i++) out += ((word >>> (i * 8)) & 255).toString(16).padStart(2, '0');
  return out;
}

/** MD5 of a string (as UTF-8) or of an array of bytes, as lowercase hex. */
function md5(input) {
  const msg = typeof input === 'string' ? utf8Bytes(input) : input;
  const n = msg.length;
  const blocks = ((n + 8) >>> 6) + 1;
  const total = blocks * 16;
  const words = new Int32Array(total);
  for (let i = 0; i < n; i++) words[i >> 2] |= msg[i] << ((i & 3) << 3);
  words[n >> 2] |= 0x80 << ((n & 3) << 3);
  words[total - 2] = n << 3;
  words[total - 1] = Math.floor(n / 0x20000000);

  let a0 = 0x67452301 | 0;
  let b0 = 0xefcdab89 | 0;
  let c0 = 0x98badcfe | 0;
  let d0 = 0x10325476 | 0;
  for (let off = 0; off < total; off += 16) {
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f;
      let g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      f = (f + a + K[i] + words[off + g]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + ((f << SHIFT[i]) | (f >>> (32 - SHIFT[i])))) | 0;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  return hexLE(a0) + hexLE(b0) + hexLE(c0) + hexLE(d0);
}

module.exports = { md5 };
},
'lib/text': function (module, exports, require) {
// Small, dependency-free text and value helpers. The QuickJS runtime has no
// TextEncoder, atob, URL or Intl, so everything here is plain ECMAScript.

/**
 * Replaces unpaired surrogates, which encodeURIComponent would throw on.
 * Written as a loop because older QuickJS builds lack regex lookbehind.
 */
function wellFormed(value) {
  const text = String(value);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) out += text[i];
    else {
      const d = c < 0xdc00 ? text.charCodeAt(i + 1) : NaN;
      if (d >= 0xdc00 && d <= 0xdfff) out += text[i] + text[++i];
      else out += '\uFFFD';
    }
  }
  return out;
}

/** UTF-8 bytes of a string, as an array of numbers. */
function utf8Bytes(input) {
  const text = wellFormed(input);
  const out = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      cp = 0x10000 + ((cp - 0xd800) << 10) + (text.charCodeAt(++i) - 0xdc00);
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return out;
}

/** Lenient UTF-8 decoder: malformed sequences become U+FFFD. */
function utf8Decode(bytes) {
  let out = '';
  const n = bytes.length;
  for (let i = 0; i < n;) {
    const b = bytes[i++];
    let cp = 0xfffd;
    if (b < 0x80) cp = b;
    else if (b >= 0xc2 && b < 0xe0 && i < n && (bytes[i] & 0xc0) === 0x80) {
      cp = ((b & 0x1f) << 6) | (bytes[i++] & 63);
    } else if (b >= 0xe0 && b < 0xf0 && i + 1 < n && (bytes[i] & 0xc0) === 0x80 && (bytes[i + 1] & 0xc0) === 0x80) {
      cp = ((b & 0x0f) << 12) | ((bytes[i] & 63) << 6) | (bytes[i + 1] & 63);
      i += 2;
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
    } else if (b >= 0xf0 && b < 0xf5 && i + 2 < n && (bytes[i] & 0xc0) === 0x80 &&
      (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80) {
      cp = ((b & 0x07) << 18) | ((bytes[i] & 63) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63);
      i += 3;
      if (cp < 0x10000 || cp > 0x10ffff) cp = 0xfffd;
    }
    if (cp > 0xffff) {
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else out += String.fromCharCode(cp);
  }
  return out;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A string when given a string or a finite number, otherwise the fallback. */
function str(value, fallback) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback === undefined ? '' : fallback;
}

/** Cuts to at most `max` UTF-16 units without splitting a surrogate pair. */
function clip(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

/** Trimmed, never-empty text, capped at `max` units. */
function label(value, fallback, max) {
  const text = clip(str(value).trim(), max || 1000);
  return text || fallback;
}

/** Trimmed text that may be empty. */
function plain(value, max) {
  return clip(str(value).trim(), max || 1000);
}

/** A non-negative integer; anything else becomes the fallback. */
function count(value, fallback) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return fallback === undefined ? 0 : fallback;
  return Math.min(Math.round(n), 2147483647);
}

/** The first argument that is neither undefined nor null. */
function pick(...values) {
  for (const v of values) if (v !== undefined && v !== null) return v;
  return undefined;
}

const uniq = (items) => Array.from(new Set(items));

module.exports = { wellFormed, utf8Bytes, utf8Decode, isObject, str, clip, label, plain, count, pick, uniq };
},
'model/urls': function (module, exports, require) {
// Image and link URLs. The host only opens https on port 443 to hosts the
// manifest grants, and drops anything else, so URLs are normalised here rather
// than sent on to be dropped.

const { str } = require('lib/text');

const HOST = /^https?:\/\/([^/?#:@]+)(?::(\d+))?(?=[/?#]|$)/i;

/**
 * An https URL (kuwo.cn hosts are upgraded from http), or undefined. Protocol
 * relative URLs are accepted because Bodian's image fields sometimes use them.
 */
function safeUrl(value) {
  let url = str(value).trim();
  if (!url || url.length > 8192 || /[\u0000-\u001f\u007f\s]/.test(url)) return undefined;
  if (url.startsWith('//')) url = 'https:' + url;
  const match = HOST.exec(url);
  if (!match) return undefined;
  const host = match[1].toLowerCase();
  if (/^https:/i.test(url)) return match[2] && match[2] !== '443' ? undefined : url;
  if (host === 'kuwo.cn' || host.endsWith('.kuwo.cn')) {
    if (match[2] && match[2] !== '80') return undefined;
    const rest = url.slice(match[0].length);
    return 'https://' + host + rest;
  }
  return undefined;
}

/** The first of the candidates that is a usable URL, or undefined. */
function firstUrl(...values) {
  for (const value of values) {
    const url = safeUrl(value);
    if (url) return url;
  }
  return undefined;
}

module.exports = { safeUrl, firstUrl };
},
'ops/search': function (module, exports, require) {
// catalog.search: songs, albums, artists and playlists. Bodian's search pages
// are numbered from 0 (the other lists count from 1).

const { define, send, done } = require('core/flow');
const { get, unwrap } = require('api/client');
const { position, pageSize, page } = require('core/paging');
const { plain } = require('lib/text');
const { mapTrack, mapAlbum, mapArtist, mapPlaylist, mapAll, tagged } = require('model/map');
const { rows, totalOf } = require('ops/common');

const KINDS = {
  track: { path: 'music', map: mapTrack },
  album: { path: 'album', map: mapAlbum },
  artist: { path: 'artist', map: mapArtist },
  playlist: { path: 'playlist', map: mapPlaylist },
};
const MAX_SIZE = 50;

define('catalog.search', {
  start(params, ctx) {
    const type = Object.prototype.hasOwnProperty.call(KINDS, params.type) ? params.type : 'track';
    const keyword = plain(params.query, 200);
    if (!keyword) return done({ items: [], hasMore: false });
    const { offset, limit } = position(params);
    const size = pageSize(offset, limit, MAX_SIZE);
    const query = { pn: offset / size, rn: size, keyword, correct: 1 };
    return send(get(ctx, 'search/' + KINDS[type].path + '/list', query), 'page', { type, offset, size });
  },
  steps: {
    page(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const list = rows(r.data, 'resultList').slice(0, d.size);
      const items = mapAll(list, KINDS[d.type].map).map((value) => tagged(d.type, value));
      return done(page(items, d.offset, list.length, d.size, totalOf(r.data)));
    },
  },
});
},
'api/client': function (module, exports, require) {
// Requests to Bodian's API (https://bd-api.kuwo.cn/api/...) and the reading of
// its answers. Every answer is JSON shaped {code, msg, data}; code 200 is
// success. Two request shapes exist:
//
//   plain    uid and token in the query and in headers; used by almost
//            everything.
//   signed   plain plus a timestamp and a `sign` query parameter, used by the
//            player and one fallback path (see ops/playback.js).
//
// A token only works with the device id it was issued to, so the device id
// header always comes from model/session.js.

const { md5 } = require('lib/md5');
const { encodeQuery } = require('lib/qs');
const { isObject, str } = require('lib/text');
const { readSession, guestDevid, deviceId } = require('model/session');
const { fail, onRetry } = require('core/flow');

const ORIGIN = 'https://bd-api.kuwo.cn';
const AGENT = 'Dart/3.3 (dart:io)';
const CLIENT_HEADERS = {
  plat: 'win', channel: 'W1', ver: '1.1.7', svrver: '13', 'api-ver': 'application/json', brand: 'Windows', net: 'wifi',
};

// Answers that mean "this login is not (or no longer) valid".
const SIGNED_OUT = [-101, 11012];
// Answers that mean "this account may not stream this song".
const NO_STREAM = [20012, 20018, 20019];

/** Bodian's own request signature, see signature() in the tests for a worked example. */
function signature(path, query, bodyText) {
  const letters = query.split('').filter((c) => /[A-Za-z0-9]/.test(c)).sort().join('');
  let seed = 'kuwotest' + letters;
  if (bodyText) seed += md5(bodyText + 'kuwotest');
  return md5(seed + path);
}

/**
 * Builds a host request.
 *
 *   spec.method   GET (default), POST, PUT, DELETE
 *   spec.path     under /api/, no leading slash
 *   spec.query    object, appended before uid/token
 *   spec.body     object, sent as JSON
 *   spec.auth     'session' (default): stored login if there is one, else none
 *                 'login': no stored login, uid=-1 as the sign-in endpoints expect
 *   spec.sign     add timestamp and sign
 *   spec.lenient  let the host hand network failures back as responses
 *   spec.final    do not resend a GET that fails (set on the resent one)
 */
function request(ctx, spec) {
  const login = spec.auth === 'login';
  const session = login ? null : readSession(ctx);
  const devid = login ? guestDevid(ctx) : deviceId(ctx);

  const query = Object.assign({}, spec.query);
  if (login) {
    query.uid = '-1';
    query.token = '';
  } else if (session) {
    query.uid = session.uid;
    query.token = session.token;
  }
  const path = '/api/' + spec.path;
  const bodyText = spec.body === undefined ? '' : JSON.stringify(spec.body);

  if (spec.sign) query.timestamp = String(Date.now());
  let text = encodeQuery(query);
  if (spec.sign) text += (text ? '&' : '') + 'sign=' + signature(path, text, bodyText);

  const headers = Object.assign({ 'user-agent': AGENT }, CLIENT_HEADERS, { devid, qimei36: devid });
  if (session) {
    headers.uid = session.uid;
    headers.token = session.token;
  }
  if (bodyText) headers['content-type'] = 'application/json';

  const out = { url: ORIGIN + path + (text ? '?' + text : ''), method: spec.method || 'GET', headers };
  if (bodyText) out.body = bodyText;
  if (spec.lenient) out.errorResponse = true;
  else if (out.method === 'GET' && !spec.final) {
    out.errorResponse = true;
    out.retry = spec;
  }
  return out;
}

onRetry((ctx, spec) => request(ctx, Object.assign({}, spec, { final: true })));

const get = (ctx, path, query, extra) => request(ctx, Object.assign({ path, query }, extra));
const post = (ctx, path, body, extra) => request(ctx, Object.assign({ method: 'POST', path, body }, extra));
const put = (ctx, path, body, extra) => request(ctx, Object.assign({ method: 'PUT', path, body }, extra));
const del = (ctx, path, body, extra) => request(ctx, Object.assign({ method: 'DELETE', path, body }, extra));

function parseBody(response) {
  const body = response && typeof response.body === 'string' ? response.body : '';
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch (_) {
    return null;
  }
}

/**
 * Reads a response.
 *   { ok: true, data, code }
 *   { ok: false, kind, code, out }   `out` is the Outcome that ends the
 *                                    operation; `kind` lets a step decide to try
 *                                    something else first:
 *     'network'  no usable HTTP answer      'auth'    login missing or expired
 *     'bad'      not Bodian's JSON          'stream'  account may not stream it
 *     'missing'  404                        'server'  any other refusal
 */
function unwrap(response, ctx) {
  const signedIn = !!readSession(ctx);
  const noAuth = () => fail(signedIn ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED');
  const status = response && typeof response.status === 'number' ? response.status : 0;

  if (status === 0) {
    const timeout = response && response.error === 'TIMEOUT';
    return { ok: false, kind: 'network', code: 0, out: fail(timeout ? 'TIMEOUT' : 'NETWORK') };
  }
  const json = parseBody(response);
  const code = isObject(json) ? Number(json.code) : NaN;

  if (status < 200 || status >= 300) {
    if (status === 401 || SIGNED_OUT.indexOf(code) >= 0) return { ok: false, kind: 'auth', code: status, out: noAuth() };
    if (status === 404) return { ok: false, kind: 'missing', code: status, out: fail('NOT_FOUND') };
    if (status === 403) return { ok: false, kind: 'server', code: status, out: fail('UNAVAILABLE') };
    return { ok: false, kind: 'network', code: status, out: fail('NETWORK') };
  }
  if (!isObject(json) || Number.isNaN(code)) return { ok: false, kind: 'bad', code: 0, out: fail('INVALID_RESPONSE') };
  if (code === 200) return { ok: true, code, data: json.data === undefined ? null : json.data, msg: str(json.msg) };
  if (SIGNED_OUT.indexOf(code) >= 0) return { ok: false, kind: 'auth', code, out: noAuth() };
  if (NO_STREAM.indexOf(code) >= 0) return { ok: false, kind: 'stream', code, out: fail('UNAVAILABLE') };
  return { ok: false, kind: 'server', code, msg: str(json.msg), out: fail('UNAVAILABLE') };
}

module.exports = { request, get, post, put, del, unwrap, signature, SIGNED_OUT, NO_STREAM, ORIGIN };
},
'lib/qs': function (module, exports, require) {
// Query strings the way Python's urllib.parse.urlencode writes them. Bodian's
// request signature is computed over the query text, so the text that is signed
// has to be exactly the text that is sent.

const { wellFormed } = require('lib/text');

/** quote_plus: unreserved characters are letters, digits and _.-~ ; space is +. */
function quote(value) {
  return encodeURIComponent(wellFormed(value))
    .replace(/%20/g, '+')
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** key=value pairs in insertion order; undefined and null values are skipped. */
function encodeQuery(params) {
  const parts = [];
  for (const key of Object.keys(params || {})) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    parts.push(quote(key) + '=' + quote(value));
  }
  return parts.join('&');
}

module.exports = { quote, encodeQuery };
},
'core/paging': function (module, exports, require) {
// The host pages with {offset, limit, cursor}; Bodian pages with a page number
// and a page size. Cursors here are the offset of the next unread row, and the
// page size is chosen to divide that offset, so every host page is one request.

const { count } = require('lib/text');

function position(params) {
  const p = params || {};
  const cursor = typeof p.cursor === 'string' && /^[0-9]{1,9}$/.test(p.cursor) ? Number(p.cursor) : null;
  return {
    offset: cursor !== null ? cursor : count(p.offset, 0),
    limit: Math.max(1, Math.min(count(p.limit, 30), 1000)),
  };
}

/** The largest page size up to min(limit, max) that divides `offset`. */
function pageSize(offset, limit, max) {
  let size = Math.max(1, Math.min(limit, max));
  while (offset % size !== 0) size--;
  return size;
}

/**
 * A host page built from one Bodian page. `consumed` counts the rows the server
 * sent, including any that were skipped as unusable.
 */
function page(items, offset, consumed, size, total) {
  const next = offset + consumed;
  const more = items.length > 0 && (total > 0 ? next < total : consumed >= size);
  return more ? { items, hasMore: true, nextCursor: String(next) } : { items, hasMore: false };
}

module.exports = { position, pageSize, page };
},
'model/map': function (module, exports, require) {
// Bodian's objects -> the shapes the host validates. The host rejects a whole
// page over one bad field (a blank title, a number where a string is wanted), so
// every mapper returns null for an object it cannot make valid, and leaves out
// optional fields rather than sending empty ones.
//
// Field names differ between Bodian's endpoints (`name`/`songName`,
// `musicCount`/`musicnum`, `artists[]`/`artist`+`artistId`), so each is read
// under all the names it is known by.

const { isObject, str, label, plain, count, pick } = require('lib/text');
const { firstUrl } = require('model/urls');
const { numeric, playlistId, SOURCE_CHART } = require('model/ids');

const EDITABLE = ['update', 'delete', 'addTracks', 'removeTracks'];
const MAX_DURATION_SECONDS = 24 * 60 * 60;

/** Song ids are sometimes written "MUSIC_123". */
function songId(value) {
  return numeric(typeof value === 'string' ? value.replace(/^MUSIC_/, '') : value);
}

function addPerson(out, name, id) {
  const text = label(name, '', 200);
  if (!text || out.length >= 50) return;
  const artistId = numeric(id);
  out.push(artistId ? { name: text, artistId } : { name: text });
}

/** `artists: [{id, name}]`, or the single `artist` + `artistId` pair. */
function artistsOf(wire) {
  const out = [];
  if (Array.isArray(wire.artists)) {
    for (const entry of wire.artists) {
      if (isObject(entry)) addPerson(out, entry.name, pick(entry.id, entry.artistId));
      else addPerson(out, entry);
    }
  }
  if (!out.length) addPerson(out, wire.artist, wire.artistId);
  return out;
}

/** Adds `key` when the value is worth sending. */
function set(target, key, value) {
  if (value !== undefined && value !== null && value !== '') target[key] = value;
}

/** "2024-03-01..." as milliseconds, or undefined. */
function dateMs(value) {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(str(value).trim());
  if (!match) return undefined;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const ms = Date.UTC(Number(match[1]), month - 1, day);
  return ms >= 0 ? ms : undefined;
}

/** A count only when the server sent one: 0 would claim the list is empty. */
function known(value) {
  const n = count(value, -1);
  return n < 0 ? undefined : n;
}

function mapTrack(wire) {
  if (!isObject(wire)) return null;
  const trackId = songId(pick(wire.id, wire.rid, wire.musicId));
  if (!trackId) return null;
  const artists = artistsOf(wire);
  const track = {
    trackId,
    title: label(pick(wire.name, wire.songName), '未知歌曲', 1000),
    artists: artists.length ? artists : [{ name: '未知艺人' }],
    durationMs: Math.min(count(wire.duration, 0), MAX_DURATION_SECONDS) * 1000,
  };
  const albumId = numeric(wire.albumId);
  const albumTitle = plain(pick(wire.album, wire.albumName), 500);
  if (albumId || albumTitle) track.album = albumId ? { title: albumTitle, albumId } : { title: albumTitle };
  set(track, 'artworkUrl', firstUrl(wire.albumPic, wire.pic, wire.albumPic120));
  return track;
}

function mapAlbum(wire) {
  if (!isObject(wire)) return null;
  const albumId = numeric(pick(wire.albumId, wire.id));
  if (!albumId) return null;
  const album = { albumId, title: label(pick(wire.album, wire.name), '未知专辑', 1000) };
  const artists = artistsOf(wire);
  if (artists.length) album.artists = artists;
  set(album, 'artworkUrl', firstUrl(wire.albumPic, wire.pic, wire.albumPic120));
  set(album, 'trackCount', known(pick(wire.musicCount, wire.musicnum, wire.total)));
  set(album, 'publishedAtMs', dateMs(pick(wire.showtime, wire.releaseDate, wire.pub)));
  set(album, 'description', plain(pick(wire.info, wire.description, wire.desc), 10000));
  return album;
}

function mapArtist(wire) {
  if (!isObject(wire)) return null;
  const artistId = numeric(pick(wire.id, wire.artistId));
  if (!artistId) return null;
  const artist = { artistId, name: label(wire.name, '未知艺人', 500) };
  set(artist, 'artworkUrl', firstUrl(wire.pic, wire.artistPic, wire.artistPic120, wire.headImg120, wire.headImg));
  set(artist, 'description', plain(pick(wire.info, wire.description, wire.desc), 10000));
  return artist;
}

/**
 * `options.source` is the list the playlist was found in, when known; otherwise
 * the object's own `sourceType` is used, and 0 (unknown) as a last resort.
 * `options.actions` lists the edits to offer.
 */
function mapPlaylist(wire, options) {
  if (!isObject(wire)) return null;
  const opts = options || {};
  const id = numeric(pick(wire.id, wire.playlistId));
  if (!id) return null;
  const named = Number(opts.source || pick(wire.sourceType, wire.source, 0));
  const source = Number.isInteger(named) && named > 0 && named < SOURCE_CHART ? named : 0;
  const playlist = {
    playlistId: playlistId(source, id),
    title: label(pick(wire.name, wire.title), '未命名歌单', 1000),
  };
  set(playlist, 'artworkUrl', firstUrl(wire.pic, wire.cover));
  set(playlist, 'creatorName', plain(pick(wire.creatorName, wire.creator_name, wire.nickname, wire.userName), 200));
  set(playlist, 'trackCount', known(pick(wire.musicCount, wire.musicnum, wire.total)));
  set(playlist, 'description', plain(wire.description, 10000));
  if (opts.actions && opts.actions.length) playlist.editableActions = opts.actions.slice();
  return playlist;
}

/** A chart (bang) shown as a playlist. */
function mapChart(wire) {
  if (!isObject(wire)) return null;
  const id = numeric(wire.id);
  if (!id) return null;
  const chart = { playlistId: playlistId(SOURCE_CHART, id), title: label(wire.name, '排行榜', 1000) };
  set(chart, 'artworkUrl', firstUrl(wire.pic, wire.cover));
  const published = plain(wire.pub, 100);
  set(chart, 'description', published ? '更新于 ' + published : '');
  set(chart, 'trackCount', known(wire.total));
  return chart;
}

const tagged = (type, value) => ({ type, [type]: value });

/** Maps a list, dropping what cannot be mapped. */
function mapAll(list, map, options) {
  const out = [];
  for (const wire of list) {
    const value = map(wire, options);
    if (value) out.push(value);
  }
  return out;
}

module.exports = {
  mapTrack, mapAlbum, mapArtist, mapPlaylist, mapChart, mapAll, tagged, artistsOf, dateMs, EDITABLE,
};
},
'model/ids': function (module, exports, require) {
// Identifiers. Bodian ids are positive integers. Songs, albums and artists use
// them as they are. Playlist ids are only unique within a "source" (the kind of
// list: 4 collected, 5 created, 13 liked), so a playlist's id carries it:
// "5-123456". Source 0 means "not known"; the playlist is then looked up under
// each source in turn.

const NUMERIC = /^[1-9][0-9]{0,17}$/;

const SOURCE_COLLECTED = 4;
const SOURCE_CREATED = 5;
const SOURCE_ALBUM = 6;
const SOURCE_ARTIST = 7;
const SOURCE_LIKED = 13;
// Not one of Bodian's: charts are shown as playlists, under an id of their own.
const SOURCE_CHART = 90;

/** A numeric id as a string, or '' when it is not one. */
function numeric(value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && NUMERIC.test(text.trim()) ? text.trim() : '';
}

function playlistId(source, id) {
  return String(source) + '-' + id;
}

/** "5-123" -> {source: 5, id: "123"}; null for anything else. */
function parsePlaylistId(value) {
  const match = /^([0-9]{1,2})-([1-9][0-9]{0,17})$/.exec(typeof value === 'string' ? value : '');
  return match ? { source: Number(match[1]), id: match[2] } : null;
}

/** Order in which an unknown playlist is looked up: its own source, then the rest. */
function sourceOrder(source) {
  const order = [];
  for (const s of [source, SOURCE_CREATED, SOURCE_COLLECTED, SOURCE_LIKED]) {
    if (s > 0 && order.indexOf(s) < 0) order.push(s);
  }
  return order;
}

module.exports = {
  numeric, playlistId, parsePlaylistId, sourceOrder,
  SOURCE_COLLECTED, SOURCE_CREATED, SOURCE_ALBUM, SOURCE_ARTIST, SOURCE_LIKED, SOURCE_CHART,
};
},
'ops/common': function (module, exports, require) {
// Helpers shared by the operations.

const { isObject, count } = require('lib/text');

/** The rows in a response's data: data itself, or its first array under `keys`. */
function rows(data, ...keys) {
  if (Array.isArray(data)) return data;
  if (!isObject(data)) return [];
  for (const key of keys) if (Array.isArray(data[key])) return data[key];
  return [];
}

/** data.total, or undefined when the server did not say. */
function totalOf(data) {
  const n = isObject(data) ? count(data.total, -1) : -1;
  return n < 0 ? undefined : n;
}

module.exports = { rows, totalOf };
},
'ops/catalog': function (module, exports, require) {
// catalog.track and catalog.tracks. Bodian has no batch lookup, so a batch is
// one request per song and the manifest sets catalogBatchSize to 4, the most
// requests one operation may make.

const { define, send, done } = require('core/flow');
const { get, unwrap } = require('api/client');
const { isObject, uniq } = require('lib/text');
const { numeric } = require('model/ids');
const { mapTrack } = require('model/map');

const BATCH = 4;
const info = (ctx, musicId) => get(ctx, 'service/music/info', { musicId });

/**
 * The song an answer describes, under the id that was asked for: the host
 * rejects a batch holding an id it did not ask about. A song that was taken
 * down answers with nothing to show.
 */
function songOf(data, musicId) {
  if (!isObject(data) || !(data.name || data.songName)) return null;
  return mapTrack(Object.assign({}, data, { id: musicId }));
}

define('catalog.track', {
  start(params, ctx) {
    const id = numeric(params.trackId);
    return id ? send(info(ctx, id), 'info', { id }) : done(null);
  },
  steps: {
    info(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.kind === 'missing' ? done(null) : r.out;
      return done(songOf(r.data, d.id));
    },
  },
});

define('catalog.tracks', {
  start(params, ctx) {
    const given = Array.isArray(params.trackIds) ? params.trackIds : [];
    const ids = uniq(given.map((id) => numeric(id)).filter(Boolean)).slice(0, BATCH);
    return ids.length ? send(info(ctx, ids[0]), 'info', { ids, i: 0, found: [] }) : done([]);
  },
  steps: {
    info(response, d, ctx) {
      const r = unwrap(response, ctx);
      // A song that is gone is left out; a broken connection or login is not.
      if (!r.ok && (r.kind === 'network' || r.kind === 'auth')) return r.out;
      const track = r.ok ? songOf(r.data, d.ids[d.i]) : null;
      if (track) d.found.push(track);
      const i = d.i + 1;
      return i < d.ids.length ? send(info(ctx, d.ids[i]), 'info', { ids: d.ids, i, found: d.found }) : done(d.found);
    },
  },
});
},
'ops/browse': function (module, exports, require) {
// feed.home: daily songs, featured playlists, charts.
// feed.discover: charts and the playlist plaza, with Bodian's categories.
//
// Every section is its own request. After the first one they are `lenient`, so
// a section that fails is left out instead of losing the whole page.

const { define, send, done } = require('core/flow');
const { get, unwrap } = require('api/client');
const { position, pageSize, page } = require('core/paging');
const { isObject, label } = require('lib/text');
const { numeric } = require('model/ids');
const { mapTrack, mapPlaylist, mapChart, mapAll, tagged } = require('model/map');
const { rows, totalOf } = require('ops/common');

const ROW_LIMIT = 30;
const PLAZA_PAGE = 30;
const PLAZA_MAX = 60;
const CATEGORY_LIMIT = 100;
const ALL = 'all';
const LENIENT = { lenient: true };

const section = (id, title, layout, type, values) =>
  values.length ? { id, title, layout, items: values.map((value) => tagged(type, value)) } : null;

/** Feed cards show no description, and the state they travel in is capped. */
function brief(playlists) {
  for (const playlist of playlists) delete playlist.description;
  return playlists;
}

function chartSection(data) {
  const values = [];
  const seen = {};
  for (const group of rows(data, 'list', 'result')) {
    for (const bang of rows(group, 'bangList')) {
      const chart = values.length < ROW_LIMIT && mapChart(bang);
      if (chart && !seen[chart.playlistId]) {
        seen[chart.playlistId] = true;
        values.push(chart);
      }
    }
  }
  return section('charts', '排行榜', 'playlists', 'playlist', brief(values));
}

function featuredSection(data) {
  const list = rows(data, 'songList', 'playLists').slice(0, ROW_LIMIT);
  return section('featured', '精选歌单', 'playlists', 'playlist', brief(mapAll(list, mapPlaylist)));
}

function dailySection(data) {
  const list = rows(data, 'musicList').slice(0, ROW_LIMIT);
  return section('daily', '每日推荐', 'tracks', 'track', mapAll(list, mapTrack));
}

/** The first failure is kept, to report if no section at all could be loaded. */
const noted = (r, failed) => failed || (r.ok ? null : r.out);

define('feed.home', {
  start(params, ctx) {
    return send(get(ctx, 'service/home/bangNew'), 'charts', null);
  },
  steps: {
    charts(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok && r.kind === 'network') return r.out;
      const data = { charts: r.ok ? chartSection(r.data) : null, failed: noted(r, null) };
      return send(get(ctx, 'service/home/module', { moduleId: 2 }, LENIENT), 'featured', data);
    },
    featured(response, d, ctx) {
      const r = unwrap(response, ctx);
      d.featured = r.ok ? featuredSection(r.data) : null;
      d.failed = noted(r, d.failed);
      return send(get(ctx, 'service/home/module', { moduleId: 3 }, LENIENT), 'daily', d);
    },
    daily(response, d, ctx) {
      const r = unwrap(response, ctx);
      const sections = [r.ok ? dailySection(r.data) : null, d.featured, d.charts].filter(Boolean);
      const failed = noted(r, d.failed);
      return !sections.length && failed ? failed : done({ sections, hasMore: false });
    },
  },
});

/** One page of the plaza, or of one category's playlists. */
function plaza(ctx, category, offset, step, data, extra) {
  const size = pageSize(offset, PLAZA_PAGE, PLAZA_MAX);
  const path = category ? 'service/category/' + category + '/playlist' : 'service/category/playlist';
  const request = get(ctx, path, { pn: offset / size + 1, rn: size }, extra);
  return send(request, step, Object.assign({ offset, size }, data));
}

function feed(sections, plazaData, d, categories) {
  const out = { sections: sections.filter(Boolean), hasMore: false };
  if (plazaData !== undefined) {
    const list = rows(plazaData, 'playLists', 'list').slice(0, d.size);
    const values = brief(mapAll(list, mapPlaylist));
    const paged = page(values, d.offset, list.length, d.size, totalOf(plazaData));
    const block = section('plaza', '歌单广场', 'playlists', 'playlist', values);
    if (block) out.sections.push(block);
    out.hasMore = paged.hasMore;
    if (paged.hasMore) out.nextCursor = paged.nextCursor;
  }
  if (categories && categories.length) out.categories = categories;
  return out;
}

/** Category chips: a "recommended" entry for the default view, then the leaves. */
function chips(data) {
  const out = [{ id: ALL, title: '推荐' }];
  const seen = {};
  for (const group of rows(data, 'categories', 'list')) {
    for (const leaf of rows(group, 'subCategories')) {
      const id = numeric(isObject(leaf) ? leaf.id : null);
      const title = id ? label(leaf.name, '', 100) : '';
      if (title && !seen[id] && out.length < CATEGORY_LIMIT) {
        seen[id] = true;
        out.push({ id, title });
      }
    }
  }
  return out.length > 1 ? out : [];
}

define('feed.discover', {
  start(params, ctx) {
    const category = numeric(params.categoryId);
    const { offset } = position(params);
    if (category || offset > 0) return plaza(ctx, category, offset, 'page', null);
    return send(get(ctx, 'service/category/list'), 'categories', null);
  },
  steps: {
    categories(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok && r.kind === 'network') return r.out;
      const data = { categories: r.ok ? chips(r.data) : [] };
      return send(get(ctx, 'service/home/bangNew', null, LENIENT), 'charts', data);
    },
    charts(response, d, ctx) {
      const r = unwrap(response, ctx);
      const data = { categories: d.categories, charts: r.ok ? chartSection(r.data) : null };
      return plaza(ctx, '', 0, 'first', data, LENIENT);
    },
    first(response, d, ctx) {
      const r = unwrap(response, ctx);
      const out = feed([d.charts], r.ok ? r.data : undefined, d, d.categories);
      return !out.sections.length && !r.ok ? r.out : done(out);
    },
    page(response, d, ctx) {
      const r = unwrap(response, ctx);
      return r.ok ? done(feed([], r.data, d)) : r.out;
    },
  },
});
},
'ops/detail': function (module, exports, require) {
// album.*, artist.*, playlist.get and playlist.tracks.
//
// The .get operations answer with the header only, without track ids: the host
// then asks for tracks page by page, and Bodian's list endpoints already return
// whole songs, where ids would have to be looked up one request at a time.

const { define, send, done, fail } = require('core/flow');
const { get, unwrap } = require('api/client');
const { position, pageSize, page } = require('core/paging');
const { isObject, pick, str } = require('lib/text');
const {
  numeric, parsePlaylistId, sourceOrder, SOURCE_CHART, SOURCE_LIKED, SOURCE_CREATED, SOURCE_COLLECTED,
} = require('model/ids');
const { readSession } = require('model/session');
const { mapTrack, mapAlbum, mapArtist, mapPlaylist, mapChart, mapAll, EDITABLE } = require('model/map');
const { rows, totalOf } = require('ops/common');

const LIST_PAGE = 100;

/** A page from one server page of rows. */
function slicePage(data, keys, map, d) {
  const list = rows(data, ...keys).slice(0, d.size);
  return page(mapAll(list, map), d.offset, list.length, d.size, totalOf(data));
}

function header(name, param, path, key, map) {
  define(name, {
    start(params, ctx) {
      const id = numeric(params[param]);
      return id ? send(get(ctx, path(id)), 'info', { id }) : fail('NOT_FOUND');
    },
    steps: {
      info(response, d, ctx) {
        const r = unwrap(response, ctx);
        if (!r.ok) return r.out;
        const wire = isObject(r.data) && isObject(r.data[key]) ? r.data[key] : r.data;
        if (!isObject(wire) || !str(wire.name || wire.album)) return fail('NOT_FOUND');
        return done(map(Object.assign({}, wire, { id: d.id, [param]: d.id })));
      },
    },
  });
}

/** 1-based pages under one id. */
function idList(name, param, path, keys, map) {
  define(name, {
    start(params, ctx) {
      const id = numeric(params[param]);
      if (!id) return fail('NOT_FOUND');
      const { offset, limit } = position(params);
      const size = pageSize(offset, limit, LIST_PAGE);
      return send(get(ctx, path(id), { pn: offset / size + 1, rn: size }), 'page', { offset, size });
    },
    steps: {
      page(response, d, ctx) {
        const r = unwrap(response, ctx);
        return r.ok ? done(slicePage(r.data, keys, map, d)) : r.out;
      },
    },
  });
}

header('album.get', 'albumId', (id) => 'service/album/' + id, 'albumInfo', mapAlbum);
header('artist.get', 'artistId', (id) => 'service/artist/' + id, 'artistInfo', mapArtist);
idList('album.tracks', 'albumId', (id) => 'service/album/music/' + id, ['resultList', 'musicList', 'list'], mapTrack);
idList('artist.tracks', 'artistId', (id) => 'service/artist/music/' + id, ['resultList', 'musicList', 'list'], mapTrack);
idList('artist.albums', 'artistId', (id) => 'service/artist/album/' + id, ['resultList', 'albumList', 'list'], mapAlbum);

// ---- playlists ----

/** Liked songs are read through the "created" list: 13 names the list but returns no songs. */
const listSource = (source) => (source === SOURCE_LIKED ? SOURCE_CREATED : source);

/** Asks the list `d.order[d.i]` about the playlist. */
function lookup(ctx, id, d, step) {
  return send(get(ctx, 'service/playlist/info/' + id, { source: d.order[d.i] }), step, d);
}

const isPlaylist = (r) => r.ok && isObject(r.data) && !!numeric(r.data.id) && !!str(r.data.name);
/** "Not in this list", as opposed to a broken connection or login. */
const elsewhere = (r) => r.ok || r.kind === 'server' || r.kind === 'missing';

/**
 * Edits are offered on the listener's own lists. The liked list takes and loses
 * songs but cannot be renamed or deleted.
 */
function actionsFor(info, requested, found, ctx) {
  const session = readSession(ctx);
  if (!session || str(info.creatorId) !== session.uid || requested === SOURCE_COLLECTED) return [];
  if (found === SOURCE_LIKED || Number(info.sourceType) === SOURCE_LIKED) return ['addTracks', 'removeTracks'];
  return EDITABLE;
}

define('playlist.get', {
  start(params, ctx) {
    const ref = parsePlaylistId(params.playlistId);
    if (!ref) return fail('NOT_FOUND');
    const pid = params.playlistId;
    if (ref.source === SOURCE_CHART) {
      return send(get(ctx, 'service/bang/' + ref.id + '/musics', { pn: 1, rn: 1 }), 'chart', { pid });
    }
    return lookup(ctx, ref.id, { pid, order: sourceOrder(ref.source), i: 0 }, 'info');
  },
  steps: {
    chart(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      if (!isObject(r.data) || !str(r.data.name)) return fail('NOT_FOUND');
      const chart = mapChart(Object.assign({}, r.data, { id: parsePlaylistId(d.pid).id }));
      chart.playlistId = d.pid;
      return done(chart);
    },
    info(response, d, ctx) {
      const r = unwrap(response, ctx);
      const ref = parsePlaylistId(d.pid);
      if (isPlaylist(r)) {
        const found = d.order[d.i];
        const playlist = mapPlaylist(Object.assign({}, r.data, { id: ref.id }),
          { source: found, actions: actionsFor(r.data, ref.source, found, ctx) });
        playlist.playlistId = d.pid;
        // Bodian normally says who made a list. When it does not, the listener's own lists settle it.
        const session = readSession(ctx);
        if (session && !numeric(r.data.creatorId) && ref.source === SOURCE_CREATED && found === SOURCE_CREATED) {
          const request = get(ctx, 'service/playlist/userCreate', { userId: session.uid }, { lenient: true });
          return send(request, 'owned', { id: ref.id, playlist });
        }
        return done(playlist);
      }
      if (elsewhere(r) && d.i + 1 < d.order.length) return lookup(ctx, ref.id, { pid: d.pid, order: d.order, i: d.i + 1 }, 'info');
      return elsewhere(r) ? fail('NOT_FOUND') : r.out;
    },
    owned(response, d, ctx) {
      const r = unwrap(response, ctx);
      const mine = r.ok && rows(r.data, 'playLists', 'list').some((p) => isObject(p) && str(pick(p.id, p.playlistId)) === d.id);
      if (mine) d.playlist.editableActions = EDITABLE.slice();
      return done(d.playlist);
    },
  },
});

function listing(ctx, id, source, d) {
  const query = { source, pn: d.offset / d.size + 1, rn: d.size };
  return send(get(ctx, 'service/playlist/' + id + '/musicList', query), 'list', { offset: d.offset, size: d.size });
}

define('playlist.tracks', {
  start(params, ctx) {
    const ref = parsePlaylistId(params.playlistId);
    if (!ref) return fail('NOT_FOUND');
    const { offset, limit } = position(params);
    const size = pageSize(offset, limit, LIST_PAGE);
    if (ref.source === SOURCE_CHART) {
      const query = { pn: offset / size + 1, rn: size };
      return send(get(ctx, 'service/bang/' + ref.id + '/musics', query), 'chart', { offset, size });
    }
    if (ref.source) return listing(ctx, ref.id, listSource(ref.source), { offset, size });
    return lookup(ctx, ref.id, { pid: params.playlistId, order: sourceOrder(0), i: 0, offset, size }, 'find');
  },
  steps: {
    chart(response, d, ctx) {
      const r = unwrap(response, ctx);
      return r.ok ? done(slicePage(r.data, ['musics', 'musicList', 'list'], mapTrack, d)) : r.out;
    },
    find(response, d, ctx) {
      const r = unwrap(response, ctx);
      const ref = parsePlaylistId(d.pid);
      if (isPlaylist(r)) return listing(ctx, ref.id, listSource(d.order[d.i]), d);
      if (elsewhere(r) && d.i + 1 < d.order.length) {
        return lookup(ctx, ref.id, Object.assign({}, d, { i: d.i + 1 }), 'find');
      }
      return elsewhere(r) ? fail('NOT_FOUND') : r.out;
    },
    list(response, d, ctx) {
      const r = unwrap(response, ctx);
      return r.ok ? done(slicePage(r.data, ['list', 'musicList', 'resultList'], mapTrack, d)) : r.out;
    },
  },
});
},
'ops/library': function (module, exports, require) {
// The account's library: its own and collected playlists, liked songs, collected
// albums and followed artists, plus the "is this liked / collected" questions.
// Everything here belongs to the stored login.

const { define, send, done, fail } = require('core/flow');
const { get, unwrap } = require('api/client');
const { position, pageSize, page } = require('core/paging');
const { isObject, pick, str, uniq } = require('lib/text');
const {
  numeric, parsePlaylistId, SOURCE_COLLECTED, SOURCE_CREATED, SOURCE_ALBUM, SOURCE_ARTIST, SOURCE_LIKED, SOURCE_CHART,
} = require('model/ids');
const { mapTrack, mapAlbum, mapArtist, mapPlaylist, mapAll, tagged, EDITABLE } = require('model/map');
const { rows, totalOf } = require('ops/common');
const { signedIn, signedStep } = require('ops/session-op');

const PLAYLIST_PAGE = 100;
const COLLECT_PAGE = 50;
const LIKED_PAGE = 100;
// track.liked scans the liked list; three pages of this size is all the
// request budget allows.
const SCAN_PAGE = 500;
const SCAN_PAGES = 3;
const WALK_PAGES = 3;

const fondRequest = (ctx, session, extra) => get(ctx, 'service/playlist/fond', { userId: session.uid }, extra);

/** The id of the liked-songs playlist from service/playlist/fond, or ''. */
const fondId = (data) => numeric(isObject(data) ? pick(data.id, data.playlistId) : data);

const songsOf = (ctx, id, pn, rn) =>
  get(ctx, 'service/playlist/' + id + '/musicList', { source: SOURCE_CREATED, pn, rn });

const notLiked = (p) => isObject(p) && Number(p.sourceType) !== SOURCE_LIKED;
/** Collected lists can carry other kinds of list; keep only what says it is one. */
const collected = (source) => (p) => isObject(p) && (p.sourceType === undefined || Number(p.sourceType) === source);

// The liked list can come back among the created ones with nothing to tell it
// apart, so its id is asked for first. It has a library tab of its own.
define('library.createdPlaylists', {
  start: signedIn((params, ctx, s) => {
    const { offset, limit } = position(params);
    return send(fondRequest(ctx, s, { lenient: true }), 'fond', { offset, limit });
  }),
  steps: {
    fond: signedStep((response, d, ctx, s) => {
      const r = unwrap(response, ctx);
      if (!r.ok && r.kind === 'auth') return r.out;
      const data = { offset: d.offset, limit: d.limit, liked: r.ok ? fondId(r.data) : '' };
      return send(get(ctx, 'service/playlist/userCreate', { userId: s.uid }), 'list', data);
    }),
    list(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      // Bodian sends the whole list; the host's pages are cut from it here.
      const mine = rows(r.data, 'playLists', 'list')
        .filter((p) => notLiked(p) && !(d.liked && str(pick(p.id, p.playlistId)) === d.liked));
      const all = mapAll(mine, mapPlaylist, { source: SOURCE_CREATED, actions: EDITABLE });
      const items = all.slice(d.offset, d.offset + d.limit).map((v) => tagged('playlist', v));
      return done(page(items, d.offset, items.length, d.limit, all.length));
    },
  },
});

/** A server list that is filtered here: keeps reading while a whole page is filtered out. */
function collectList(name, source, max, keys, keep, map, type) {
  const request = (ctx, s, d) =>
    get(ctx, 'service/collect/' + source + '/list', { userId: s, fromUid: s, pn: d.offset / d.size + 1, rn: d.size });
  define(name, {
    start: signedIn((params, ctx, s) => {
      const { offset, limit } = position(params);
      const d = { offset, size: pageSize(offset, limit, max), hop: 1 };
      return send(request(ctx, s.uid, d), 'list', d);
    }),
    steps: {
      list: signedStep((response, d, ctx, s) => {
        const r = unwrap(response, ctx);
        if (!r.ok) return r.out;
        const list = rows(r.data, ...keys).slice(0, d.size);
        const items = mapAll(list.filter(keep), map).map((v) => tagged(type, v));
        if (!items.length && list.length >= d.size && d.hop < WALK_PAGES) {
          const next = { offset: d.offset + d.size, size: d.size, hop: d.hop + 1 };
          return send(request(ctx, s.uid, next), 'list', next);
        }
        return done(page(items, d.offset, list.length, d.size, totalOf(r.data)));
      }),
    },
  });
}

const mapCollected = (p) => mapPlaylist(p, { source: SOURCE_COLLECTED });
collectList('library.savedPlaylists', SOURCE_COLLECTED, PLAYLIST_PAGE, ['playLists', 'list'],
  collected(SOURCE_COLLECTED), mapCollected, 'playlist');
collectList('library.savedAlbums', SOURCE_ALBUM, COLLECT_PAGE, ['playLists', 'albumList', 'list'],
  isObject, mapAlbum, 'album');
collectList('library.followedArtists', SOURCE_ARTIST, COLLECT_PAGE, ['artistList', 'playLists', 'list'],
  isObject, mapArtist, 'artist');

define('library.likedTracks', {
  start: signedIn((params, ctx, s) => {
    const { offset, limit } = position(params);
    return send(fondRequest(ctx, s), 'fond', { offset, limit });
  }),
  steps: {
    fond(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const id = fondId(r.data);
      // An account that has never liked a song has no list yet.
      if (!id) return done({ items: [], hasMore: false });
      const size = pageSize(d.offset, d.limit, LIKED_PAGE);
      return send(songsOf(ctx, id, d.offset / size + 1, size), 'list', { offset: d.offset, size });
    },
    list(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const list = rows(r.data, 'list', 'musicList').slice(0, d.size);
      const items = mapAll(list, mapTrack).map((v) => tagged('track', v));
      return done(page(items, d.offset, list.length, d.size, totalOf(r.data)));
    },
  },
});

/** track.liked answers for one id (a boolean) or for each of trackIds. */
function likedAnswer(d, liked) {
  if (!d.batch) return done(!!liked[d.ids[0]]);
  return done({ items: d.ids.map((trackId) => ({ trackId, liked: !!liked[trackId] })) });
}

define('track.liked', {
  start: signedIn((params, ctx, s) => {
    const batch = Array.isArray(params.trackIds);
    const ids = uniq((batch ? params.trackIds : [params.trackId]).map((v) => str(v)).filter(Boolean));
    return ids.length ? send(fondRequest(ctx, s), 'fond', { ids, batch }) : done(batch ? { items: [] } : false);
  }),
  steps: {
    fond(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const list = fondId(r.data);
      if (!list) return likedAnswer(d, {});
      return send(songsOf(ctx, list, 1, SCAN_PAGE), 'scan', { ids: d.ids, batch: d.batch, list, pn: 1, rn: SCAN_PAGE, seen: 0, found: {} });
    },
    scan(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const songs = rows(r.data, 'list', 'musicList');
      const wanted = {};
      for (const id of d.ids) wanted[id] = true;
      for (const wire of songs) {
        const track = mapTrack(wire);
        if (track && wanted[track.trackId]) d.found[track.trackId] = true;
      }
      // The total tells whether the server sent less than was asked because the
      // list ended or because it caps a page; a cap becomes the page size.
      const total = totalOf(r.data);
      d.seen += songs.length;
      const more = songs.length > 0 && (total === undefined ? songs.length >= d.rn : d.seen < total);
      if (!more || d.pn >= SCAN_PAGES || d.ids.every((id) => d.found[id])) return likedAnswer(d, d.found);
      d.rn = Math.min(d.rn, songs.length);
      d.pn += 1;
      return send(songsOf(ctx, d.list, d.pn, d.rn), 'scan', d);
    },
  },
});

const collectedRequest = (ctx, uid, pn, rn) =>
  get(ctx, 'service/collect/' + SOURCE_COLLECTED + '/list', { userId: uid, fromUid: uid, pn, rn });

define('collection.saved', {
  start: signedIn((params, ctx, s) => {
    if (params.type === 'album' || params.type === 'artist') {
      const id = numeric(params.id);
      const source = params.type === 'album' ? SOURCE_ALBUM : SOURCE_ARTIST;
      if (!id) return done(false);
      return send(get(ctx, 'service/collect/multipleState', { source, sourceIds: id }), 'state', { id });
    }
    const ref = parsePlaylistId(params.id);
    if (params.type !== 'playlist' || !ref || ref.source === SOURCE_CHART) return done(false);
    return send(collectedRequest(ctx, s.uid, 1, PLAYLIST_PAGE), 'walk', { id: ref.id, pn: 1, rn: PLAYLIST_PAGE, seen: 0 });
  }),
  steps: {
    state(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const entry = rows(r.data, 'result', 'list').find((row) => isObject(row) && str(row.id) === d.id);
      return done(!!entry && (entry.collect === true || entry.collect === 1 || entry.collect === '1'));
    },
    walk: signedStep((response, d, ctx, s) => {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const list = rows(r.data, 'playLists', 'list');
      if (list.filter(collected(SOURCE_COLLECTED)).some((p) => str(pick(p.id, p.playlistId)) === d.id)) return done(true);
      const total = totalOf(r.data);
      const seen = d.seen + list.length;
      const more = list.length > 0 && (total === undefined ? list.length >= d.rn : seen < total);
      if (!more || d.pn >= WALK_PAGES) return done(false);
      const next = { id: d.id, pn: d.pn + 1, rn: Math.min(d.rn, list.length), seen };
      return send(collectedRequest(ctx, s.uid, next.pn, next.rn), 'walk', next);
    }),
  },
});

module.exports = { fondRequest, fondId };
},
'ops/session-op': function (module, exports, require) {
// Wraps an operation's start and steps so they run only with a stored login.
// (A step never sees a different account: flow.resume cancels that.)

const { fail } = require('core/flow');
const { readSession } = require('model/session');

const signedIn = (start) => (params, ctx) => {
  const session = readSession(ctx);
  return session ? start(params, ctx, session) : fail('AUTH_REQUIRED');
};

const signedStep = (step) => (response, data, ctx) => {
  const session = readSession(ctx);
  return session ? step(response, data, ctx, session) : fail('AUTH_REQUIRED');
};

module.exports = { signedIn, signedStep };
},
'ops/edit': function (module, exports, require) {
// Changes to the account: liking songs, collecting albums/artists/playlists, and
// creating and editing the listener's own playlists. Each write answers only
// when Bodian confirmed it (code 200).

const { define, send, done, fail } = require('core/flow');
const { get, post, put, del, unwrap } = require('api/client');
const { isObject, pick, plain, str, uniq } = require('lib/text');
const {
  numeric, parsePlaylistId, playlistId,
  SOURCE_COLLECTED, SOURCE_CREATED, SOURCE_ALBUM, SOURCE_ARTIST, SOURCE_LIKED, SOURCE_CHART,
} = require('model/ids');
const { EDITABLE } = require('model/map');
const { signedIn, signedStep } = require('ops/session-op');
const { fondRequest, fondId } = require('ops/library');

const BATCH_LIMIT = 1000;

/** Ids go to Bodian as numbers, unless that would lose digits. */
const wireId = (id) => (Number.isSafeInteger(Number(id)) ? Number(id) : id);

/** True (the host's "done") or the reason it failed. */
const confirm = (response, ctx) => {
  const r = unwrap(response, ctx);
  return r.ok ? done(true) : r.out;
};

/**
 * The listener's own list named by a host playlist id, or an Outcome. Lists that
 * are collected from someone else, and charts, cannot be edited.
 */
function ownList(value, sources) {
  const ref = parsePlaylistId(value);
  if (!ref) return { out: fail('NOT_FOUND') };
  if (ref.source !== 0 && sources.indexOf(ref.source) < 0) return { out: fail('PERMISSION_DENIED') };
  return { id: ref.id };
}

// ---- likes and collections ----

define('track.like', {
  start: signedIn((params, ctx, s) => {
    const track = numeric(params.trackId);
    if (!track) return fail('NOT_FOUND');
    return send(fondRequest(ctx, s), 'fond', { track, liked: params.liked === true });
  }),
  steps: {
    fond: signedStep((response, d, ctx) => {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const list = fondId(r.data);
      if (!list) return fail('UNAVAILABLE');
      const path = d.liked ? 'service/playlist/music' : 'service/playlist/music/delete';
      const body = { playListId: wireId(list), musicIdList: [wireId(d.track)] };
      return send(post(ctx, path, body), 'done', null);
    }),
    done: (response, d, ctx) => confirm(response, ctx),
  },
});

const COLLECT_SOURCES = { playlist: SOURCE_COLLECTED, album: SOURCE_ALBUM, artist: SOURCE_ARTIST };

define('collection.save', {
  start: signedIn((params, ctx, s) => {
    const source = Object.prototype.hasOwnProperty.call(COLLECT_SOURCES, params.type) ? COLLECT_SOURCES[params.type] : 0;
    if (!source) return fail('UNSUPPORTED');
    let id;
    if (params.type === 'playlist') {
      const ref = parsePlaylistId(params.id);
      id = ref && ref.source !== SOURCE_CHART ? ref.id : '';
    } else id = numeric(params.id);
    if (!id) return fail('NOT_FOUND');
    const body = { source, sourceId: [wireId(id)], op: params.saved === true ? 1 : 2, uid: wireId(s.uid), token: s.token };
    return send(post(ctx, 'service/collect', body), 'done', null);
  }),
  steps: { done: (response, d, ctx) => confirm(response, ctx) },
});

// ---- own playlists ----

const isPrivate = (params) => params.privacy === true;

define('playlist.create', {
  start: signedIn((params, ctx) => {
    const title = plain(params.title, 1000);
    if (!title) return fail('UNSUPPORTED');
    if (params.type !== undefined && params.type !== 'NORMAL') return fail('UNSUPPORTED');
    const description = plain(params.description, 1000);
    const data = { title, description };
    return send(post(ctx, 'service/playlist', { name: title, private: isPrivate(params) }), 'created', data);
  }),
  steps: {
    created: signedStep((response, d, ctx) => {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const id = numeric(isObject(r.data) ? pick(r.data.id, r.data.playlistId) : r.data);
      // Bodian accepted it but did not say which id it got: the host needs one.
      if (!id) return fail('INVALID_RESPONSE');
      if (!d.description) return done(created(id, d.title, ''));
      // The description can only be set by an update; failing that, the list
      // still exists, so it is reported without one.
      const body = { id: wireId(id), name: d.title, description: d.description, pic: '', categoryList: [] };
      return send(put(ctx, 'service/playlist', body, { lenient: true }), 'described', { id, title: d.title, description: d.description });
    }),
    described(response, d, ctx) {
      return done(created(d.id, d.title, unwrap(response, ctx).ok ? d.description : ''));
    },
  },
});

function created(id, title, description) {
  const playlist = {
    playlistId: playlistId(SOURCE_CREATED, id), title, trackCount: 0, editableActions: EDITABLE.slice(),
  };
  if (description) playlist.description = description;
  return playlist;
}

define('playlist.update', {
  start: signedIn((params, ctx) => {
    const list = ownList(params.playlistId, [SOURCE_CREATED]);
    if (list.out) return list.out;
    const data = { id: list.id };
    if (params.title !== undefined) data.title = plain(params.title, 1000);
    if (params.description !== undefined) data.description = str(params.description).slice(0, 1000);
    if (data.title === '') return fail('UNSUPPORTED');
    // The update replaces every field, so the current ones are read first.
    return send(get(ctx, 'service/playlist/info/' + list.id, { source: SOURCE_CREATED }), 'current', data);
  }),
  steps: {
    current: signedStep((response, d, ctx) => {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      if (!isObject(r.data) || !str(r.data.name)) return fail('NOT_FOUND');
      const body = {
        id: wireId(d.id),
        name: d.title !== undefined ? d.title : str(r.data.name),
        description: d.description !== undefined ? d.description : str(r.data.description),
        pic: str(r.data.pic),
        categoryList: [],
      };
      return send(put(ctx, 'service/playlist', body), 'done', null);
    }),
    done: (response, d, ctx) => confirm(response, ctx),
  },
});

define('playlist.delete', {
  start: signedIn((params, ctx) => {
    const list = ownList(params.playlistId, [SOURCE_CREATED]);
    if (list.out) return list.out;
    return send(del(ctx, 'service/playlist', { playlistIds: [wireId(list.id)] }), 'done', null);
  }),
  steps: { done: (response, d, ctx) => confirm(response, ctx) },
});

function editTracks(name, path) {
  define(name, {
    start: signedIn((params, ctx) => {
      const list = ownList(params.playlistId, [SOURCE_CREATED, SOURCE_LIKED]);
      if (list.out) return list.out;
      const given = Array.isArray(params.trackIds) ? params.trackIds : [];
      const ids = uniq(given.map((v) => numeric(v)));
      if (!ids.length || ids.length > BATCH_LIMIT || ids.indexOf('') >= 0) return fail('UNSUPPORTED');
      const body = { playListId: wireId(list.id), musicIdList: ids.map(wireId) };
      return send(post(ctx, path, body), 'done', null);
    }),
    steps: { done: (response, d, ctx) => confirm(response, ctx) },
  });
}
editTracks('playlist.addTracks', 'service/playlist/music');
editTracks('playlist.removeTracks', 'service/playlist/music/delete');
},
'ops/account': function (module, exports, require) {
// account.get: who is signed in. The nickname, avatar and membership are
// refreshed from Bodian and cached; the cache is what is shown if Bodian cannot
// be reached, and it never affects the login itself.

const { define, send, done } = require('core/flow');
const { get, unwrap } = require('api/client');
const { isObject } = require('lib/text');
const { readSession, readProfile, accountOf } = require('model/session');
const { signedStep } = require('ops/session-op');

define('account.get', {
  start(params, ctx) {
    const session = readSession(ctx);
    if (!session) return done(null);
    const query = { fromUid: session.uid, platform: 'ios' };
    return send(get(ctx, 'ucenter/users/pub/' + session.uid, query, { lenient: true }), 'profile', null);
  },
  steps: {
    profile: signedStep((response, d, ctx, session) => {
      const r = unwrap(response, ctx);
      if (!r.ok && r.kind === 'auth') return r.out;
      const data = r.ok && isObject(r.data) ? r.data : {};
      const user = isObject(data.userInfo) ? data.userInfo : data;
      const pay = isObject(data.payInfo) ? data.payInfo : user.payInfo;
      const built = accountOf(session, user, pay, readProfile(ctx), Date.now());
      const profile = JSON.stringify(built.profile);
      if (!r.ok || profile === ctx.storage.profile) return done(built.account);
      return done(built.account, Object.assign({}, ctx.storage, { profile }));
    }),
  },
});
},
'ops/login': function (module, exports, require) {
// feature.invoke: the host's QR sign-in protocol.
//
//   startQrLogin   -> {ticket, url}; the host draws `url` as a QR code
//   pollQrLogin    -> {state, authenticated}; called every couple of seconds
//   cancelQrLogin  -> true
//   sessionState   -> {authenticated, kind}
//   logout         -> true
//
// The listener scans the code with the Bodian phone app and confirms there. The
// code is confirmed when qrCodeStatus says 3, and only then is it exchanged for a
// token. The ticket carries the code, so nothing has to be stored while waiting.

const { define, send, done, fail } = require('core/flow');
const { get, post, unwrap } = require('api/client');
const { isObject, str } = require('lib/text');
const { numeric } = require('model/ids');
const { readSession, encodeSession, guestDevid, profileFrom, signedOutStorage } = require('model/session');

const QR_PAGE = 'https://bodian-oia.kuwo.cn/bodian/download.html?pageName=login_pc&pt=3&id=';
const CODE = /^[0-9A-Za-z]{8,64}$/;
const TICKET = /^bd1\.([0-9A-Za-z]{8,64})$/;
const STATUS_EXPIRED = 2;
const STATUS_CONFIRMED = 3;
const AUTH = { auth: 'login' };
const POLL = { auth: 'login', lenient: true };

const waiting = (state) => done({ state, authenticated: false });

define('feature.invoke', {
  start(params, ctx) {
    if (params.feature !== 'login') return fail('UNSUPPORTED');
    switch (params.action) {
      case 'startQrLogin':
        return send(get(ctx, 'ucenter/login/qrCode', null, AUTH), 'code', null);
      case 'pollQrLogin': {
        const match = TICKET.exec(isObject(params.parameters) ? str(params.parameters.ticket) : '');
        if (!match) return waiting('expired');
        return send(get(ctx, 'ucenter/login/qrCodeStatus', { qrCode: match[1] }, POLL), 'status', { code: match[1] });
      }
      case 'cancelQrLogin':
        return done(true);
      case 'sessionState':
        return done({ authenticated: !!readSession(ctx), kind: 'mobile' });
      case 'logout':
        return done(true, signedOutStorage(ctx.storage));
      default:
        return fail('UNSUPPORTED');
    }
  },
  steps: {
    code(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const code = str(isObject(r.data) ? r.data.qrCode : '');
      if (!CODE.test(code)) return fail('INVALID_RESPONSE');
      return done({ ticket: 'bd1.' + code, url: QR_PAGE + encodeURIComponent(code) });
    },
    status(response, d, ctx) {
      const r = unwrap(response, ctx);
      // A poll that failed is not the end of the attempt: the host asks again
      // every two seconds and gives up by itself.
      if (!r.ok) return waiting('pending');
      const status = Number(isObject(r.data) ? r.data.status : NaN);
      if (status === STATUS_EXPIRED) return waiting('expired');
      if (status !== STATUS_CONFIRMED) return waiting('pending');
      const body = { authType: 10, qrCode: d.code };
      return send(post(ctx, 'ucenter/users/login', body, POLL), 'login', null);
    },
    login(response, d, ctx) {
      const r = unwrap(response, ctx);
      // Confirmed but not exchanged yet: the next poll asks again.
      if (!r.ok) return r.kind === 'auth' ? r.out : waiting('scanned');
      const data = isObject(r.data) ? r.data : {};
      const user = isObject(data.userInfo) ? data.userInfo : {};
      const session = { uid: numeric(data.id) || numeric(user.id), token: str(data.token), devid: guestDevid(ctx) };
      if (!readSession({ storage: { session: encodeSession(session) } })) return fail('INVALID_RESPONSE');
      const current = readSession(ctx);
      if (current && current.uid !== session.uid) return fail('PERMISSION_DENIED');
      const profile = profileFrom(data.userInfo, data.payInfo);
      return done({ state: 'authenticated', authenticated: true }, Object.assign({}, ctx.storage, {
        session: encodeSession(session),
        profile: JSON.stringify(profile),
      }));
    },
  },
});
},
'ops/playback': function (module, exports, require) {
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

const { define, send, done, fail } = require('core/flow');
const { get, unwrap } = require('api/client');
const { isObject, str, pick, uniq } = require('lib/text');
const { numeric } = require('model/ids');
const { firstUrl } = require('model/urls');
const { deviceId } = require('model/session');
const { signedIn, signedStep } = require('ops/session-op');
const { rows } = require('ops/common');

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
},
'ops/lyrics': function (module, exports, require) {
// lyrics.get. Lyrics come from a different server, mlyric.kuwo.cn, which takes a
// base64 query and answers with the LRC text in base64. No login is sent.

const { define, send, done, fail } = require('core/flow');
const { isObject, str } = require('lib/text');
const { encodeText, decodeText } = require('lib/base64');
const { numeric } = require('model/ids');

const AGENT = 'Dart/3.3 (dart:io)';
const ENDPOINT = 'https://mlyric.kuwo.cn/mobi.s?f=bodian&q=';

function lyricRequest(id) {
  const query = 'type=lyric&req=2&lrcx=0&rid=' + id + '&songname=&artist=&corp=kuwo&fromchannel=bodian';
  return { url: ENDPOINT + encodeURIComponent(encodeText(query)), method: 'GET', headers: { 'user-agent': AGENT } };
}

function parseContent(body) {
  let json;
  try {
    json = JSON.parse(body);
  } catch (_) {
    return '';
  }
  if (!isObject(json)) return '';
  const holder = isObject(json.data) ? json.data : json;
  return str(holder.content);
}

define('lyrics.get', {
  start(params) {
    const id = numeric(params.trackId);
    return id ? send(lyricRequest(id), 'text', null) : done(null);
  },
  steps: {
    text(response) {
      const status = response && typeof response.status === 'number' ? response.status : 0;
      if (status < 200 || status >= 300) return fail(status === 0 ? 'NETWORK' : 'UNAVAILABLE');
      const content = parseContent(str(response.body));
      // Word-timing tags such as <0,300> are not part of LRC.
      const lrc = content ? decodeText(content).replace(/<[^>\n]*>/g, '').trim() : '';
      return done(lrc ? { text: lrc } : null);
    },
  },
});
},
'lib/base64': function (module, exports, require) {
// Base64 without atob/btoa (absent in QuickJS), plus UTF-8 text wrappers.

const { utf8Bytes, utf8Decode } = require('lib/text');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = {};
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET[i]] = i;
LOOKUP['-'] = 62;
LOOKUP._ = 63;

function encodeBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += ALPHABET[a >> 2] + ALPHABET[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? ALPHABET[c & 63] : '=';
  }
  return out;
}

/** Accepts standard and URL-safe alphabets, missing padding and whitespace. */
function decodeBytes(text) {
  const clean = String(text).replace(/[^A-Za-z0-9+/_-]/g, '');
  const out = [];
  let bits = 0;
  let acc = 0;
  for (let i = 0; i < clean.length; i++) {
    acc = (acc << 6) | LOOKUP[clean[i]];
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 255);
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

const encodeText = (text) => encodeBytes(utf8Bytes(text));
const decodeText = (b64) => utf8Decode(decodeBytes(b64));

module.exports = { encodeBytes, decodeBytes, encodeText, decodeText };
},
};
var cache = {};
function require(id) {
  if (!cache[id]) {
    var module = { exports: {} };
    cache[id] = module;
    modules[id](module, module.exports, require);
  }
  return cache[id].exports;
}
require('main');
})();
