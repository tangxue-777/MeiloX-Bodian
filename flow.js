'use strict';
// The host talks to a source in turns: it calls an operation, the operation
// either answers or asks for one HTTP request, the host performs it and calls
// onResponse with the result, and so on (at most four requests per operation).
// This module turns that into steps. An operation is
//
//   { start(params, ctx) -> Outcome, steps: { name(response, data, ctx) -> Outcome } }
//
// and an Outcome is one of
//
//   done(value[, storage])      answer; `storage` replaces the stored values
//   send(request, step, data)   perform `request`, then run steps[step] with `data`
//   fail(error[, reason])       end the operation with a host error code
//
// `data` travels through the host as JSON (the host caps it at 64 KiB), so it
// carries ids and small results, never credentials: every evaluation re-reads
// the session from storage instead.

const { sessionUid } = require('../model/session');

const done = (value, storage) => ({ k: 'done', value, storage });
const send = (request, step, data) => ({ k: 'send', request, step, data });
const fail = (error, reason) => ({ k: 'fail', error, reason });

const operations = Object.create(null);

// The host allows an operation this many requests.
const MAX_REQUESTS = 4;
const NO_ANSWER = { status: 0, headers: {}, body: '', error: 'NETWORK' };

// The app's HTTP client does not retry by itself, so one failed connection would
// reach the listener as an error. api/client.js marks every read that has nothing
// to fall back on with `retry`, and such a read is sent once more before the
// failure is believed. Writes are never resent: the first one may have arrived.
let rebuild = null;
const onRetry = (build) => { rebuild = build; };

function define(name, operation) {
  operations[name] = operation;
  return operation;
}

// `sent` counts the requests this operation has made so far.
function render(operation, outcome, ctx, sent) {
  if (!outcome || typeof outcome.k !== 'string') return { error: 'INVALID_RESPONSE' };
  if (outcome.k === 'done') {
    const value = outcome.value === undefined ? null : outcome.value;
    return outcome.storage ? { result: value, storage: outcome.storage } : value;
  }
  if (outcome.k === 'send') {
    const request = Object.assign({}, outcome.request);
    const retry = request.retry;
    delete request.retry;
    const data = outcome.data === undefined ? null : outcome.data;
    if (sent >= MAX_REQUESTS) {
      // Only a resent read can use up the allowance early. An optional request
      // is then treated as unanswered; a required one ends the operation.
      if (!request.errorResponse || retry) return { error: 'NETWORK' };
      return render(operation, guarded(() => operation.steps[outcome.step](NO_ANSWER, data, ctx)), ctx, sent);
    }
    const state = { s: outcome.step, d: data, u: sessionUid(ctx), n: sent + 1 };
    if (retry) state.r = retry;
    return { request, state };
  }
  return outcome.reason ? { error: outcome.error, reason: outcome.reason } : { error: outcome.error };
}

// An exception inside a plugin is reported by the host as a plugin failure and
// counts against the source, so unexpected data is turned into an ordinary
// INVALID_RESPONSE instead. Tests set globalThis.__BODIAN_DEBUG__ to see them.
function guarded(run) {
  try {
    return run();
  } catch (error) {
    if (globalThis.__BODIAN_DEBUG__) throw error;
    return fail('INVALID_RESPONSE');
  }
}

function start(name, params, ctx) {
  const operation = operations[name];
  if (!operation) return { error: 'UNSUPPORTED' };
  const input = params && typeof params === 'object' ? params : {};
  return render(operation, guarded(() => operation.start(input, ctx)), ctx, 0);
}

function resume(name, response, state, ctx) {
  const operation = operations[name];
  if (!operation || !state || typeof state !== 'object') return { error: 'INVALID_RESPONSE' };
  const step = typeof state.s === 'string' ? operation.steps[state.s] : undefined;
  if (!step) return { error: 'INVALID_RESPONSE' };
  // The login this operation began under is not the one in storage any more
  // (someone signed in or out meanwhile): its answer would be for the wrong account.
  if ((state.u || '') !== sessionUid(ctx)) return { error: 'CANCELLED' };
  const sent = Number(state.n) || 1;
  if (state.r && response && response.status === 0) {
    if (sent >= MAX_REQUESTS) return { error: response.error === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK' };
    return render(operation, guarded(() => send(rebuild(ctx, state.r), state.s, state.d)), ctx, sent);
  }
  return render(operation, guarded(() => step(response, state.d, ctx)), ctx, sent);
}

module.exports = { done, send, fail, define, start, resume, operations, onRetry };
