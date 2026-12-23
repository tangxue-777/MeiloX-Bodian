// A stand-in for MeiloX's script runtime, written after its source
// (ScriptRuntime.kt, ScriptNetworkPolicy.kt, ScriptContentParser.kt).
//
// It runs the built index.js in a bare JavaScript context, as the host's QuickJS
// does (no Buffer, URL, TextEncoder, atob, fetch or timers), follows the request
// hops, checks every request the way the host's network policy does, applies
// storage, and validates results with the host parser's rules.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';

const root = new URL('../', import.meta.url);
export const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', root), 'utf8'));
const script = new vm.Script(fs.readFileSync(new URL('index.js', root), 'utf8'), { filename: 'index.js' });

const MAX_RESULT_BYTES = 256 * 1024;
const MAX_STATE_BYTES = 64 * 1024;
const MAX_HOPS = 5;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const FORBIDDEN_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization', 'proxy-connection']);

const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function grantedHost(host) {
  return manifest.permissions.network.some((rule) =>
    rule.startsWith('*.') ? host.endsWith(rule.slice(1)) && host.length > rule.length - 1 : host === rule);
}

export function checkUrl(value) {
  assert.ok(value.length <= 8192, 'url too long');
  const url = new URL(value);
  assert.equal(url.protocol, 'https:', value);
  assert.ok(url.port === '', 'port must be 443: ' + value);
  assert.ok(!url.username && !url.password && !url.hash, 'userinfo or fragment: ' + value);
  assert.ok(grantedHost(url.hostname), 'host not granted: ' + url.hostname);
  assert.match(value, /^[\x21-\x7e]+$/, 'url must be printable ASCII');
  return url;
}

export function checkHeaders(headers = {}) {
  const entries = Object.entries(headers);
  assert.ok(entries.length <= 32);
  for (const [key, value] of entries) {
    assert.match(key, /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/);
    assert.equal(typeof value, 'string', 'header ' + key);
    assert.match(value, /^[\t\x20-\x7e]*$/, 'header ' + key);
    assert.ok(!FORBIDDEN_HEADERS.has(key.toLowerCase()), 'forbidden header ' + key);
  }
}

function checkRequest(request) {
  checkUrl(request.url);
  const method = (request.method || 'GET').toUpperCase();
  assert.ok(METHODS.has(method), 'method ' + method);
  checkHeaders(request.headers);
  if (request.body !== undefined) {
    assert.equal(typeof request.body, 'string');
    assert.ok(method !== 'GET' && method !== 'HEAD', 'GET with a body');
  }
  return method;
}

export class NetworkDown extends Error {}

export class Host {
  /** `server(request)` returns {status, body} or throws NetworkDown. */
  constructor(server, { storage = {}, debug = true, installationId = 'install-0001' } = {}) {
    this.server = server;
    this.storage = { ...storage };
    this.debug = debug;
    this.installationId = installationId;
    this.log = [];
  }

  context(readOnly) {
    const context = {
      account: {}, apiVersion: manifest.apiVersion, config: {},
      storage: { ...this.storage },
      secureRandomBase64: randomBytes(32).toString('base64'),
      device: { installationId: this.installationId },
    };
    if (readOnly) context.readOnlyStorage = true;
    return context;
  }

  /** Runs one operation: {ok:true, value, requests} or {ok:false, error, reason, requests}. */
  call(operation, params = {}) {
    const concurrent = manifest.concurrentReadOperations.includes(operation);
    const sandbox = vm.createContext({});
    if (this.debug) sandbox.__BODIAN_DEBUG__ = true;
    script.runInContext(sandbox);
    let state = null;
    let response = null;
    const requests = [];
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const context = JSON.stringify(this.context(concurrent));
      const expression = response === null
        ? `sourcePlugin[${JSON.stringify(operation)}](${JSON.stringify(params)},${context})`
        : `sourcePlugin.onResponse(${JSON.stringify(operation)},${JSON.stringify(response)},${JSON.stringify(state)},${context})`;
      const raw = vm.runInContext(
        `(function(){"use strict";const r=${expression};if(r&&typeof r.then==="function")throw new Error("promise");return JSON.stringify(r===undefined?null:r);})()`,
        sandbox, { timeout: 3000 });
      assert.ok(Buffer.byteLength(raw, 'utf8') <= MAX_RESULT_BYTES, operation + ': result too large');
      const result = JSON.parse(raw);
      const envelope = isObject(result) ? result : undefined;

      if (envelope && 'request' in envelope) {
        assert.ok(hop < MAX_HOPS - 1, operation + ': too many requests');
        const request = envelope.request;
        const method = checkRequest(request);
        state = envelope.state ?? null;
        assert.ok(bytes(state) <= MAX_STATE_BYTES, operation + ': state too large');
        assert.ok(!JSON.stringify(state).includes(this.sessionToken() || '\u0000'), operation + ': token in state');
        const sent = { ...request, method };
        requests.push(sent);
        this.log.push(sent);
        try {
          const answer = this.server(sent);
          response = { status: answer.status ?? 200, headers: {}, setCookies: [], body: answer.body ?? '' };
        } catch (error) {
          if (!(error instanceof NetworkDown)) throw error;
          if (!request.errorResponse) return { ok: false, error: 'NETWORK', requests };
          response = { status: 0, headers: {}, setCookies: [], body: '', error: 'NETWORK' };
        }
        continue;
      }

      if (envelope && 'error' in envelope) return { ok: false, error: envelope.error, reason: envelope.reason, requests };

      let storageChanged = false;
      if (envelope && 'storage' in envelope) {
        const next = envelope.storage;
        assert.ok(Object.keys(next).length <= 64 && bytes(next) <= MAX_STATE_BYTES);
        for (const value of Object.values(next)) assert.equal(typeof value, 'string', 'storage values are strings');
        storageChanged = JSON.stringify(next) !== JSON.stringify(this.storage);
        assert.ok(!(concurrent && storageChanged), operation + ': concurrent read changed storage');
        for (const key of manifest.sessionKeys) {
          if ((next[key] ?? '') !== (this.storage[key] ?? '')) {
            assert.equal(operation, 'feature.invoke', operation + ' changed the login');
          }
        }
        this.storage = { ...next };
      }
      const value = envelope && 'result' in envelope ? envelope.result : result;
      return { ok: true, value, storageChanged, requests };
    }
    throw new Error('unreachable');
  }

  sessionToken() {
    try {
      return JSON.parse(this.storage.session || 'null')?.token;
    } catch {
      return undefined;
    }
  }

  /** call(), asserting success. */
  value(operation, params) {
    const out = this.call(operation, params);
    assert.ok(out.ok, `${operation} failed: ${out.error} ${out.reason || ''}`);
    return out.value;
  }
}

// ---- host parser rules ----

const text = (v, max = 1000, allowEmpty = false) => {
  assert.equal(typeof v, 'string', 'expected a string, got ' + JSON.stringify(v));
  assert.ok(v.length <= max, 'string too long');
  if (!allowEmpty) assert.ok(v.trim().length > 0, 'blank string');
};
const optionalText = (v, max = 1000) => { if (v !== undefined && v !== null) text(v, max, true); };
const optionalId = (v) => { if (v !== undefined && v !== null) text(v, 2048); };
const optionalLong = (v) => {
  if (v !== undefined && v !== null) assert.ok(Number.isSafeInteger(v) && v >= 0, 'expected a non-negative integer, got ' + JSON.stringify(v));
};
const artwork = (v) => { if (v !== undefined && v !== null) { text(v, 8192); checkUrl(v); } };
const list = (v, max) => { assert.ok(Array.isArray(v), 'expected a list'); assert.ok(v.length <= max, 'list too long'); };

function artists(v) {
  if (v === undefined || v === null) return;
  list(v, 50);
  for (const a of v) {
    if (typeof a === 'string') text(a);
    else { text(a.name); optionalId(a.artistId); }
  }
}

export const check = {
  track(t) {
    text(t.trackId, 2048);
    text(t.title);
    artists(t.artists);
    if (t.album !== undefined && t.album !== null) {
      if (typeof t.album === 'string') text(t.album, 1000, true);
      else { text(t.album.title, 1000, true); optionalId(t.album.albumId); }
    }
    optionalLong(t.durationMs);
    artwork(t.artworkUrl);
  },
  album(a) {
    text(a.albumId, 2048);
    text(a.title);
    artists(a.artists);
    artwork(a.artworkUrl);
    optionalLong(a.trackCount);
    optionalText(a.description, 10000);
    optionalLong(a.publishedAtMs);
  },
  artist(a) {
    text(a.artistId, 2048);
    text(a.name);
    artwork(a.artworkUrl);
    optionalText(a.description, 10000);
  },
  playlist(p) {
    text(p.playlistId, 2048);
    text(p.title);
    artwork(p.artworkUrl);
    optionalText(p.creatorName);
    optionalLong(p.trackCount);
    optionalText(p.description, 10000);
    for (const action of p.editableActions || []) {
      assert.ok(manifest.capabilities.includes('playlist.' + action), 'undeclared action ' + action);
    }
  },
  item(i, expected) {
    text(i.type, 30);
    assert.ok(['track', 'playlist', 'album', 'artist'].includes(i.type));
    if (expected) assert.equal(i.type, expected);
    assert.ok(isObject(i[i.type]), 'item without payload');
    check[i.type](i[i.type]);
  },
  /** A SourcePage for a request with this limit and cursor. */
  page(p, { limit, cursor } = {}, each) {
    list(p.items, limit ?? 1000);
    p.items.forEach(each);
    if (p.hasMore !== undefined) assert.equal(typeof p.hasMore, 'boolean');
    if (p.nextCursor !== undefined && p.nextCursor !== null) text(p.nextCursor, 4096);
    if (p.hasMore) assert.ok(p.items.length > 0 && !(p.nextCursor && p.nextCursor === cursor), 'paging does not advance');
  },
  feed(f, { cursor } = {}) {
    list(f.sections, 30);
    const ids = new Set();
    for (const section of f.sections) {
      text(section.id, 2048);
      assert.ok(!ids.has(section.id));
      ids.add(section.id);
      text(section.title, 1000, true);
      assert.ok(['playlists', 'tracks', 'albums', 'artists'].includes(section.layout), section.layout);
      list(section.items, 100);
      for (const item of section.items) check.item(item, section.layout.slice(0, -1));
    }
    const categories = f.categories || [];
    list(categories, 100);
    for (const c of categories) { text(c.id, 2048); text(c.title); }
    assert.equal(new Set(categories.map((c) => c.id)).size, categories.length, 'duplicate category');
    if (f.nextCursor !== undefined && f.nextCursor !== null) text(f.nextCursor, 4096);
    if (f.hasMore) assert.ok(f.nextCursor !== cursor && !(f.nextCursor == null && f.sections.length === 0));
  },
  account(a) {
    text(a.accountId, 2048);
    optionalText(a.sessionRevision, 4096);
    text(a.displayName);
    artwork(a.avatarUrl);
    if (a.membership !== undefined && a.membership !== null) text(a.membership.label, 64);
  },
  playbackResource(r) {
    text(r.uri, 8192);
    checkUrl(r.uri);
    text(r.quality, 50);
    checkHeaders(r.headers);
    assert.ok(Number.isSafeInteger(r.expiresAtMs) && r.expiresAtMs > Date.now(), 'expiry in the past');
    if (r.contentLength !== undefined) assert.ok(r.contentLength > 0);
    optionalText(r.contentId, 256);
    optionalText(r.mimeType, 100);
    assert.ok(['NO_STORE', 'ALLOW', undefined].includes(r.cachePolicy));
  },
};
