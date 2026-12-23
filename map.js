'use strict';
// Bodian's objects -> the shapes the host validates. The host rejects a whole
// page over one bad field (a blank title, a number where a string is wanted), so
// every mapper returns null for an object it cannot make valid, and leaves out
// optional fields rather than sending empty ones.
//
// Field names differ between Bodian's endpoints (`name`/`songName`,
// `musicCount`/`musicnum`, `artists[]`/`artist`+`artistId`), so each is read
// under all the names it is known by.

const { isObject, str, label, plain, count, pick } = require('../lib/text');
const { firstUrl } = require('./urls');
const { numeric, playlistId, SOURCE_CHART } = require('./ids');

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
