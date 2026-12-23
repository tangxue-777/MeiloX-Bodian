'use strict';
// Small, dependency-free text and value helpers. The QuickJS runtime has no
// TextEncoder, atob, URL or Intl, so everything here is plain ECMAScript.

/**
 * Replaces unpaired surrogates, which encodeURIComponent would throw on.
 * Written as a loop because older QuickJS builds lack regex lookbehind.
 */
function wellFormed(value) {
  const text = String(value);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) out += text[i];
    else {
      const d = c < 0xdc00 ? text.charCodeAt(i + 1) : NaN;
      if (d >= 0xdc00 && d <= 0xdfff) out += text[i] + text[++i];
      else out += '\uFFFD';
    }
  }
  return out;
}

/** UTF-8 bytes of a string, as an array of numbers. */
function utf8Bytes(input) {
  const text = wellFormed(input);
  const out = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      cp = 0x10000 + ((cp - 0xd800) << 10) + (text.charCodeAt(++i) - 0xdc00);
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return out;
}

/** Lenient UTF-8 decoder: malformed sequences become U+FFFD. */
function utf8Decode(bytes) {
  let out = '';
  const n = bytes.length;
  for (let i = 0; i < n;) {
    const b = bytes[i++];
    let cp = 0xfffd;
    if (b < 0x80) cp = b;
    else if (b >= 0xc2 && b < 0xe0 && i < n && (bytes[i] & 0xc0) === 0x80) {
      cp = ((b & 0x1f) << 6) | (bytes[i++] & 63);
    } else if (b >= 0xe0 && b < 0xf0 && i + 1 < n && (bytes[i] & 0xc0) === 0x80 && (bytes[i + 1] & 0xc0) === 0x80) {
      cp = ((b & 0x0f) << 12) | ((bytes[i] & 63) << 6) | (bytes[i + 1] & 63);
      i += 2;
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
    } else if (b >= 0xf0 && b < 0xf5 && i + 2 < n && (bytes[i] & 0xc0) === 0x80 &&
      (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80) {
      cp = ((b & 0x07) << 18) | ((bytes[i] & 63) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63);
      i += 3;
      if (cp < 0x10000 || cp > 0x10ffff) cp = 0xfffd;
    }
    if (cp > 0xffff) {
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else out += String.fromCharCode(cp);
  }
  return out;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A string when given a string or a finite number, otherwise the fallback. */
function str(value, fallback) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback === undefined ? '' : fallback;
}

/** Cuts to at most `max` UTF-16 units without splitting a surrogate pair. */
function clip(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

/** Trimmed, never-empty text, capped at `max` units. */
function label(value, fallback, max) {
  const text = clip(str(value).trim(), max || 1000);
  return text || fallback;
}

/** Trimmed text that may be empty. */
function plain(value, max) {
  return clip(str(value).trim(), max || 1000);
}

/** A non-negative integer; anything else becomes the fallback. */
function count(value, fallback) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return fallback === undefined ? 0 : fallback;
  return Math.min(Math.round(n), 2147483647);
}

/** The first argument that is neither undefined nor null. */
function pick(...values) {
  for (const v of values) if (v !== undefined && v !== null) return v;
  return undefined;
}

const uniq = (items) => Array.from(new Set(items));

module.exports = { wellFormed, utf8Bytes, utf8Decode, isObject, str, clip, label, plain, count, pick, uniq };
