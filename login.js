'use strict';
// feature.invoke: the host's QR sign-in protocol.
//
//   startQrLogin   -> {ticket, url}; the host draws `url` as a QR code
//   pollQrLogin    -> {state, authenticated}; called every couple of seconds
//   cancelQrLogin  -> true
//   sessionState   -> {authenticated, kind}
//   logout         -> true
//
// The listener scans the code with the Bodian phone app and confirms there. The
// code is confirmed when qrCodeStatus says 3, and only then is it exchanged for a
// token. The ticket carries the code, so nothing has to be stored while waiting.

const { define, send, done, fail } = require('../core/flow');
const { get, post, unwrap } = require('../api/client');
const { isObject, str } = require('../lib/text');
const { numeric } = require('../model/ids');
const { readSession, encodeSession, guestDevid, profileFrom, signedOutStorage } = require('../model/session');

const QR_PAGE = 'https://bodian-oia.kuwo.cn/bodian/download.html?pageName=login_pc&pt=3&id=';
const CODE = /^[0-9A-Za-z]{8,64}$/;
const TICKET = /^bd1\.([0-9A-Za-z]{8,64})$/;
const STATUS_EXPIRED = 2;
const STATUS_CONFIRMED = 3;
const AUTH = { auth: 'login' };
const POLL = { auth: 'login', lenient: true };

const waiting = (state) => done({ state, authenticated: false });

define('feature.invoke', {
  start(params, ctx) {
    if (params.feature !== 'login') return fail('UNSUPPORTED');
    switch (params.action) {
      case 'startQrLogin':
        return send(get(ctx, 'ucenter/login/qrCode', null, AUTH), 'code', null);
      case 'pollQrLogin': {
        const match = TICKET.exec(isObject(params.parameters) ? str(params.parameters.ticket) : '');
        if (!match) return waiting('expired');
        return send(get(ctx, 'ucenter/login/qrCodeStatus', { qrCode: match[1] }, POLL), 'status', { code: match[1] });
      }
      case 'cancelQrLogin':
        return done(true);
      case 'sessionState':
        return done({ authenticated: !!readSession(ctx), kind: 'mobile' });
      case 'logout':
        return done(true, signedOutStorage(ctx.storage));
      default:
        return fail('UNSUPPORTED');
    }
  },
  steps: {
    code(response, d, ctx) {
      const r = unwrap(response, ctx);
      if (!r.ok) return r.out;
      const code = str(isObject(r.data) ? r.data.qrCode : '');
      if (!CODE.test(code)) return fail('INVALID_RESPONSE');
      return done({ ticket: 'bd1.' + code, url: QR_PAGE + encodeURIComponent(code) });
    },
    status(response, d, ctx) {
      const r = unwrap(response, ctx);
      // A poll that failed is not the end of the attempt: the host asks again
      // every two seconds and gives up by itself.
      if (!r.ok) return waiting('pending');
      const status = Number(isObject(r.data) ? r.data.status : NaN);
      if (status === STATUS_EXPIRED) return waiting('expired');
      if (status !== STATUS_CONFIRMED) return waiting('pending');
      const body = { authType: 10, qrCode: d.code };
      return send(post(ctx, 'ucenter/users/login', body, POLL), 'login', null);
    },
    login(response, d, ctx) {
      const r = unwrap(response, ctx);
      // Confirmed but not exchanged yet: the next poll asks again.
      if (!r.ok) return r.kind === 'auth' ? r.out : waiting('scanned');
      const data = isObject(r.data) ? r.data : {};
      const user = isObject(data.userInfo) ? data.userInfo : {};
      const session = { uid: numeric(data.id) || numeric(user.id), token: str(data.token), devid: guestDevid(ctx) };
      if (!readSession({ storage: { session: encodeSession(session) } })) return fail('INVALID_RESPONSE');
      const current = readSession(ctx);
      if (current && current.uid !== session.uid) return fail('PERMISSION_DENIED');
      const profile = profileFrom(data.userInfo, data.payInfo);
      return done({ state: 'authenticated', authenticated: true }, Object.assign({}, ctx.storage, {
        session: encodeSession(session),
        profile: JSON.stringify(profile),
      }));
    },
  },
});
