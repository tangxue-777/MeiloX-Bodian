'use strict';
// album.*, artist.*, playlist.get and playlist.tracks.
//
// The .get operations answer with the header only, without track ids: the host
// then asks for tracks page by page, and Bodian's list endpoints already return
// whole songs, where ids would have to be looked up one request at a time.

const { define, send, done, fail } = require('../core/flow');
const { get, unwrap } = require('../api/client');
const { position, pageSize, page } = require('../core/paging');
const { isObject, pick, str } = require('../lib/text');
const {
  numeric, parsePlaylistId, sourceOrder, SOURCE_CHART, SOURCE_LIKED, SOURCE_CREATED, SOURCE_COLLECTED,
} = require('../model/ids');
const { readSession } = require('../model/session');
const { mapTrack, mapAlbum, mapArtist, mapPlaylist, mapChart, mapAll, EDITABLE } = require('../model/map');
const { rows, totalOf } = require('./common');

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
