'use strict';
// Changes to the account: liking songs, collecting albums/artists/playlists, and
// creating and editing the listener's own playlists. Each write answers only
// when Bodian confirmed it (code 200).

const { define, send, done, fail } = require('../core/flow');
const { get, post, put, del, unwrap } = require('../api/client');
const { isObject, pick, plain, str, uniq } = require('../lib/text');
const {
  numeric, parsePlaylistId, playlistId,
  SOURCE_COLLECTED, SOURCE_CREATED, SOURCE_ALBUM, SOURCE_ARTIST, SOURCE_LIKED, SOURCE_CHART,
} = require('../model/ids');
const { EDITABLE } = require('../model/map');
const { signedIn, signedStep } = require('./session-op');
const { fondRequest, fondId } = require('./library');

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
