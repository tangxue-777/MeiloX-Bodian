'use strict';
// Wraps an operation's start and steps so they run only with a stored login.
// (A step never sees a different account: flow.resume cancels that.)

const { fail } = require('../core/flow');
const { readSession } = require('../model/session');

const signedIn = (start) => (params, ctx) => {
  const session = readSession(ctx);
  return session ? start(params, ctx, session) : fail('AUTH_REQUIRED');
};

const signedStep = (step) => (response, data, ctx) => {
  const session = readSession(ctx);
  return session ? step(response, data, ctx, session) : fail('AUTH_REQUIRED');
};

module.exports = { signedIn, signedStep };
