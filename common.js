'use strict';
// Helpers shared by the operations.

const { isObject, count } = require('../lib/text');

/** The rows in a response's data: data itself, or its first array under `keys`. */
function rows(data, ...keys) {
  if (Array.isArray(data)) return data;
  if (!isObject(data)) return [];
  for (const key of keys) if (Array.isArray(data[key])) return data[key];
  return [];
}

/** data.total, or undefined when the server did not say. */
function totalOf(data) {
  const n = isObject(data) ? count(data.total, -1) : -1;
  return n < 0 ? undefined : n;
}

module.exports = { rows, totalOf };
