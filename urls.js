'use strict';
// Image and link URLs. The host only opens https on port 443 to hosts the
// manifest grants, and drops anything else, so URLs are normalised here rather
// than sent on to be dropped.

const { str } = require('../lib/text');

const HOST = /^https?:\/\/([^/?#:@]+)(?::(\d+))?(?=[/?#]|$)/i;

/**
 * An https URL (kuwo.cn hosts are upgraded from http), or undefined. Protocol
 * relative URLs are accepted because Bodian's image fields sometimes use them.
 */
function safeUrl(value) {
  let url = str(value).trim();
  if (!url || url.length > 8192 || /[\u0000-\u001f\u007f\s]/.test(url)) return undefined;
  if (url.startsWith('//')) url = 'https:' + url;
  const match = HOST.exec(url);
  if (!match) return undefined;
  const host = match[1].toLowerCase();
  if (/^https:/i.test(url)) return match[2] && match[2] !== '443' ? undefined : url;
  if (host === 'kuwo.cn' || host.endsWith('.kuwo.cn')) {
    if (match[2] && match[2] !== '80') return undefined;
    const rest = url.slice(match[0].length);
    return 'https://' + host + rest;
  }
  return undefined;
}

/** The first of the candidates that is a usable URL, or undefined. */
function firstUrl(...values) {
  for (const value of values) {
    const url = safeUrl(value);
    if (url) return url;
  }
  return undefined;
}

module.exports = { safeUrl, firstUrl };
