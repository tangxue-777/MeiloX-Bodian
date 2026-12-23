'use strict';
// What the plugin remembers between operations, and how it identifies the
// device. Storage layout:
//
//   session  (listed in manifest.sessionKeys) {"uid","token","devid"}; written
//            only when a QR login completes and cleared on logout. Nothing
//            volatile may live here: the host treats any change to a session
//            key as a different login and drops what it cached for the old one.
//   profile  display data refreshed by account.get (nickname, avatar,
//            membership); free to change without invalidating anything.

const { md5 } = require('../lib/md5');
const { isObject, plain, label } = require('../lib/text');
const { safeUrl } = require('./urls');

const UID = /^[1-9][0-9]{0,17}$/;
const DEVID = /^[0-9a-f]{32}$/;
const TOKEN = /^[\x21-\x7e]{1,512}$/;

function parseJson(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const value = JSON.parse(raw);
    return isObject(value) ? value : null;
  } catch (_) {
    return null;
  }
}

/** The stored login as {uid, token, devid}, or null when signed out. */
function readSession(ctx) {
  const value = parseJson(ctx && ctx.storage && ctx.storage.session);
  if (!value) return null;
  if (typeof value.uid !== 'string' || !UID.test(value.uid)) return null;
  if (typeof value.token !== 'string' || !TOKEN.test(value.token)) return null;
  if (typeof value.devid !== 'string' || !DEVID.test(value.devid)) return null;
  return { uid: value.uid, token: value.token, devid: value.devid };
}

/** Serialised with a fixed key order so an unchanged login is byte-identical. */
function encodeSession(session) {
  return JSON.stringify({ uid: session.uid, token: session.token, devid: session.devid });
}

/** The uid of the stored login, or '' when signed out. */
function sessionUid(ctx) {
  const session = readSession(ctx);
  return session ? session.uid : '';
}

/**
 * Bodian binds a token to the device id it was issued to. Before a login the id
 * is derived from this installation, so it is the same on every evaluation; at
 * login it is copied into the session and used from then on.
 */
function guestDevid(ctx) {
  const id = ctx && ctx.device && ctx.device.installationId;
  return md5('meilox-bodian:' + (typeof id === 'string' && id ? id : 'unknown'));
}

function deviceId(ctx) {
  const session = readSession(ctx);
  return session ? session.devid : guestDevid(ctx);
}

/** Opaque, changes with the login but reveals nothing usable about the token. */
function sessionRevision(session) {
  return md5('revision:' + session.uid + ':' + session.token).slice(0, 16);
}

function readProfile(ctx) {
  return parseJson(ctx && ctx.storage && ctx.storage.profile) || {};
}

const PAY_FLAGS = ['isVip', 'isVipBoolean', 'payVipType', 'actVipType', 'vipType'];

/** When the membership in a pay block runs out, in ms; 0 when it does not say. */
function expiryOf(pay) {
  const p = isObject(pay) ? pay : {};
  let latest = 0;
  for (const raw of [p.payExpireDate, p.actExpireDate, p.expireDate]) {
    let at = Number(raw);
    if (!Number.isFinite(at) && typeof raw === 'string') at = Date.parse(raw);
    if (!(at > 0)) continue;
    latest = Math.max(latest, at < 1e11 ? at * 1000 : at); // seconds or milliseconds
  }
  return latest;
}

/** Wire profile fields -> what is cached under `profile`. */
function profileFrom(user, pay) {
  const u = isObject(user) ? user : {};
  const out = { n: plain(u.nickname, 200), a: plain(u.headImg, 2048) };
  const vip = membershipOf(u, pay);
  if (vip !== undefined) out.v = vip;
  const until = expiryOf(pay);
  if (until) out.x = until;
  return out;
}

/**
 * Which membership to believe, the profile just read or the one remembered.
 * account.get reads a public profile, which may leave the pay block out, so its
 * bare "not a member" does not cancel a period the login reported that has not
 * run out. A pay block that says so does, and so does the date.
 */
function settleMembership(fresh, pay, known, now) {
  const running = known.x > now;
  if (fresh.v) return { v: fresh.v, x: fresh.x || (running ? known.x : undefined) };
  if (fresh.v === null) {
    const stated = isObject(pay) && PAY_FLAGS.some((f) => pay[f] !== undefined && pay[f] !== null);
    return !stated && known.v && running ? { v: known.v, x: known.x } : { v: null };
  }
  return known.v && known.x && !running ? { v: null } : { v: known.v, x: known.x };
}

const yes = (v) => v === true || v === 1 || v === '1' || v === 'true';

/**
 * Membership from whatever the server sent: undefined when it said nothing
 * either way, null when the account has none, {label} when it has one.
 */
function membershipOf(user, pay) {
  const u = isObject(user) ? user : {};
  const p = isObject(pay) ? pay : {};
  const flags = [u.isVip, p.isVipBoolean, p.isVip].filter((v) => v !== undefined && v !== null);
  const kinds = [p.payVipType, p.actVipType, p.vipType, u.vipType, u.payVipType].filter((v) => v !== undefined && v !== null);
  if (!flags.length && !kinds.length) return undefined;
  const active = flags.some(yes) || kinds.some((v) => Number(v) > 0);
  if (!active) return null;
  const named = plain(u.vipName || p.vipName, 64);
  if (named) return { label: named };
  const paid = Number(p.payVipType) > 0;
  const activity = Number(p.actVipType) > 0;
  return { label: !paid && activity ? '活动会员' : '波点会员' };
}

/** The Account the host wants, from the live profile and whatever is cached. */
function accountOf(session, user, pay, cached, now) {
  const fresh = profileFrom(user, pay);
  const known = cached || {};
  const membership = settleMembership(fresh, pay, known, now);
  const merged = { n: fresh.n || known.n || '', a: fresh.a || known.a || '', v: membership.v, x: membership.x };
  const account = {
    accountId: session.uid,
    displayName: label(merged.n, '波点用户 ' + session.uid, 200),
    sessionRevision: sessionRevision(session),
  };
  const avatar = safeUrl(merged.a);
  if (avatar) account.avatarUrl = avatar;
  if (merged.v === null) account.membership = null;
  else if (isObject(merged.v) && merged.v.label) account.membership = { label: label(merged.v.label, '波点会员', 64) };
  return { account, profile: merged };
}

/** Storage as it should be after signing out. */
function signedOutStorage(storage) {
  const next = Object.assign({}, storage || {});
  delete next.profile;
  delete next.qr;
  next.session = '';
  return next;
}

module.exports = {
  readSession, encodeSession, sessionUid, guestDevid, deviceId, sessionRevision,
  readProfile, profileFrom, membershipOf, accountOf, signedOutStorage,
};
