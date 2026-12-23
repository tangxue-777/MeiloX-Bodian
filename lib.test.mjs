import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { md5 } = require('../src/lib/md5.js');
const b64 = require('../src/lib/base64.js');
const { quote, encodeQuery } = require('../src/lib/qs.js');
const text = require('../src/lib/text.js');

test('md5 matches node:crypto on fixed vectors', () => {
  for (const s of ['', 'a', 'abc', 'message digest', 'kuwotest', '波点音乐', '😀 emoji', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(65), 'x'.repeat(1000)]) {
    assert.equal(md5(s), createHash('md5').update(s, 'utf8').digest('hex'), JSON.stringify(s.slice(0, 20)));
  }
});

test('md5 matches node:crypto on random byte arrays of every small length', () => {
  for (let n = 0; n < 200; n++) {
    const bytes = randomBytes(n);
    assert.equal(md5(Array.from(bytes)), createHash('md5').update(bytes).digest('hex'), `length ${n}`);
  }
});

test('base64 round-trips and agrees with Buffer', () => {
  for (const s of ['', 'f', 'fo', 'foo', 'foob', 'fooba', 'foobar', '波点音乐 😀 [00:01.000]歌词', 'a'.repeat(1001)]) {
    assert.equal(b64.encodeText(s), Buffer.from(s, 'utf8').toString('base64'));
    assert.equal(b64.decodeText(Buffer.from(s, 'utf8').toString('base64')), s);
  }
  for (let n = 0; n < 100; n++) {
    const bytes = randomBytes(n);
    assert.equal(b64.encodeBytes(Array.from(bytes)), bytes.toString('base64'));
    assert.deepEqual(b64.decodeBytes(bytes.toString('base64')), Array.from(bytes));
    assert.deepEqual(b64.decodeBytes(bytes.toString('base64url')), Array.from(bytes));
  }
});

test('utf8 helpers agree with Buffer and tolerate bad input', () => {
  for (const s of ['', 'abc', '波点', '😀', 'a\u0000b']) {
    assert.deepEqual(text.utf8Bytes(s), Array.from(Buffer.from(s, 'utf8')));
    assert.equal(text.utf8Decode(Array.from(Buffer.from(s, 'utf8'))), s);
  }
  assert.equal(text.utf8Decode([0xff, 0x41]), '\ufffdA');
  assert.equal(text.utf8Decode([0xe6, 0xb3]), '\ufffd\ufffd');
  assert.equal(text.wellFormed('a\ud800b'), 'a\ufffdb');
  assert.deepEqual(text.utf8Bytes('\ud800'), [0xef, 0xbf, 0xbd]);
});

test('quote and encodeQuery match Python urllib.parse', () => {
  const samples = ['', 'a b', 'a+b', "it's (fine)*!~", '波点', 'a&b=c', '100%', '/api/x', '😀'];
  const script = 'import sys,json,urllib.parse as u\nprint(json.dumps([u.quote_plus(s) for s in json.loads(sys.stdin.read())]))';
  const expected = JSON.parse(execFileSync('python3', ['-I', '-c', script], { input: JSON.stringify(samples) }).toString());
  assert.deepEqual(samples.map(quote), expected);
  assert.equal(encodeQuery({ a: 1, b: 'x y', c: undefined, d: null, e: '' }), 'a=1&b=x+y&e=');
});

test('clip never splits a surrogate pair; label/count/pick behave', () => {
  assert.equal(text.clip('ab😀cd', 3), 'ab');
  assert.equal(text.clip('ab😀cd', 4), 'ab😀');
  assert.equal(text.label('   ', 'fallback'), 'fallback');
  assert.equal(text.label(' hi ', 'x'), 'hi');
  assert.equal(text.count('12.4'), 12);
  assert.equal(text.count(-1, 7), 7);
  assert.equal(text.count('abc', 7), 7);
  assert.equal(text.count(null, 3), 3);
  assert.equal(text.pick(undefined, null, 0, 1), 0);
});
