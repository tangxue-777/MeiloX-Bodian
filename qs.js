'use strict';
// Query strings the way Python's urllib.parse.urlencode writes them. Bodian's
// request signature is computed over the query text, so the text that is signed
// has to be exactly the text that is sent.

const { wellFormed } = require('./text');

/** quote_plus: unreserved characters are letters, digits and _.-~ ; space is +. */
function quote(value) {
  return encodeURIComponent(wellFormed(value))
    .replace(/%20/g, '+')
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** key=value pairs in insertion order; undefined and null values are skipped. */
function encodeQuery(params) {
  const parts = [];
  for (const key of Object.keys(params || {})) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    parts.push(quote(key) + '=' + quote(value));
  }
  return parts.join('&');
}

module.exports = { quote, encodeQuery };
