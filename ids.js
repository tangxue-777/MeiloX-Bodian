'use strict';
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
