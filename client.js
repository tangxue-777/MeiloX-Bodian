'use strict';
// Requests to Bodian's API (https://bd-api.kuwo.cn/api/...) and the reading of
// its answers. Every answer is JSON shaped {code, msg, data}; code 200 is
// success. Two request shapes exist:
//
//   plain    uid and token in the query and in headers; used by almost
//            everything.
//   signed   plain plus a timestamp and a `sign` query parameter, used by the
//            player and one fallback path (see ops/playback.js).
//
// A token only works with the device id it was issued to, so the device id
// header always comes from model/session.js.

const { md5 } = require('../lib/md5');
const { encodeQuery } = require('../lib/qs');
const { isObject, str } = require('../lib/text');
const { readSession, guestDevid, deviceId } = require('../model/session');
const { fail, onRetry } = require('../core/flow');

const ORIGIN = 'https://bd-api.kuwo.cn';
const AGENT = 'Dart/3.3 (dart:io)';
const CLIENT_HEADERS = {
  plat: 'win', channel: 'W1', ver: '1.1.7', svrver: '13', 'api-ver': 'application/json', brand: 'Windows', net: 'wifi',
};

// Answers that mean "this login is not (or no longer) valid".
const SIGNED_OUT = [-101, 11012];
// Answers that mean "this account may not stream this song".
const NO_STREAM = [20012, 20018, 20019];

/** Bodian's own request signature, see signature() in the tests for a worked example. */
function signature(path, query, bodyText) {
  const letters = query.split('').filter((c) => /[A-Za-z0-9]/.test(c)).sort().join('');
  let seed = 'kuwotest' + letters;
  if (bodyText) seed += md5(bodyText + 'kuwotest');
  return md5(seed + path);
}

/**
 * Builds a host request.
 *
 *   spec.method   GET (default), POST, PUT, DELETE
 *   spec.path     under /api/, no leading slash
 *   spec.query    object, appended before uid/token
 *   spec.body     object, sent as JSON
 *   spec.auth     'session' (default): stored login if there is one, else none
 *                 'login': no stored login, uid=-1 as the sign-in endpoints expect
 *   spec.sign     add timestamp and sign
 *   spec.lenient  let the host hand network failures back as responses
 *   spec.final    do not resend a GET that fails (set on the resent one)
 */
function request(ctx, spec) {
  const login = spec.auth === 'login';
  const session = login ? null : readSession(ctx);
  const devid = login ? guestDevid(ctx) : deviceId(ctx);

  const query = Object.assign({}, spec.query);
  if (login) {
    query.uid = '-1';
    query.token = '';
  } else if (session) {
    query.uid = session.uid;
    query.token = session.token;
  }
  const path = '/api/' + spec.path;
  const bodyText = spec.body === undefined ? '' : JSON.stringify(spec.body);

  if (spec.sign) query.timestamp = String(Date.now());
  let text = encodeQuery(query);
  if (spec.sign) text += (text ? '&' : '') + 'sign=' + signature(path, text, bodyText);

  const headers = Object.assign({ 'user-agent': AGENT }, CLIENT_HEADERS, { devid, qimei36: devid });
  if (session) {
    headers.uid = session.uid;
    headers.token = session.token;
  }
  if (bodyText) headers['content-type'] = 'application/json';

  const out = { url: ORIGIN + path + (text ? '?' + text : ''), method: spec.method || 'GET', headers };
  if (bodyText) out.body = bodyText;
  if (spec.lenient) out.errorResponse = true;
  else if (out.method === 'GET' && !spec.final) {
    out.errorResponse = true;
    out.retry = spec;
  }
  return out;
}

onRetry((ctx, spec) => request(ctx, Object.assign({}, spec, { final: true })));

const get = (ctx, path, query, extra) => request(ctx, Object.assign({ path, query }, extra));
const post = (ctx, path, body, extra) => request(ctx, Object.assign({ method: 'POST', path, body }, extra));
const put = (ctx, path, body, extra) => request(ctx, Object.assign({ method: 'PUT', path, body }, extra));
const del = (ctx, path, body, extra) => request(ctx, Object.assign({ method: 'DELETE', path, body }, extra));

function parseBody(response) {
  const body = response && typeof response.body === 'string' ? response.body : '';
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch (_) {
    return null;
  }
}

/**
 * Reads a response.
 *   { ok: true, data, code }
 *   { ok: false, kind, code, out }   `out` is the Outcome that ends the
 *                                    operation; `kind` lets a step decide to try
 *                                    something else first:
 *     'network'  no usable HTTP answer      'auth'    login missing or expired
 *     'bad'      not Bodian's JSON          'stream'  account may not stream it
 *     'missing'  404                        'server'  any other refusal
 */
function unwrap(response, ctx) {
  const signedIn = !!readSession(ctx);
  const noAuth = () => fail(signedIn ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED');
  const status = response && typeof response.status === 'number' ? response.status : 0;

  if (status === 0) {
    const timeout = response && response.error === 'TIMEOUT';
    return { ok: false, kind: 'network', code: 0, out: fail(timeout ? 'TIMEOUT' : 'NETWORK') };
  }
  const json = parseBody(response);
  const code = isObject(json) ? Number(json.code) : NaN;

  if (status < 200 || status >= 300) {
    if (status === 401 || SIGNED_OUT.indexOf(code) >= 0) return { ok: false, kind: 'auth', code: status, out: noAuth() };
    if (status === 404) return { ok: false, kind: 'missing', code: status, out: fail('NOT_FOUND') };
    if (status === 403) return { ok: false, kind: 'server', code: status, out: fail('UNAVAILABLE') };
    return { ok: false, kind: 'network', code: status, out: fail('NETWORK') };
  }
  if (!isObject(json) || Number.isNaN(code)) return { ok: false, kind: 'bad', code: 0, out: fail('INVALID_RESPONSE') };
  if (code === 200) return { ok: true, code, data: json.data === undefined ? null : json.data, msg: str(json.msg) };
  if (SIGNED_OUT.indexOf(code) >= 0) return { ok: false, kind: 'auth', code, out: noAuth() };
  if (NO_STREAM.indexOf(code) >= 0) return { ok: false, kind: 'stream', code, out: fail('UNAVAILABLE') };
  return { ok: false, kind: 'server', code, msg: str(json.msg), out: fail('UNAVAILABLE') };
}

module.exports = { request, get, post, put, del, unwrap, signature, SIGNED_OUT, NO_STREAM, ORIGIN };
