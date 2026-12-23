'use strict';
// catalog.search: songs, albums, artists and playlists. Bodian's search pages
// are numbered from 0 (the other lists count from 1).

const { define, send, done } = require('../core/flow');
const { get, unwrap } = require('../api/client');
const { position, pageSize, page } = require('../core/paging');
const { plain } = require('../lib/text');
const { mapTrack, mapAlbum, mapArtist, mapPlaylist, mapAll, tagged } = require('../model/map');
const { rows, totalOf } = require('./common');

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
