'use strict';
// feed.home: daily songs, featured playlists, charts.
// feed.discover: charts and the playlist plaza, with Bodian's categories.
//
// Every section is its own request. After the first one they are `lenient`, so
// a section that fails is left out instead of losing the whole page.

const { define, send, done } = require('../core/flow');
const { get, unwrap } = require('../api/client');
const { position, pageSize, page } = require('../core/paging');
const { isObject, label } = require('../lib/text');
const { numeric } = require('../model/ids');
const { mapTrack, mapPlaylist, mapChart, mapAll, tagged } = require('../model/map');
const { rows, totalOf } = require('./common');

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
