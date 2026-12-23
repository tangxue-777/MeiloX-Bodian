'use strict';
// The host pages with {offset, limit, cursor}; Bodian pages with a page number
// and a page size. Cursors here are the offset of the next unread row, and the
// page size is chosen to divide that offset, so every host page is one request.

const { count } = require('../lib/text');

function position(params) {
  const p = params || {};
  const cursor = typeof p.cursor === 'string' && /^[0-9]{1,9}$/.test(p.cursor) ? Number(p.cursor) : null;
  return {
    offset: cursor !== null ? cursor : count(p.offset, 0),
    limit: Math.max(1, Math.min(count(p.limit, 30), 1000)),
  };
}

/** The largest page size up to min(limit, max) that divides `offset`. */
function pageSize(offset, limit, max) {
  let size = Math.max(1, Math.min(limit, max));
  while (offset % size !== 0) size--;
  return size;
}

/**
 * A host page built from one Bodian page. `consumed` counts the rows the server
 * sent, including any that were skipped as unusable.
 */
function page(items, offset, consumed, size, total) {
  const next = offset + consumed;
  const more = items.length > 0 && (total > 0 ? next < total : consumed >= size);
  return more ? { items, hasMore: true, nextCursor: String(next) } : { items, hasMore: false };
}

module.exports = { position, pageSize, page };
