'use strict';
// Base64 without atob/btoa (absent in QuickJS), plus UTF-8 text wrappers.

const { utf8Bytes, utf8Decode } = require('./text');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = {};
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET[i]] = i;
LOOKUP['-'] = 62;
LOOKUP._ = 63;

function encodeBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += ALPHABET[a >> 2] + ALPHABET[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? ALPHABET[c & 63] : '=';
  }
  return out;
}

/** Accepts standard and URL-safe alphabets, missing padding and whitespace. */
function decodeBytes(text) {
  const clean = String(text).replace(/[^A-Za-z0-9+/_-]/g, '');
  const out = [];
  let bits = 0;
  let acc = 0;
  for (let i = 0; i < clean.length; i++) {
    acc = (acc << 6) | LOOKUP[clean[i]];
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 255);
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

const encodeText = (text) => encodeBytes(utf8Bytes(text));
const decodeText = (b64) => utf8Decode(decodeBytes(b64));

module.exports = { encodeBytes, decodeBytes, encodeText, decodeText };
