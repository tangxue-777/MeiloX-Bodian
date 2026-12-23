// Every operation of the built plugin, run against the mock host and fake Bodian.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

import { Host, check, manifest, checkUrl, NetworkDown } from './mock-host.mjs';
import { fakeBodian, signatureOf, USER, CODE, SONG_IDS } from './fake-bodian.mjs';

const require = createRequire(import.meta.url);

const SESSION = JSON.stringify({ uid: USER.uid, token: USER.token, devid: 'a'.repeat(32) });

function setup({ signedIn = true, debug = true } = {}) {
  const bodian = fakeBodian();
  const host = new Host(bodian.server, { storage: signedIn ? { session: SESSION } : {}, debug });
  return { bodian, host };
}

const trackIds = (items) => items.map((i) => Number((i.track || i).trackId));

test('the manifest and the built plugin agree on the operations', () => {
  const { host } = setup();
  for (const capability of manifest.capabilities) {
    if (capability === 'feature.invoke') continue;
    const out = host.call(capability, {});
    assert.notEqual(out.error, 'UNSUPPORTED_OPERATION', capability);
    if (!out.ok) assert.notEqual(out.error, 'INVALID_RESPONSE', capability + ' cannot cope with empty params');
  }
  assert.ok(!manifest.concurrentReadOperations.includes('account.get'));
  assert.ok(!manifest.concurrentReadOperations.includes('feature.invoke'));
  for (const op of manifest.concurrentReadOperations) assert.ok(manifest.capabilities.includes(op), op);
});

test('search: every type, signed out, with paging', () => {
  const { host } = setup({ signedIn: false });
  const first = host.value('catalog.search', { query: '晴天', type: 'track', offset: 0, limit: 30 });
  check.page(first, { limit: 30 }, (i) => check.item(i, 'track'));
  assert.equal(first.items.length, 30);
  assert.deepEqual([first.hasMore, first.nextCursor], [true, '30']);
  const second = host.value('catalog.search', { query: '晴天', type: 'track', offset: 30, limit: 30, cursor: '30' });
  check.page(second, { limit: 30, cursor: '30' }, (i) => check.item(i, 'track'));
  assert.equal(second.items[0].track.trackId, String(SONG_IDS[30]));
  for (const type of ['album', 'artist', 'playlist']) {
    const out = host.value('catalog.search', { query: 'x', type, offset: 0, limit: 30 });
    check.page(out, { limit: 30 }, (i) => check.item(i, type));
    assert.equal(out.items.length, 1, type);
    assert.equal(out.hasMore, false);
  }
  assert.deepEqual(host.value('catalog.search', { query: '  ', type: 'track', limit: 30 }), { items: [], hasMore: false });
});

test('single and batch song lookup keep the requested ids and skip missing songs', () => {
  const { host } = setup({ signedIn: false });
  const one = host.value('catalog.track', { trackId: '101' });
  check.track(one);
  assert.equal(one.trackId, '101');
  assert.equal(host.value('catalog.track', { trackId: '999999' }), null);
  assert.equal(host.value('catalog.track', { trackId: 'abc' }), null);
  const many = host.call('catalog.tracks', { trackIds: ['102', '999999', '103', '104'] });
  assert.ok(many.ok);
  assert.equal(many.requests.length, 4);
  many.value.forEach(check.track);
  assert.deepEqual(many.value.map((t) => t.trackId), ['102', '103', '104']);
});

test('albums and artists', () => {
  const { host } = setup({ signedIn: false });
  const album = host.value('album.get', { albumId: '501' });
  check.album(album);
  assert.equal(album.albumId, '501');
  assert.equal(album.publishedAtMs, Date.UTC(2024, 2, 1));
  const artist = host.value('artist.get', { artistId: '601' });
  check.artist(artist);
  assert.equal(artist.name, '歌手甲');
  const tracks = host.value('album.tracks', { albumId: '501', offset: 0, limit: 30 });
  check.page(tracks, { limit: 30 }, check.track);
  assert.equal(tracks.items.length, 9);
  assert.equal(tracks.hasMore, false);
  const top = host.value('artist.tracks', { artistId: '601', offset: 50, limit: 50, cursor: '50' });
  assert.deepEqual(trackIds(top.items), SONG_IDS.slice(50, 60));
  const albums = host.value('artist.albums', { artistId: '601', offset: 0, limit: 30 });
  check.page(albums, { limit: 30 }, check.album);
});

test('home: daily songs, featured lists and charts; a failing section is left out', () => {
  const { host, bodian } = setup();
  const home = host.call('feed.home', { offset: 0, limit: 30 });
  assert.ok(home.ok);
  check.feed(home.value);
  assert.deepEqual(home.value.sections.map((s) => s.id), ['daily', 'featured', 'charts']);
  assert.equal(home.value.sections[2].items.length, 2);
  bodian.state.down.add('/api/service/home/module');
  const partial = host.value('feed.home', { offset: 0, limit: 30 });
  assert.deepEqual(partial.sections.map((s) => s.id), ['charts']);
  bodian.state.down.add('/api/service/home/bangNew');
  assert.equal(host.call('feed.home', {}).error, 'NETWORK');
});

test('discover: categories, charts and the playlist plaza with paging', () => {
  const { host } = setup({ signedIn: false });
  const first = host.value('feed.discover', { offset: 0, limit: 30 });
  check.feed(first);
  assert.deepEqual(first.categories.map((c) => c.id), ['all', '11', '12']);
  assert.deepEqual(first.sections.map((s) => s.id), ['charts', 'plaza']);
  assert.deepEqual([first.hasMore, first.nextCursor], [true, '30']);
  const next = host.value('feed.discover', { offset: 30, limit: 30, cursor: '30' });
  check.feed(next, { cursor: '30' });
  assert.equal(next.sections[0].items[0].playlist.playlistId, '0-4030');
  const category = host.value('feed.discover', { categoryId: '12', offset: 0, limit: 30 });
  check.feed(category);
  assert.equal(category.sections[0].items[0].playlist.playlistId, '0-5200');
  const last = host.value('feed.discover', { categoryId: '12', offset: 60, limit: 30, cursor: '60' });
  assert.equal(last.hasMore, false);
  assert.equal(last.sections[0].items.length, 10);
});

test('charts open as playlists', () => {
  const { host } = setup({ signedIn: false });
  const chart = host.value('playlist.get', { playlistId: '90-93', metadataLimit: 1 });
  check.playlist(chart);
  assert.equal(chart.playlistId, '90-93');
  assert.equal(chart.trackCount, 45);
  const songs = host.value('playlist.tracks', { playlistId: '90-93', offset: 0, limit: 30 });
  check.page(songs, { limit: 30 }, check.track);
  assert.deepEqual([songs.items.length, songs.nextCursor], [30, '30']);
});

test('playlists: own lists can be edited, others cannot; unknown source is probed', () => {
  const { host, bodian } = setup();
  const own = host.value('playlist.get', { playlistId: '5-2001' });
  check.playlist(own);
  assert.deepEqual(own.editableActions, ['update', 'delete', 'addTracks', 'removeTracks']);
  const other = host.value('playlist.get', { playlistId: '4-3001' });
  check.playlist(other);
  assert.equal(other.editableActions, undefined);
  const searched = host.value('playlist.get', { playlistId: '5-3001' });
  assert.equal(searched.editableActions, undefined);
  // Source unknown: the listener's own lists are tried first, then the others.
  const probed = host.call('playlist.get', { playlistId: '0-3003' });
  assert.ok(probed.ok);
  assert.equal(probed.value.playlistId, '0-3003');
  assert.deepEqual(probed.requests.map((r) => new URL(r.url).searchParams.get('source')), ['5', '4']);
  assert.equal(host.call('playlist.get', { playlistId: '5-7777' }).error, 'NOT_FOUND');
  assert.equal(host.call('playlist.get', { playlistId: 'junk' }).error, 'NOT_FOUND');

  const tracks = host.value('playlist.tracks', { playlistId: '5-2002', offset: 30, limit: 30, cursor: '30' });
  assert.deepEqual(trackIds(tracks.items), SONG_IDS.slice(30, 45));
  assert.equal(tracks.hasMore, false);
  assert.deepEqual(trackIds(host.value('playlist.tracks', { playlistId: '0-3001', limit: 30 }).items), [104, 105]);

  // Bodian omits creatorId: the listener's own lists decide.
  bodian.state.playlists[2001].creatorId = undefined;
  const fallback = host.call('playlist.get', { playlistId: '5-2001' });
  assert.deepEqual(fallback.value.editableActions, ['update', 'delete', 'addTracks', 'removeTracks']);
  assert.equal(fallback.requests.length, 2);
});

test('QR login: start, poll, confirm, account, logout', () => {
  const { host, bodian } = setup({ signedIn: false });
  const login = (action, parameters) => host.call('feature.invoke', { feature: 'login', action, parameters });

  assert.equal(host.value('account.get', {}), null);
  assert.deepEqual(login('sessionState').value, { authenticated: false, kind: 'mobile' });

  const started = login('startQrLogin').value;
  assert.equal(started.url, 'https://bodian-oia.kuwo.cn/bodian/download.html?pageName=login_pc&pt=3&id=' + CODE);
  checkUrl(started.url);
  assert.ok(started.ticket.length <= 2048 && /^[\x21-\x7e]+$/.test(started.ticket));

  assert.deepEqual(login('pollQrLogin', { ticket: started.ticket }).value, { state: 'pending', authenticated: false });
  bodian.state.down.add('/api/ucenter/login/qrCodeStatus');
  assert.deepEqual(login('pollQrLogin', { ticket: started.ticket }).value, { state: 'pending', authenticated: false });
  bodian.state.down.clear();
  bodian.state.qrStatus = 2;
  assert.equal(login('pollQrLogin', { ticket: started.ticket }).value.state, 'expired');
  assert.equal(login('pollQrLogin', { ticket: 'nonsense' }).value.state, 'expired');

  bodian.state.qrStatus = 3;
  const confirmed = login('pollQrLogin', { ticket: started.ticket });
  assert.deepEqual(confirmed.value, { state: 'authenticated', authenticated: true });
  assert.ok(confirmed.storageChanged);
  const session = JSON.parse(host.storage.session);
  assert.equal(session.uid, USER.uid);
  assert.equal(session.token, USER.token);
  // The token belongs to the device id used while signing in.
  assert.equal(session.devid, confirmed.requests[0].headers.devid);
  assert.equal(login('sessionState').value.authenticated, true);

  const before = host.storage.session;
  const account = host.call('account.get', {});
  check.account(account.value);
  assert.equal(account.value.accountId, USER.uid);
  assert.equal(account.value.displayName, USER.nickname + '2');
  assert.equal(account.value.membership?.label, '波点会员');
  assert.equal(account.value.avatarUrl, 'https://img1.kuwo.cn/head.jpg');
  assert.equal(host.storage.session, before);
  assert.equal(host.call('account.get', {}).storageChanged, false, 'an unchanged profile is not rewritten');

  // Offline: the cached profile is shown.
  bodian.state.down.add('/api/ucenter/users/pub/' + USER.uid);
  assert.equal(host.value('account.get', {}).displayName, USER.nickname + '2');
  bodian.state.down.clear();

  // A pay block that says "not a member" is believed.
  bodian.state.pubPay = { payVipType: 0, actVipType: 0 };
  assert.equal(host.value('account.get', {}).membership, null);
  bodian.state.pubPay = { payVipType: 1 };
  assert.equal(host.value('account.get', {}).membership.label, '波点会员');

  assert.equal(login('cancelQrLogin', { ticket: started.ticket }).value, true);
  assert.equal(login('logout').value, true);
  assert.equal(host.storage.session, '');
  assert.equal(host.storage.profile, undefined);
  assert.equal(host.value('account.get', {}), null);
  assert.equal(login('bogus').error, 'UNSUPPORTED');
});

test('a remembered membership ends on its date', () => {
  const remembered = (until) => {
    const { host } = setup();
    host.storage.profile = JSON.stringify({ n: 'n', a: '', v: { label: '波点会员' }, x: until });
    return host.value('account.get', {}).membership;
  };
  assert.deepEqual(remembered(Date.now() + 60_000), { label: '波点会员' });
  assert.equal(remembered(Date.now() - 60_000), null);
});

test('the library: own lists, collected things and liked songs', () => {
  const { host } = setup();
  const created = host.value('library.createdPlaylists', { offset: 0, limit: 30 });
  check.page(created, { limit: 30 }, (i) => check.item(i, 'playlist'));
  // The liked list is not one of the listener's own playlists.
  assert.deepEqual(created.items.map((i) => i.playlist.playlistId), ['5-2001']);
  assert.deepEqual(created.items[0].playlist.editableActions, ['update', 'delete', 'addTracks', 'removeTracks']);

  const saved = host.value('library.savedPlaylists', { offset: 0, limit: 30 });
  check.page(saved, { limit: 30 }, (i) => check.item(i, 'playlist'));
  assert.deepEqual(saved.items.map((i) => i.playlist.playlistId), ['4-3001']);
  check.page(host.value('library.savedAlbums', { limit: 30 }), { limit: 30 }, (i) => check.item(i, 'album'));
  check.page(host.value('library.followedArtists', { limit: 30 }), { limit: 30 }, (i) => check.item(i, 'artist'));

  const liked = host.value('library.likedTracks', { offset: 0, limit: 30, metadataOnly: true });
  check.page(liked, { limit: 30 }, (i) => check.item(i, 'track'));
  assert.deepEqual(trackIds(liked.items), SONG_IDS.slice(0, 30));
  const rest = host.value('library.likedTracks', { offset: 30, limit: 30, cursor: liked.nextCursor });
  assert.deepEqual(trackIds(rest.items), SONG_IDS.slice(30, 45));
  assert.equal(rest.hasMore, false);

  assert.equal(host.value('track.liked', { trackId: '101' }), true);
  assert.equal(host.value('track.liked', { trackId: '220' }), false);
  assert.deepEqual(host.value('track.liked', { trackId: '101', trackIds: ['101', '220', '145'] }),
    { items: [{ trackId: '101', liked: true }, { trackId: '220', liked: false }, { trackId: '145', liked: true }] });

  assert.equal(host.value('collection.saved', { type: 'album', id: '501' }), true);
  assert.equal(host.value('collection.saved', { type: 'artist', id: '601' }), false);
  assert.equal(host.value('collection.saved', { type: 'playlist', id: '4-3001' }), true);
  assert.equal(host.value('collection.saved', { type: 'playlist', id: '0-3009' }), false);
  assert.equal(host.value('collection.saved', { type: 'playlist', id: '90-93' }), false);
});

test('liked state is found even when the server caps the page size', () => {
  const { host, bodian } = setup();
  bodian.state.pageCap = 20;
  const out = host.call('track.liked', { trackId: '145', trackIds: ['145', '220'] });
  assert.ok(out.ok);
  assert.deepEqual(out.value.items.map((i) => i.liked), [true, false]);
  assert.equal(out.requests.length, 4);
  bodian.state.collected = [3005, 3006, 3007, 3001].map((id) => ({ id, sourceType: 4 }));
  bodian.state.pageCap = 2;
  assert.equal(host.value('collection.saved', { type: 'playlist', id: '4-3001' }), true);
});

test('edits: likes, collections and own playlists', () => {
  const { host, bodian } = setup();
  const sent = (out) => out.requests.map((r) => [r.method, new URL(r.url).pathname, r.body && JSON.parse(r.body)]);

  const like = host.call('track.like', { trackId: '201', liked: true });
  assert.equal(like.value, true);
  assert.deepEqual(sent(like)[1], ['POST', '/api/service/playlist/music', { playListId: 2002, musicIdList: [201] }]);
  assert.equal(host.value('track.liked', { trackId: '201' }), true);
  assert.equal(host.value('track.like', { trackId: '201', liked: false }), true);
  assert.equal(host.value('track.liked', { trackId: '201' }), false);

  const save = host.call('collection.save', { type: 'album', id: '501', saved: true });
  assert.equal(save.value, true);
  assert.deepEqual(sent(save)[0][2], { source: 6, sourceId: [501], op: 1, uid: Number(USER.uid), token: USER.token });
  assert.deepEqual(sent(host.call('collection.save', { type: 'playlist', id: '5-3001', saved: false }))[0][2].op, 2);
  assert.equal(host.call('collection.save', { type: 'playlist', id: '90-93', saved: true }).error, 'NOT_FOUND');

  const created = host.call('playlist.create', { title: '新歌单', description: '说明', privacy: true, type: 'NORMAL' });
  check.playlist(created.value);
  assert.equal(created.value.playlistId, '5-2010');
  assert.equal(created.value.description, '说明');
  assert.deepEqual(sent(created)[0][2], { name: '新歌单', private: true });
  assert.equal(sent(created)[1][0], 'PUT');
  assert.equal(host.call('playlist.create', { title: '  ' }).error, 'UNSUPPORTED');

  const update = host.call('playlist.update', { playlistId: '5-2001', title: '改名' });
  assert.equal(update.value, true);
  assert.equal(sent(update)[1][2].name, '改名');
  assert.equal(sent(update)[1][2].description, '自建', 'unchanged fields are kept');

  assert.equal(host.value('playlist.addTracks', { playlistId: '5-2001', trackIds: ['110', '111', '110'] }), true);
  assert.deepEqual(bodian.state.playlists[2001].songs, [101, 102, 103, 110, 111]);
  assert.equal(host.value('playlist.removeTracks', { playlistId: '5-2001', trackIds: ['102'] }), true);
  assert.deepEqual(bodian.state.playlists[2001].songs, [101, 103, 110, 111]);
  assert.equal(host.value('playlist.delete', { playlistId: '5-2010' }), true);

  for (const op of ['playlist.update', 'playlist.delete', 'playlist.addTracks', 'playlist.removeTracks']) {
    assert.equal(host.call(op, { playlistId: '4-3001', title: 'x', trackIds: ['101'] }).error, 'PERMISSION_DENIED', op);
  }
});

test('a write Bodian refuses is reported, not claimed', () => {
  const { host, bodian } = setup();
  bodian.state.override = (path, q, request) => (request.method === 'GET' ? null : bodian.no(500, 'refused'));
  assert.equal(host.call('playlist.delete', { playlistId: '5-2001' }).error, 'UNAVAILABLE');
  assert.equal(host.call('track.like', { trackId: '101', liked: true }).error, 'UNAVAILABLE');
  bodian.state.override = null;
  bodian.state.down.add('/api/service/collect');
  assert.equal(host.call('collection.save', { type: 'album', id: '501', saved: true }).error, 'NETWORK');
});

test('playback: the quality asked for, or better, or nothing', () => {
  const { host, bodian } = setup();
  for (const [quality, expected] of [['standard', 'standard'], ['exhigh', 'exhigh'], ['lossless', 'lossless']]) {
    const out = host.call('playback.resolve', { trackId: '101', quality });
    assert.ok(out.ok, quality + ' ' + out.error);
    check.playbackResource(out.value);
    assert.equal(out.value.quality, expected);
    assert.equal(out.requests.length, 1);
    assert.equal(out.value.cachePolicy, 'NO_STORE');
    assert.equal(out.value.headers.token, undefined, 'the login is not sent to the audio server');
  }
  assert.equal(host.call('playback.resolve', { trackId: '101', quality: 'jymaster' }).error, 'UNAVAILABLE');

  // The server only has a lower file than asked.
  bodian.state.audio = () => bodian.ok({ audioUrl: 'http://er.sycdn.kuwo.cn/x/a.mp3', format: 'mp3', bitrate: 128, status: 1 });
  assert.equal(host.call('playback.resolve', { trackId: '101', quality: 'lossless' }).error, 'UNAVAILABLE');

  // Only the signed form is accepted.
  bodian.state.audio = (q) => (q.has('sign')
    ? bodian.ok({ audioUrl: 'https://er.sycdn.kuwo.cn/x/a.mp3', format: 'mp3', bitrate: 128, status: 1 })
    : bodian.no(500));
  bodian.state.override = (path) => (path === '/api/service/music/info' ? bodian.ok({ id: 101, name: 'n' }) : null);
  const signed = host.call('playback.resolve', { trackId: '101', quality: 'standard' });
  assert.ok(signed.ok, signed.error);
  assert.equal(signed.requests.length, 3);

  // The song's freeSign is used when there is one.
  bodian.state.audio = (q) => (q.get('freeSign') === 'free+sign/=' && !q.has('sign')
    ? bodian.ok({ audioUrl: 'https://er.sycdn.kuwo.cn/x/a.mp3', format: 'mp3', bitrate: 128, status: 1 })
    : bodian.no(20012));
  bodian.state.override = (path) => (path === '/api/service/music/info' ? bodian.ok({ id: 101, name: 'n', freeSign: 'free%2Bsign%2F%3D' }) : null);
  assert.ok(host.call('playback.resolve', { trackId: '101', quality: 'standard' }).ok);

  // A preview is not the song, and a refusal is reported as one.
  bodian.state.audio = () => bodian.ok({ audioUrl: 'https://er.sycdn.kuwo.cn/x/try.mp3', format: 'mp3', bitrate: 128, status: 3 });
  bodian.state.override = null;
  const refused = host.call('playback.resolve', { trackId: '101', quality: 'standard' });
  assert.equal(refused.error, 'UNAVAILABLE');
  assert.equal(refused.reason, 'PLAYBACK_RESTRICTED');
  assert.ok(refused.requests.length <= 4);
  const lossless = host.call('playback.resolve', { trackId: '101', quality: 'lossless' });
  assert.equal(lossless.error, 'UNAVAILABLE');
  assert.equal(lossless.reason, undefined);
});

test('playback needs a login and a granted host', () => {
  assert.equal(setup({ signedIn: false }).host.call('playback.resolve', { trackId: '101', quality: 'standard' }).error, 'AUTH_REQUIRED');
  const { host, bodian } = setup();
  bodian.state.audio = () => bodian.ok({ audioUrl: 'http://cdn.example.com/a.mp3', format: 'mp3', bitrate: 128, status: 1 });
  assert.equal(host.call('playback.resolve', { trackId: '101', quality: 'standard' }).error, 'UNAVAILABLE');
});

test('quality list comes from the song files', () => {
  const { host, bodian } = setup({ signedIn: false });
  bodian.state.override = () => bodian.ok({ id: 101, name: 'n', audios: [{ format: 'mp3', bitrate: '128' }, { format: 'flac', bitrate: '2000' }] });
  assert.deepEqual(host.value('playback.qualities', { trackId: '101' }), ['standard', 'exhigh', 'lossless']);
});

test('lyrics are decoded LRC, or nothing', () => {
  const { host } = setup({ signedIn: false });
  assert.deepEqual(host.value('lyrics.get', { trackId: '101' }), { text: '[00:01.00]第一句\n[00:05.00]第二句' });
  assert.equal(host.value('lyrics.get', { trackId: '999' }), null);
});

test('an expired login is told apart from a missing one', () => {
  const expired = new Host(fakeBodian().server, {
    storage: { session: JSON.stringify({ uid: USER.uid, token: 'old', devid: 'b'.repeat(32) }) },
  });
  for (const op of ['library.createdPlaylists', 'library.savedPlaylists', 'library.likedTracks', 'account.get']) {
    const out = expired.call(op, { offset: 0, limit: 30 });
    assert.equal(out.error, 'AUTH_EXPIRED', op);
  }
  assert.equal(expired.call('playlist.delete', { playlistId: '5-2001' }).error, 'AUTH_EXPIRED');
  const { host } = setup({ signedIn: false });
  for (const op of ['library.createdPlaylists', 'library.likedTracks', 'track.like', 'playlist.create', 'track.liked']) {
    assert.equal(host.call(op, { trackId: '101', title: 'x' }).error, 'AUTH_REQUIRED', op);
  }
});

test('a session changed mid-operation cancels it', () => {
  const { host, bodian } = setup();
  bodian.state.override = () => {
    host.storage = { session: JSON.stringify({ uid: '999', token: 't', devid: 'c'.repeat(32) }) };
    return null;
  };
  assert.equal(host.call('library.createdPlaylists', { limit: 30 }).error, 'CANCELLED');
});

test('signature matches an independent implementation', () => {
  const { signature } = require('../src/api/client.js');
  const cases = [
    ['/api/play/music/v2/audioUrl', 'devId=abc&musicId=1&format=mp3&br=128kmp3&freeSign=&uid=1&token=t&timestamp=1700000000000', ''],
    ['/api/play/music/v2/audioUrl', 'freeSign=a%2Bb%3D&timestamp=5', ''],
    ['/api/x', 'a=1+2&b=%E6%B3%A2', '{"k":"波点"}'],
  ];
  const script = [
    'import sys, json, hashlib',
    'def sig(path, query, body):',
    '    seed = "kuwotest" + "".join(sorted(c for c in query if c.isascii() and c.isalnum()))',
    '    if body: seed += hashlib.md5((body + "kuwotest").encode()).hexdigest()',
    '    return hashlib.md5((seed + path).encode()).hexdigest()',
    'print(json.dumps([sig(*c) for c in json.loads(sys.stdin.read())]))',
  ].join('\n');
  const expected = JSON.parse(execFileSync('python3', ['-I', '-c', script], { input: JSON.stringify(cases) }).toString());
  assert.deepEqual(cases.map((c) => signature(...c)), expected);
  assert.deepEqual(cases.map((c) => signatureOf(...c)), expected);
});

test('strange answers end in an error or a valid result, never a crash', () => {
  const shapes = [
    '', 'not json', 'null', '[]', '{}', '{"code":200}', '{"code":"200","data":null}', '{"code":200,"data":"x"}',
    '{"code":200,"data":7}', '{"code":200,"data":[null,1,"a",{}]}', '{"code":200,"data":{}}',
    '{"code":200,"data":{"total":"x","resultList":[null,{}],"playLists":[null,{}],"list":[{"id":"abc"}],"musicList":{},"songList":[{}],"id":{}}}',
    '{"code":200,"data":{"id":101,"name":{"a":1},"artists":[null,{"name":7}],"album":9,"duration":"x","audios":[null],"audioUrl":5,"content":3,"qrCode":{},"status":"3","categories":[null,{"subCategories":[null,{}]}],"result":[null]}}',
  ];
  const params = {
    trackId: '101', trackIds: ['101', '102'], albumId: '501', artistId: '601', playlistId: '0-2001', categoryId: '11',
    query: 'x', type: 'track', id: '501', title: 't', offset: 0, limit: 30, quality: 'standard', liked: true, saved: true,
  };
  const operations = manifest.capabilities.filter((c) => c !== 'feature.invoke');
  const logins = ['startQrLogin', 'pollQrLogin'].map((action) => ['feature.invoke', { feature: 'login', action, parameters: { ticket: 'bd1.' + CODE } }]);
  for (const body of shapes) {
    for (const [op, p] of [...operations.map((op) => [op, params]), ...logins,
      ['playlist.get', { playlistId: '90-93' }], ['playlist.update', { playlistId: '5-2001', title: 't' }],
      ['feed.discover', { offset: 0, limit: 30 }], ['collection.saved', { type: 'playlist', id: '4-1' }]]) {
      for (const signedIn of [true, false]) {
        // debug on: an exception inside the plugin fails the test instead of being hidden.
        const host = new Host(() => ({ body }), { storage: signedIn ? { session: SESSION } : {} });
        let out;
        assert.doesNotThrow(() => { out = host.call(op, p); }, `${op} on ${body}`);
        if (out.ok) validate(op, out.value, p);
      }
    }
  }
});

function validate(op, value, params) {
  const page = (each) => check.page(value, { limit: params.limit ?? 1000 }, each);
  if (op === 'catalog.search') page((i) => check.item(i, params.type));
  else if (op === 'catalog.track') { if (value !== null) check.track(value); }
  else if (op === 'catalog.tracks') value.forEach(check.track);
  else if (op.startsWith('feed.')) check.feed(value);
  else if (op === 'album.get') check.album(value);
  else if (op === 'artist.get') check.artist(value);
  else if (op === 'playlist.get' || op === 'playlist.create') check.playlist(value);
  else if (op === 'artist.albums') page(check.album);
  else if (/\.tracks$/.test(op)) page(check.track);
  else if (op.startsWith('library.')) page((i) => check.item(i));
  else if (op === 'account.get') { if (value !== null) check.account(value); }
  else if (op === 'playback.resolve') check.playbackResource(value);
  else if (op === 'lyrics.get') { if (value !== null) assert.equal(typeof value.text, 'string'); }
}

// Makes the next `times` requests fail the way an unreachable server does.
function dropNext(host, times) {
  const server = host.server;
  host.server = (request) => {
    if (times > 0) {
      times--;
      throw new NetworkDown();
    }
    return server(request);
  };
}

test('a read whose connection fails once is sent again', () => {
  const calls = [
    ['catalog.search', { query: '晴天', type: 'track', offset: 0, limit: 30 }, false],
    ['feature.invoke', { feature: 'login', action: 'startQrLogin' }, false],
    ['account.get', {}, true],
  ];
  for (const [operation, params, signedIn] of calls) {
    const { host } = setup({ signedIn });
    const usual = setup({ signedIn }).host.call(operation, params);
    dropNext(host, 1);
    const out = host.call(operation, params);
    assert.ok(out.ok, operation + ' ' + out.error);
    if (operation === 'account.get') continue; // its only request may fail on its own
    assert.equal(out.requests.length, usual.requests.length + 1, operation);
    assert.equal(new URL(out.requests[0].url).pathname, new URL(out.requests[1].url).pathname);
  }
});

test('the second failure is believed, and writes are never sent twice', () => {
  const { host } = setup();
  dropNext(host, 99);
  const search = host.call('catalog.search', { query: 'x', type: 'track', offset: 0, limit: 30 });
  assert.deepEqual([search.ok, search.error, search.requests.length], [false, 'NETWORK', 2]);
  const created = host.call('playlist.create', { title: '新歌单' });
  assert.deepEqual([created.ok, created.error, created.requests.length], [false, 'NETWORK', 1]);
  assert.equal(created.requests[0].method, 'POST');
});

test('a resent read never takes an operation past four requests', () => {
  for (const [operation, params] of [['feed.home', {}], ['feed.discover', {}], ['catalog.tracks', { trackIds: ['101', '102', '103', '104'] }]]) {
    const { host } = setup();
    dropNext(host, 1);
    const out = host.call(operation, params); // the mock host asserts the limit
    assert.ok(out.requests.length <= 4, operation);
    if (operation !== 'catalog.tracks') assert.ok(out.ok, operation + ' ' + out.error);
  }
});
