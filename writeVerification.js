const { randomInt, createHash, timingSafeEqual } = require('node:crypto');

const codeLifetime = 5 * 60 * 1000;
const attemptWindow = 10 * 60 * 1000;
const resendDelay = 60 * 1000;
const digest = value => createHash('sha256').update(value).digest();

module.exports = function createWriteVerification({ pool, getSession, localDevSession, readForm, send, verifyPassword, lineToken }) {
  const verified = new WeakSet();
  const challenges = new WeakMap();
  const attempts = new Map();
  const sends = new Map();
  const isVerified = session => session === localDevSession || (session && verified.has(session));
  const json = (res, status, body) => send(res, status, 'application/json', JSON.stringify(body));

  function prune(now) {
    for (const [username, entry] of attempts) if (entry.expires <= now) attempts.delete(username);
    for (const [username, expires] of sends) if (expires <= now) sends.delete(username);
  }

  function takeAttempt(username, now) {
    let entry = attempts.get(username);
    if (!entry || entry.expires <= now) {
      entry = { count: 0, expires: now + attemptWindow };
      attempts.set(username, entry);
    }
    if (entry.count >= 6) return false;
    entry.count++;
    return true;
  }

  async function pushLineMessage(recipient, text) {
    if (!lineToken || !/^U[0-9a-f]{32}$/i.test(recipient || '')) throw new Error('LINE verification unavailable');
    const response = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + lineToken },
      body: JSON.stringify({ to: recipient, messages: [{
        type: 'text', text
      }] })
    });
    if (!response.ok) throw new Error('LINE code delivery failed');
  }

  async function sendLineCode(recipient, purpose) {
    const code = String(randomInt(1000000)).padStart(6, '0');
    await pushLineMessage(recipient, 'Your MetaCargo code ' + purpose + ' is ' + code + '. It expires in 5 minutes. Do not share it.');
    return { code: digest(code), expires: Date.now() + codeLifetime, remaining: 5 };
  }

  function checkLineCode(challenge, code) {
    if (challenge.expires <= Date.now() || challenge.remaining <= 0) return false;
    challenge.remaining--;
    return /^[0-9]{6}$/.test(code) && timingSafeEqual(digest(code), challenge.code);
  }

  async function handle(req, res) {
    if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: 'Forbidden.' });
    const session = getSession(req);
    if (!session || session.role === 'guest') return json(res, 401, { error: 'Sign in before changing data.' });
    if (req.method === 'GET' || isVerified(session)) {
      return json(res, 200, { verified: Boolean(isVerified(session)), lineAvailable: Boolean(lineToken) });
    }
    const form = await readForm(req);
    const action = form?.get('action');
    if (!['password', 'line-send', 'line-code'].includes(action)) {
      return json(res, 400, { error: 'Choose a verification method.' });
    }

    const now = Date.now();
    const username = session.username;
    if (action === 'line-send') {
      if (!lineToken) return json(res, 503, { error: 'LINE verification is not configured.' });
      if ((sends.get(username) || 0) > now) return json(res, 429, { error: 'Wait one minute before requesting another code.' });
      sends.set(username, now + resendDelay);
      const { rows } = await pool.query('SELECT lineconnection FROM users WHERE userid = $1 LIMIT 2', [username]);
      const recipient = rows.length === 1 ? rows[0].lineconnection : null;
      if (!/^U[0-9a-f]{32}$/i.test(recipient || '')) {
        return json(res, 409, { error: 'This account has no linked LINE account.' });
      }
      try {
        const challenge = await sendLineCode(recipient, 'to allow database changes');
        if (getSession(req) !== session) return json(res, 401, { error: 'Sign in again to verify.' });
        challenges.set(session, challenge);
        return json(res, 200, { sent: true });
      } catch {
        return json(res, 503, { error: 'LINE could not send a verification code. Try your password.' });
      }
    }

    if (!takeAttempt(username, now)) return json(res, 429, { error: 'Too many attempts. Try again in 10 minutes.' });
    let matches;
    if (action === 'password') {
      const password = form.get('password') || '';
      const { rows } = await pool.query('SELECT password FROM users WHERE userid = $1 LIMIT 2', [username]);
      const saved = rows.length === 1 ? rows[0].password : null;
      matches = Boolean(password && password.length <= 128 && typeof saved === 'string' && await verifyPassword(password, saved));
    } else {
      const challenge = challenges.get(session);
      if (!challenge || challenge.expires <= now || challenge.remaining <= 0) {
        return json(res, 400, { error: 'Request a new LINE code.' });
      }
      matches = checkLineCode(challenge, form.get('code') || '');
    }
    if (!matches) return json(res, 403, { error: action === 'password' ? 'Incorrect password.' : 'Incorrect LINE code.' });
    if (getSession(req) !== session) return json(res, 401, { error: 'Sign in again to verify.' });
    verified.add(session);
    challenges.delete(session);
    attempts.delete(username);
    return json(res, 200, { verified: true });
  }

  return { handle, isVerified, prune, pushLineMessage };
};
