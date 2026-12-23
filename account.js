'use strict';
// account.get: who is signed in. The nickname, avatar and membership are
// refreshed from Bodian and cached; the cache is what is shown if Bodian cannot
// be reached, and it never affects the login itself.

const { define, send, done } = require('../core/flow');
const { get, unwrap } = require('../api/client');
const { isObject } = require('../lib/text');
const { readSession, readProfile, accountOf } = require('../model/session');
const { signedStep } = require('./session-op');

define('account.get', {
  start(params, ctx) {
    const session = readSession(ctx);
    if (!session) return done(null);
    const query = { fromUid: session.uid, platform: 'ios' };
    return send(get(ctx, 'ucenter/users/pub/' + session.uid, query, { lenient: true }), 'profile', null);
  },
  steps: {
    profile: signedStep((response, d, ctx, session) => {
      const r = unwrap(response, ctx);
      if (!r.ok && r.kind === 'auth') return r.out;
      const data = r.ok && isObject(r.data) ? r.data : {};
      const user = isObject(data.userInfo) ? data.userInfo : data;
      const pay = isObject(data.payInfo) ? data.payInfo : user.payInfo;
      const built = accountOf(session, user, pay, readProfile(ctx), Date.now());
      const profile = JSON.stringify(built.profile);
      if (!r.ok || profile === ctx.storage.profile) return done(built.account);
      return done(built.account, Object.assign({}, ctx.storage, { profile }));
    }),
  },
});
