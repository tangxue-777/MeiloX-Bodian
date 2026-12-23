'use strict';
// catalog.track and catalog.tracks. Bodian has no batch lookup, so a batch is
// one request per song and the manifest sets catalogBatchSize to 4, the most
// requests one operation may make.

const { define, send, done } = require('../core/flow');
const { get, unwrap } = require('../api/client');
const { isObject, uniq } = require('../lib/text');
const { numeric } = require('../model/ids');
const { mapTrack } = require('../model/map');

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
