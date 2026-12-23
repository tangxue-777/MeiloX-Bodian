// A pretend Bodian, shaped after what two open source clients (PyBodian and
// ypm-plugin-bodian) send and read. It is not the real service: passing these
// tests shows the plugin is consistent with that reading and with the host, not
// that Bodian answers this way today.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NetworkDown } from './mock-host.mjs';

const md5 = (s) => createHash('md5').update(s, 'utf8').digest('hex');

export const USER = { uid: '1000123', token: 'tok_abc123', nickname: '测试用户' };
export const CODE = 'QRCODE0123456789abcdef';

const song = (id) => ({
  id, name: '歌曲' + id, duration: 200 + (id % 7), album: '专辑甲', albumId: 501,
  artists: [{ id: 601, name: '歌手甲' }], albumPic: 'http://img1.kuwo.cn/star/albumcover/300/a.jpg',
});
export const SONG_IDS = Array.from({ length: 120 }, (_, i) => 101 + i);

export function signatureOf(path, query, body) {
  const letters = [...query].filter((c) => /[a-z0-9]/i.test(c)).sort().join('');
  return md5('kuwotest' + letters + (body ? md5(body + 'kuwotest') : '') + path);
}

export function fakeBodian() {
  const state = {
    qrStatus: 1,
    vipUntil: Date.now() + 86_400_000,
    pubPay: {},
    pageCap: Infinity,
    // id -> {name, sources it is found under, creator, song ids}
    playlists: {
      2001: { name: '我的歌单', sources: [5], creatorId: Number(USER.uid), songs: [101, 102, 103], description: '自建' },
      2002: { name: '我喜欢的音乐', sources: [5, 13], creatorId: Number(USER.uid), songs: SONG_IDS.slice(0, 45) },
      3001: { name: '别人的歌单', sources: [4, 5], creatorId: 42, songs: [104, 105] },
      3003: { name: '只在收藏来源', sources: [4], creatorId: 42, songs: [106] },
    },
    created: [2002, 2001],
    collected: [{ id: 3001, sourceType: 4 }, { id: 3002, sourceType: 6 }],
    audio: null,
    down: new Set(),
    override: null,
  };

  const listed = (id) => {
    const p = state.playlists[id];
    return {
      id: Number(id), name: p ? p.name : '歌单' + id, musicCount: p ? p.songs.length : 3,
      pic: 'http://img1.kuwo.cn/p/' + id + '.jpg', creatorName: '某人', description: p ? p.description : '',
    };
  };
  const slice = (rows, q, base = 1) => {
    const pn = Number(q.get('pn')) - base;
    const rn = Math.min(Number(q.get('rn')), state.pageCap);
    return rows.slice(pn * rn, pn * rn + rn);
  };
  const ok = (data) => ({ body: JSON.stringify({ code: 200, msg: 'success', data }) });
  const no = (code, msg = 'no') => ({ body: JSON.stringify({ code, msg, data: null }) });

  function server(request) {
    const url = new URL(request.url);
    const q = url.searchParams;
    const body = request.body ? JSON.parse(request.body) : undefined;
    const method = request.method;
    const path = url.pathname;
    if (state.down.has(path)) throw new NetworkDown();
    if (state.override) {
      const answer = state.override(path, q, request);
      if (answer) return answer;
    }

    if (url.hostname === 'mlyric.kuwo.cn') {
      const query = Buffer.from(q.get('q'), 'base64').toString('utf8');
      assert.match(query, /^type=lyric&req=2&lrcx=0&rid=\d+&/);
      const lrc = query.includes('rid=999&') ? '' : '[00:01.00]<0,200>第一句\n[00:05.00]第二句\n';
      return ok({ content: Buffer.from(lrc, 'utf8').toString('base64') });
    }
    assert.equal(url.hostname, 'bd-api.kuwo.cn');
    assert.equal(request.headers['user-agent'], 'Dart/3.3 (dart:io)');
    assert.equal(request.headers.plat, 'win');
    assert.match(request.headers.devid, /^[0-9a-f]{32}$/);
    if (q.has('sign')) {
      const at = url.search.indexOf('&sign=');
      assert.ok(at > 0 && q.has('timestamp'), 'sign is last and comes with a timestamp');
      assert.equal(q.get('sign'), signatureOf(path, url.search.slice(1, at), request.body), 'signature');
    }

    const mine = () => request.headers.token === USER.token && q.get('token') === USER.token && q.get('uid') === USER.uid;
    const needsLogin = /users\/pub|playlist\/userCreate|playlist\/fond|service\/collect|audioUrl/.test(path) ||
      (method !== 'GET' && !path.endsWith('/users/login'));
    if (needsLogin && !mine()) return no(-101, 'token invalid');

    let m;
    switch (true) {
      case path === '/api/ucenter/login/qrCode':
        assert.equal(q.get('uid'), '-1');
        assert.equal(request.headers.token, undefined);
        return ok({ qrCode: CODE });
      case path === '/api/ucenter/login/qrCodeStatus':
        assert.equal(q.get('qrCode'), CODE);
        return ok({ status: state.qrStatus });
      case path === '/api/ucenter/users/login':
        assert.equal(method, 'POST');
        assert.deepEqual(body, { authType: 10, qrCode: CODE });
        return ok({
          id: Number(USER.uid), token: USER.token,
          userInfo: { id: Number(USER.uid), nickname: USER.nickname, headImg: 'http://img1.kuwo.cn/head.jpg', isVip: 1 },
          payInfo: { payVipType: 1, payExpireDate: state.vipUntil },
        });
      case path === '/api/ucenter/users/pub/' + USER.uid:
        // A public profile: says little about payment.
        return ok({ userInfo: { id: Number(USER.uid), nickname: USER.nickname + '2', isVip: 0 }, payInfo: state.pubPay });

      case path === '/api/search/music/list':
        return ok({ total: SONG_IDS.length, resultList: slice(SONG_IDS.map(song), q, 0) });
      case path === '/api/search/album/list':
        return ok({ total: 1, resultList: slice([{ albumId: 501, album: '专辑甲', artist: '歌手甲', artistId: 601, showtime: '2024-03-01', musicnum: 9 }], q, 0) });
      case path === '/api/search/artist/list':
        return ok({ total: 1, resultList: slice([{ id: 601, name: '歌手甲', pic: 'http://img1.kuwo.cn/s.jpg' }], q, 0) });
      case path === '/api/search/playlist/list':
        return ok({ total: 1, resultList: slice([{ id: 3001, name: '别人的歌单', sourceType: 5, musicCount: 2 }], q, 0) });

      case path === '/api/service/music/info': {
        const id = Number(q.get('musicId'));
        return ok(SONG_IDS.includes(id) ? song(id) : null);
      }
      case path === '/api/service/home/bangNew':
        return ok([{ name: '官方榜', bangList: [
          { id: 93, name: '飙升榜', pic: 'http://img1.kuwo.cn/b.png', pub: '2026-12-20' },
          { name: '没有 id 的 H5 榜' },
          { id: 93, name: '重复' },
          { id: 16, name: '热歌榜' },
        ] }]);
      case path === '/api/service/home/module':
        if (q.get('moduleId') === '2') return ok({ songList: [listed(3001), listed(3005)] });
        return ok({ musicList: SONG_IDS.slice(0, 40).map(song) });
      case path === '/api/service/bang/93/musics':
        return ok({ name: '飙升榜', pub: '2026-12-20', total: 45, musics: slice(SONG_IDS.slice(0, 45).map(song), q) });
      case path === '/api/service/category/list':
        return ok({ categories: [{ name: '风格', subCategories: [{ id: 11, name: '流行' }, { id: 12, name: '摇滚' }, { id: 11, name: '重复' }] }] });
      case !!(m = /^\/api\/service\/category(?:\/(\d+))?\/playlist$/.exec(path)): {
        const all = Array.from({ length: 70 }, (_, i) => listed(4000 + i + (m[1] ? Number(m[1]) * 100 : 0)));
        return ok({ total: all.length, playLists: slice(all, q) });
      }

      case path === '/api/service/album/501':
        return ok({ albumInfo: { albumId: 501, album: '专辑甲', artist: '歌手甲', artistId: 601, info: '简介', showtime: '2024-03-01' } });
      case path === '/api/service/album/music/501':
        return ok({ total: 9, resultList: slice(SONG_IDS.slice(0, 9).map(song), q) });
      case path === '/api/service/artist/601':
        return ok({ artistInfo: { id: 601, name: '歌手甲', pic: 'http://img1.kuwo.cn/s.jpg', info: '歌手简介' } });
      case path === '/api/service/artist/music/601':
        return ok({ total: 60, resultList: slice(SONG_IDS.slice(0, 60).map(song), q) });
      case path === '/api/service/artist/album/601':
        return ok({ total: 1, resultList: slice([{ albumId: 501, album: '专辑甲' }], q) });

      case !!(m = /^\/api\/service\/playlist\/info\/(\d+)$/.exec(path)): {
        const p = state.playlists[m[1]];
        const source = Number(q.get('source'));
        if (!p || !p.sources.includes(source)) return no(500, '歌单不存在');
        return ok({ ...listed(m[1]), creatorId: p.creatorId, sourceType: source === 13 ? 13 : undefined });
      }
      case !!(m = /^\/api\/service\/playlist\/(\d+)\/musicList$/.exec(path)): {
        const p = state.playlists[m[1]];
        const source = Number(q.get('source'));
        // Source 13 names the liked list but returns no songs.
        const songs = p && p.sources.includes(source) && source !== 13 ? p.songs : [];
        return ok({ total: songs.length, list: slice(songs.map(song), q) });
      }
      case path === '/api/service/playlist/userCreate':
        assert.equal(q.get('userId'), USER.uid);
        // No sourceType here, as in the real answer.
        return ok({ playLists: state.created.map(listed) });
      case path === '/api/service/playlist/fond':
        return ok({ id: 2002 });
      case path === '/api/service/collect/4/list': {
        const rows = state.collected.map((c) => ({ ...listed(c.id), sourceType: c.sourceType }));
        return ok({ total: rows.length, playLists: slice(rows, q) });
      }
      case path === '/api/service/collect/6/list':
        return ok({ total: 1, playLists: slice([{ id: 501, name: '专辑甲', artist: '歌手甲', artistId: 601 }], q) });
      case path === '/api/service/collect/7/list':
        return ok({ total: 1, artistList: slice([{ id: 601, name: '歌手甲' }], q) });
      case path === '/api/service/collect/multipleState':
        return ok({ result: [{ id: Number(q.get('sourceIds')), collect: q.get('sourceIds') === '501' }] });

      case path === '/api/service/playlist' && method === 'POST':
        assert.deepEqual(Object.keys(body).sort(), ['name', 'private']);
        state.playlists[2010] = { name: body.name, sources: [5], creatorId: Number(USER.uid), songs: [] };
        state.created.push(2010);
        return ok({ id: 2010 });
      case path === '/api/service/playlist' && method === 'PUT':
        assert.deepEqual(Object.keys(body).sort(), ['categoryList', 'description', 'id', 'name', 'pic']);
        Object.assign(state.playlists[body.id] || {}, { name: body.name, description: body.description });
        return ok(null);
      case path === '/api/service/playlist' && method === 'DELETE':
        state.created = state.created.filter((id) => !body.playlistIds.includes(id));
        return ok(null);
      case path === '/api/service/playlist/music': {
        const p = state.playlists[body.playListId];
        if (!p) return no(500);
        p.songs = [...new Set([...p.songs, ...body.musicIdList])];
        return ok(null);
      }
      case path === '/api/service/playlist/music/delete': {
        const p = state.playlists[body.playListId];
        if (!p) return no(500);
        p.songs = p.songs.filter((id) => !body.musicIdList.includes(id));
        return ok(null);
      }
      case path === '/api/service/collect' && method === 'POST':
        assert.deepEqual(Object.keys(body).sort(), ['op', 'source', 'sourceId', 'token', 'uid']);
        assert.equal(body.token, USER.token);
        return ok(null);

      case path === '/api/play/music/v2/audioUrl': {
        if (state.audio) return state.audio(q, request);
        const br = q.get('br');
        const flac = br === '2000' || br === '2000kflac';
        return ok({
          audioUrl: 'http://er.sycdn.kuwo.cn/x/' + q.get('musicId') + (flac ? '.flac' : '.mp3'),
          format: flac ? 'flac' : 'mp3',
          bitrate: flac ? 2000 : br === '128' || br === '128kmp3' ? 128 : 320,
          status: 1,
        });
      }
      default:
        assert.fail('unexpected request ' + method + ' ' + path);
    }
  }
  return { server, state, ok, no };
}
