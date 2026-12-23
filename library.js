'use strict';
// The account's library: its own and collected playlists, liked songs, collected
// albums and followed artists, plus the "is this liked / collected" questions.
// Everything here belongs to the stored login.

const { define, send, done, fail } = require('../core/flow');
const { get, unwrap } = require('../api/client');
const { position, pageSize, page } = require('../core/paging');
const { isObject, pick, str, uniq } = require('../lib/text');
const {
  numeric, parsePlaylistId, SOURCE_COLLECTED, SOURCE_CREATED, SOURCE_ALBUM, SOURCE_ARTIST, SOURCE_LIKED, SOURCE_CHART,
} = require('../model/ids');
const { mapTrack, mapAlbum, mapArtist, mapPlaylist, mapAll, tagged, EDITABLE } = require('../model/map');
const { rows, totalOf } = require('./common');
const { signedIn, signedStep } = require('./session-op');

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
