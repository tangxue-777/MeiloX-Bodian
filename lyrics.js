'use strict';
// lyrics.get. Lyrics come from a different server, mlyric.kuwo.cn, which takes a
// base64 query and answers with the LRC text in base64. No login is sent.

const { define, send, done, fail } = require('../core/flow');
const { isObject, str } = require('../lib/text');
const { encodeText, decodeText } = require('../lib/base64');
const { numeric } = require('../model/ids');

const AGENT = 'Dart/3.3 (dart:io)';
const ENDPOINT = 'https://mlyric.kuwo.cn/mobi.s?f=bodian&q=';

function lyricRequest(id) {
  const query = 'type=lyric&req=2&lrcx=0&rid=' + id + '&songname=&artist=&corp=kuwo&fromchannel=bodian';
  return { url: ENDPOINT + encodeURIComponent(encodeText(query)), method: 'GET', headers: { 'user-agent': AGENT } };
}

function parseContent(body) {
  let json;
  try {
    json = JSON.parse(body);
  } catch (_) {
    return '';
  }
  if (!isObject(json)) return '';
  const holder = isObject(json.data) ? json.data : json;
  return str(holder.content);
}

define('lyrics.get', {
  start(params) {
    const id = numeric(params.trackId);
    return id ? send(lyricRequest(id), 'text', null) : done(null);
  },
  steps: {
    text(response) {
      const status = response && typeof response.status === 'number' ? response.status : 0;
      if (status < 200 || status >= 300) return fail(status === 0 ? 'NETWORK' : 'UNAVAILABLE');
      const content = parseContent(str(response.body));
      // Word-timing tags such as <0,300> are not part of LRC.
      const lrc = content ? decodeText(content).replace(/<[^>\n]*>/g, '').trim() : '';
      return done(lrc ? { text: lrc } : null);
    },
  },
});
