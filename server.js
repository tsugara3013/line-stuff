const createCargoRoutes = require('./cargoRoutes');
const { createSalesOrderRoutes } = require('./salesOrders');
const createRoleRoutes = require('./roleRoutes');
const renderAddPanel = require('./addPanel');
const createWriteVerification = require('./writeVerification');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { runManualStockImport, startStockSchedule, StockImportError } = require('./stockUpdate');

const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const localDev = process.argv.slice(2).includes('--local-no-login');
if (localDev && process.env.NODE_ENV === 'production') {
  throw new Error('Local sign-in bypass cannot run in production. Use npm start.');
}
const localDevSession = { role: 'admin', username: 'admin' };
const sessions = new Map();
const loginAttempts = new Map();
const sessionLifetime = 8 * 60 * 60 * 1000;
const loginWindow = 60 * 1000;
function menuChoice(path, label, scene, artwork = '<span></span><span></span>') {
  return `<a class="menu-choice" href="${path}">
    <span class="menu-art ${scene}" aria-hidden="true">${artwork}</span>
    <span class="menu-label">${label}</span>
  </a>`;
}

const inventoryChoice = menuChoice('/inventory', 'Meta Inventory', 'scene-warehouse');
const memberChoices = menuChoice('/cargo', 'Meta Cargo', 'scene-dock') +
  menuChoice('/vehicle', 'Your Vehicle', 'scene-road');
const salesOrdersChoice = menuChoice('/sales-orders', 'Sales Orders', 'scene-sales-orders');
const userSettingsChoice = menuChoice('/settings', 'Settings', 'scene-settings');
const customersChoice = menuChoice('/customers', 'Customers', 'scene-customers');
const roleSettingsChoice = menuChoice('/roles', 'Role Setting', 'scene-roles',
  ['hard-hat', 'headset', 'uniform', 'office', 'suit'].map(style => '<span class="profile-' + style + '"></span>').join(''));
const loginPage = readFileSync(path.join(__dirname, 'login.html'), 'utf8');
const homePage = readFileSync(path.join(__dirname, 'home.html'), 'utf8');

function sessionId(req) {
  return (req.headers.cookie || '').match(/(?:^|;\s*)metacargo_session=([a-f0-9]{64})(?:;|$)/)?.[1];
}

function isLocalDevRequest(req) {
  return localDev && req.socket.remoteAddress === '127.0.0.1' &&
    /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host || '') &&
    req.headers['sec-fetch-site'] !== 'cross-site' &&
    !Object.keys(req.headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-'));
}

function getSession(req) {
  if (isLocalDevRequest(req)) return localDevSession;
  const session = sessions.get(sessionId(req));
  return session && session.expires > Date.now() ? session : null;
}

function canUseCargo(session) {
  return session.role === 'member' || session.role === 'admin';
}

function menuPreferenceScope(req, session) {
  const identity = session.role === 'guest' ? sessionId(req) : session.username;
  return createHash('sha256').update(session.role + ':' + identity).digest('hex');
}

function cookie(req, value, maxAge) {
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  return 'metacargo_session=' + value + '; Path=/; HttpOnly; SameSite=Lax' +
    (maxAge == null ? '' : '; Max-Age=' + maxAge) + (secure ? '; Secure' : '');
}

function redirect(res, location) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

function startSession(req, res, role, username = 'Guest', createdAt = null, remember = true) {
  const id = randomBytes(32).toString('hex');
  sessions.delete(sessionId(req));
  sessions.set(id, { role, username, createdAt, expires: Date.now() + sessionLifetime });
  res.appendHeader('Set-Cookie', cookie(req, id, remember ? sessionLifetime / 1000 : null));
  return redirect(res, '/');
}

function escapeHtml(value) {
  return value.replace(/[&<>"]/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'
  })[character]);
}

const externalHotbarShortcuts = [
  ['https://siamnomura.codex.co.th/delivery_order', 'Delivery Order'],
];

const mastheadAccount = readFileSync(path.join(__dirname, 'masthead-account.html'), 'utf8').trim();

const selectedRollsPanel = readFileSync(path.join(__dirname, 'selected-rolls.html'), 'utf8').trim();
function withUsername(html, session) {
  if (html.includes('{{selected-rolls-panel}}')) {
    const scope = createHash('sha256').update(session.role + ':' + session.username).digest('hex');
    html = html.replace('{{selected-rolls-panel}}', () => selectedRollsPanel.replace('{{selection-scope}}', scope));
  }
  html = html.replace('{{masthead-account}}', () => mastheadAccount);
  if (html.includes('{{hotbar-internal}}')) {
    const shortcuts = [['/inventory', 'Inventory']];
    if (canUseCargo(session)) {
      shortcuts.push(['/cargo', 'Cargo'], ['/vehicle', 'Your Vehicle'], ['/roles', 'Role Setting'], ['/sales-orders', 'Sales Orders']);
    }
    const scope = createHash('sha256').update(session.role + ':' + session.username).digest('hex');
    const renderLinks = items => items.map(([url, label]) => {
        const external = url.startsWith('https://');
        const target = external ? ' target="_blank" rel="noopener noreferrer" aria-label="' +
          escapeHtml(label) + ' (opens in new tab)"' : '';
        return '<a href="' + escapeHtml(url) + '"' + target + '>' + escapeHtml(label) + '</a>';
    }).join('');
    html = html.replace('{{hotbar-scope}}', scope)
      .replace('{{hotbar-internal}}', () => renderLinks(shortcuts))
      .replace('{{hotbar-external}}', () => canUseCargo(session) ? renderLinks(externalHotbarShortcuts) : '');
  }
  return html.replace('{{username}}', () => escapeHtml(session.username));
}

function loginResponse(res, status, message = '', username = '') {
  const html = loginPage.replace('{{login-message}}', message)
    .replace('{{login-username}}', () => escapeHtml(username));
  return send(res, status, 'text/html', html);
}

function equalText(left, right) {
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

const lineChannel = process.env.LINE_CHANNEL_ID;
const lineSecret = process.env.LINE_CHANNEL_SECRET;
const lineCallback = process.env.LINE_CALLBACK_URL;
const lineRegistrations = new Map();
const registerPage = readFileSync(path.join(__dirname, 'register.html'), 'utf8');
const registrationLifetime = 10 * 60 * 1000;
const scryptAsync = require('node:util').promisify(require('node:crypto').scrypt);

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const key = await scryptAsync(password, salt, 64);
  return ['scrypt', salt, key.toString('hex')].join('$');
}

async function verifyPassword(password, stored) {
  if (!stored.startsWith('scrypt$')) return equalText(password, stored);
  if (!/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(stored)) return false;
  return equalText(await hashPassword(password, stored.split('$')[1]), stored);
}

function registrationKey(req) {
  return (req.headers.cookie || '').match(/(?:^|;\s*)metacargo_line_flow=([a-f0-9]{64})(?:;|$)/)?.[1];
}

function registrationCookie(req, res, value, maxAge) {
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', 'metacargo_line_flow=' + value +
    '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + (secure ? '; Secure' : ''));
}

function pendingRegistration(req) {
  const entry = lineRegistrations.get(registrationKey(req));
  return entry?.expires > Date.now() ? entry : null;
}

function beginLineSignIn(req, res, linkSession = null) {
  if (!pool || !lineChannel || !lineSecret || !lineCallback) {
    return linkSession ? redirect(res, '/settings?line=unavailable') : loginResponse(res, 503, 'LINE sign-in is unavailable.');
  }
  lineRegistrations.delete(registrationKey(req));
  const state = randomBytes(32).toString('hex');
  const verifier = randomBytes(32).toString('base64url');
  lineRegistrations.set(state, { verifier, linkSession, expires: Date.now() + registrationLifetime });
  registrationCookie(req, res, state, registrationLifetime / 1000);
  const query = new URLSearchParams({
    response_type: 'code', client_id: lineChannel, redirect_uri: lineCallback,
    state, scope: 'profile', prompt: 'login', disable_auto_login: 'true', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url')
  });
  return redirect(res, 'https://access.line.me/oauth2/v2.1/authorize?' + query);
}

async function completeLineAuthorization(req, res, params) {
  const key = registrationKey(req);
  const pending = pendingRegistration(req);
  if (!pending?.verifier || params.get('state') !== key) {
    return loginResponse(res, 400, 'LINE sign-in expired. Start again.');
  }
  lineRegistrations.delete(key);
  registrationCookie(req, res, '', 0);
  const code = params.get('code');
  if (pending.linkSession && getSession(req) !== pending.linkSession) return redirect(res, '/settings?line=expired');
  if (!code) return pending.linkSession ? redirect(res, '/settings?line=cancelled') : loginResponse(res, 400, 'LINE sign-in was cancelled.');
  let stage = 'token exchange';
  try {
    const tokenResponse = await fetch('https://api.line.me/oauth2/v2.1/token', {
      method: 'POST', signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: lineCallback,
        client_id: lineChannel, client_secret: lineSecret, code_verifier: pending.verifier
      })
    });
    if (!tokenResponse.ok) throw new Error('LINE token exchange failed');
    const token = (await tokenResponse.json()).access_token;
    if (typeof token !== 'string' || !token) throw new Error('LINE access token missing');
    stage = 'profile fetch';
    const profileResponse = await fetch('https://api.line.me/v2/profile', {
      headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000)
    });
    if (!profileResponse.ok) throw new Error('LINE profile fetch failed');
    const { userId, displayName } = await profileResponse.json();
    if (typeof userId !== 'string' || !userId || typeof displayName !== 'string') {
      throw new Error('LINE profile incomplete');
    }
    stage = 'account lookup';
    if (pending.linkSession) return await connectLineAccount(req, res, pending.linkSession, userId, displayName);
    return await signInWithLine(req, res, userId, displayName);
  } catch (error) {
    console.error('LINE sign-in failed during ' + stage + ':', error.code || error.name);
    return pending.linkSession ? redirect(res, '/settings?line=unavailable') : loginResponse(res, 502, 'LINE sign-in could not be completed. Try again.');
  }
}

function showRegistration(res, status, message = '', withLine = true) {
  const page = registerPage.replace('{{registration-message}}', () => escapeHtml(message))
    .replace('{{registration-intro}}', withLine
      ? 'Your LINE account is verified. Create an account with LINE only or choose a MetaCargo username and password.'
      : 'Choose a MetaCargo username and password. You can connect LINE later from Settings.')
    .replace('{{registration-line-option}}', withLine
      ? '<form method="post" action="/register"><button type="submit" name="mode" value="line-only">Skip username and password</button><p>Use Sign in with LINE next time.</p></form>' : '')
    .replace('{{registration-action}}', withLine ? '/register' : '/register/password');
  return send(res, status, 'text/html', page);
}

function validRegistration(fields, username, password) {
  return /^[\p{L}\p{N}_.-]{3,50}$/u.test(username) && password.length >= 4 &&
    password.length <= 128 && password === fields.get('confirm');
}

function takeLoginAttempt(req) {
  const ip = req.socket.remoteAddress;
  const now = Date.now();
  const previous = loginAttempts.get(ip);
  const attempts = previous?.expires > now ? previous : { count: 0, expires: now + loginWindow };
  if (attempts.count >= 10) return false;
  attempts.count++;
  loginAttempts.set(ip, attempts);
  return true;
}

async function registerWithPassword(req, res) {
  const page = (status, message) => showRegistration(res, status, message, false);
  if (!pool) return page(503, 'Registration is temporarily unavailable.');
  if (!takeLoginAttempt(req)) return page(429, 'Too many attempts. Try again in a minute.');
  const fields = await readForm(req);
  if (!fields) return page(413, 'Registration form is too large.');
  const username = (fields.get('username') || '').trim();
  const password = fields.get('password') || '';
  if (!validRegistration(fields, username, password)) {
    return page(400, 'Use a valid username and enter a matching password of 4 to 128 characters.');
  }
  try {
    const created = await pool.query(
      'INSERT INTO users (userid, password, role, level) ' +
      "VALUES ($1, $2, 'worker', 3) ON CONFLICT (userid) DO NOTHING RETURNING created_at",
      [username, await hashPassword(password)]
    );
    if (!created.rowCount) return page(409, 'That username is already registered.');
    lineRegistrations.delete(registrationKey(req));
    registrationCookie(req, res, '', 0);
    return startSession(req, res, 'member', username, created.rows[0].created_at);
  } catch (error) {
    console.error('Password registration failed:', error.code || error.name);
    return page(503, 'Registration is temporarily unavailable.');
  }
}

function greetLineUser(userId) {
  if (!process.env.LINE_ACCESS_TOKEN) return;
  writeVerification.pushLineMessage(userId, 'Welcome to MetaCargo! Your account is ready. Contact your admin if you need a different role.')
    .catch(error => console.warn('LINE welcome message failed:', error.name));
}

async function beginConnectLine(req, res) {
  const session = getSession(req);
  if (!session || session.role === 'guest' || session === localDevSession) return redirect(res, '/settings?line=signin');
  if (!pool || !takeLoginAttempt(req)) return redirect(res, '/settings?line=unavailable');
  const form = await readForm(req);
  const password = form?.get('password') || '';
  const { rows: [account] } = await pool.query(
    'SELECT password, lineconnection FROM users WHERE userid = $1', [session.username]
  );
  if (account?.lineconnection?.trim()) return redirect(res, '/settings?line=already-connected');
  if (!account || !password || password.length > 128 || !await verifyPassword(password, account.password)) {
    return redirect(res, '/settings?line=password');
  }
  if (getSession(req) !== session) return redirect(res, '/settings?line=expired');
  return beginLineSignIn(req, res, session);
}

async function connectLineAccount(req, res, session, userId, displayName) {
  if (getSession(req) !== session) return redirect(res, '/settings?line=expired');
  const db = await pool.connect();
  let linked;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
    if (getSession(req) !== session) {
      await db.query('ROLLBACK');
      return redirect(res, '/settings?line=expired');
    }
    linked = await db.query(`
      UPDATE users SET lineconnection = $2, linename = $3
      WHERE userid = $1 AND NULLIF(btrim(lineconnection), '') IS NULL
        AND NOT EXISTS (SELECT 1 FROM users WHERE lineconnection = $2)
    `, [session.username, userId, displayName]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
  }
  if (!linked.rowCount) return redirect(res, '/settings?line=already-connected');
  greetLineUser(userId);
  return redirect(res, '/settings?line=connected');
}

async function registerWithLine(req, res) {
  const pending = pendingRegistration(req);
  if (!pending?.userId) return loginResponse(res, 401, 'Verify LINE again to register.');
  if (pending.submitting) return showRegistration(res, 409, 'Registration is already in progress.');
  if (!pool || !lineChannel || !lineSecret || !lineCallback) {
    return showRegistration(res, 503, 'LINE registration is unavailable.');
  }
  const fields = await readForm(req);
  if (!fields) return showRegistration(res, 413, 'Registration form is too large.');
  const skip = fields.get('mode') === 'line-only';
  const username = skip ? 'line-' + randomBytes(12).toString('hex') : (fields.get('username') || '').trim();
  const password = skip ? randomBytes(32).toString('base64url') : fields.get('password') || '';
  if (!skip && !validRegistration(fields, username, password)) {
    return showRegistration(res, 400, 'Use a valid username and enter a matching password of 4 to 128 characters.');
  }
  if (pendingRegistration(req) !== pending) return loginResponse(res, 401, 'Verify LINE again to register.');
  if (pending.submitting) return showRegistration(res, 409, 'Registration is already in progress.');
  pending.submitting = true;
  try {
    const passwordHash = await hashPassword(password);
    if (pendingRegistration(req) !== pending) return loginResponse(res, 401, 'Verify LINE again to register.');
    return await createLineAccount(req, res, pending.userId, pending.displayName, { username, passwordHash });
  } finally {
    pending.submitting = false;
  }
}

async function createLineAccount(req, res, userId, displayName, credentials) {
  const client = await pool.connect();
  let createdAt;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
    const created = await client.query(
      'INSERT INTO users (userid, password, lineconnection, linename, role, level) ' +
      "SELECT $1, $2, $3, $4, 'worker', 3 WHERE NOT EXISTS (SELECT 1 FROM users WHERE lineconnection = $3) " +
      'ON CONFLICT (userid) DO NOTHING RETURNING created_at',
      [credentials.username, credentials.passwordHash, userId, displayName]
    );
    await client.query('COMMIT');
    if (!created.rowCount) return showRegistration(res, 409, 'That username or LINE account is already registered.');
    createdAt = created.rows[0].created_at;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('LINE registration failed:', error.code || error.name);
    return showRegistration(res, 503, 'Registration is temporarily unavailable.');
  } finally {
    client.release();
  }
  lineRegistrations.delete(registrationKey(req));
  registrationCookie(req, res, '', 0);
  greetLineUser(userId);
  return startSession(req, res, 'member', credentials.username, createdAt, false);
}

async function signInWithLine(req, res, userId, displayName) {
  const linked = await pool.query('SELECT userid, level, created_at FROM users WHERE lineconnection = $1 LIMIT 2', [userId]);
  if (linked.rows.length > 1) {
    console.warn('LINE sign-in blocked because the profile is linked to multiple accounts.');
    return loginResponse(res, 409, 'This LINE account is linked to multiple MetaCargo accounts. Sign in with your username and password until the link is corrected.');
  }
  if (!linked.rows.length) {
    const key = randomBytes(32).toString('hex');
    lineRegistrations.set(key, { userId, displayName, expires: Date.now() + registrationLifetime });
    registrationCookie(req, res, key, registrationLifetime / 1000);
    return redirect(res, '/register');
  }
  return startSession(req, res, linked.rows[0].level === 0 ? 'admin' : 'member', linked.rows[0].userid, linked.rows[0].created_at, false);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readForm(req, limit = 4096) {
  const body = await readBody(req, limit);
  return body === null ? null : new URLSearchParams(body.toString('utf8'));
}

async function signIn(req, res) {
  if (!pool) return loginResponse(res, 503, 'Account sign-in is unavailable. Guest access is available.');
  const ip = req.socket.remoteAddress;
  if (!takeLoginAttempt(req)) return loginResponse(res, 429, 'Too many attempts. Try again in a minute.');

  const fields = await readForm(req);
  if (!fields) return loginResponse(res, 413, 'Sign-in form is too large.');
  const username = fields.get('username') || '';
  const password = fields.get('password') || '';
  let account;
  try {
    const result = await pool.query('SELECT password, level, created_at FROM users WHERE userid = $1 LIMIT 2', [username]);
    if (result.rows.length === 1) account = result.rows[0];
  } catch (error) {
    console.error('Account lookup failed:', error.code || error.name);
    return loginResponse(res, 503, 'Account sign-in is unavailable. Guest access is available.');
  }
  const passwordMatches = await verifyPassword(password, account?.password ?? '');
  if (!username || !password || !account || !passwordMatches) {
    return loginResponse(res, 401, 'Incorrect username or password.', username);
  }
  loginAttempts.delete(ip);
  return startSession(req, res, account.level === 0 ? 'admin' : 'member', username, account.created_at);
}


const columns = ['day', 'film_type', 'brand', 'grade', 'width', 'thickness', 'length', 'barcode', 'roll_id', 'inventory', 'destination'];
const defaultPageSize = 50;
const connectionString = process.env.ONEUSE_DATABASE || process.env.DATABASE_URL;
const inventorySource = readFileSync(path.join(__dirname, 'mainline.sql'), 'utf8').trim();

const pool = connectionString ? new (require('pg').Pool)({ connectionString, connectionTimeoutMillis: 5000 }) : null;
pool?.on('error', error => console.error('PostgreSQL pool error:', error.code || error.name));

const writeVerification = createWriteVerification({
  pool, getSession, localDevSession, readForm, send, verifyPassword, lineToken: process.env.LINE_ACCESS_TOKEN
});

const menu = readFileSync(path.join(__dirname, 'site-menu.html'), 'utf8').trim();
const customerPage = readFileSync(path.join(__dirname, 'customers.html'), 'utf8').replace('<!-- site-menu -->', menu);
const roleSettingsPage = readFileSync(path.join(__dirname, 'roles.html'), 'utf8').replace('<!-- site-menu -->', menu);
const deliveryPage = readFileSync(path.join(__dirname, 'delivery.html'), 'utf8').replace('<!-- site-menu -->', menu);
const assets = new Map([
  ['/inventory', ['index.html', 'text/html']],
  ['/settings', ['settings.html', 'text/html']],
  ['/sales-orders', ['sales-orders.html', 'text/html']],
  ['/sales-orders.js', ['sales-orders.js', 'text/javascript']],
  ['/cargo', ['cargo.html', 'text/html']],
  ['/vehicle', ['vehicle.html', 'text/html']],
  ['/cargo.js', ['cargo.js', 'text/javascript']],
  ['/cargo-group.js', ['cargo-group.js', 'text/javascript']],
  ['/roles.js', ['roles.js', 'text/javascript']],
  ['/calendar.js', ['calendar.js', 'text/javascript']],
  ['/roll-menu.js', ['roll-menu.js', 'text/javascript']],
  ['/roll-history.js', ['roll-history.js', 'text/javascript']],
  ['/selected-rolls.js', ['selected-rolls.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/menu-backdrops.css', ['menu-backdrops.css', 'text/css']],
  ['/menu.js', ['menu.js', 'text/javascript']],
  ['/hotbar.js', ['hotbar.js', 'text/javascript']],
  ['/notifications.js', ['notifications.js', 'text/javascript']],
  ['/customers.js', ['customers.js', 'text/javascript']],
  ['/write-verification.js', ['write-verification.js', 'text/javascript']]
].map(([url, [file, type]]) => {
  let body = readFileSync(path.join(__dirname, file), 'utf8');
  if (type === 'text/html') {
    body = body.replace('<!-- site-menu -->', menu);
    if (url === '/cargo') {
      body = body
        .replace('{{add-trip-instructions}}', () => renderAddPanel('Add trip instructions',
          '<label>Trip instructions <textarea name="instructions" maxlength="1000" rows="2"></textarea></label>'))
        .replace('{{add-destination-instructions}}', () => renderAddPanel('Add destination instructions',
          '<label>Destination instructions <textarea name="destinationInstruction" maxlength="500" rows="2"></textarea></label>'))
        .replace('{{add-customer-instructions}}', () => renderAddPanel('Add customer instructions',
          '<label>Customer instructions <textarea name="stopInstruction" maxlength="500" rows="2"></textarea></label>'));
    }
  }
  return [url, { body, type }];
}));

function isCalendarDate(day) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !day.startsWith('0000-') &&
    new Date(day).toJSON()?.slice(0, 10) === day;
}

async function inventory(params) {
  const requestedPageSize = Number(params.get('pageSize'));
  const pageSize = requestedPageSize >= 10 && requestedPageSize <= 100 && requestedPageSize % 10 === 0
    ? requestedPageSize : defaultPageSize;
  const page = Number(params.get('page') || 1);
  const day = params.get('day') || '';
  if (!Number.isInteger(page) || page < 1 || page > 1000000 ||
      (day && !isCalendarDate(day))) {
    throw Object.assign(new Error('Enter a valid day and page.'), { status: 400 });
  }
  const grouped = params.get('grouped') === '1';
  const unassignedOnly = params.get('unassignedOnly') === '1';
  const unassignedCondition = "NULLIF(btrim(destination::text), '') IS NULL";
  const requestedGroups = (params.get('groupBy') ?? 'barcode,inventory,grade').split(',');
  const grouping = columns.filter(key => key !== 'day' && key !== 'roll_id' && requestedGroups.includes(key));
  const groupExpressions = grouping.flatMap(key => key === 'barcode'
    ? ['barcode_group', 'CASE WHEN barcode_group IS NULL THEN inventory_row_id END']
    : [key]);
  const filters = columns.flatMap(key => {
    if ((grouped && key === 'roll_id') || (unassignedOnly && key === 'destination')) return [];
    const value = params.get(key)?.trim().slice(0, 120);
    return value ? [[key, value]] : [];
  });
  const preview = !filters.length && params.get('preview') === '1';
  if (!filters.length && !preview) return { rows: [], total: 0, pageSize };
  if (!pool) {
    throw Object.assign(new Error('Set ONEUSE_DATABASE or DATABASE_URL to load inventory.'), { status: 503 });
  }
  if (preview && !grouped) {
    const result = await pool.query(
      'SELECT ' + columns.join(', ') + ', inventory_row_id, barcode_group FROM (' + inventorySource +
      ' WHERE m.id IN (SELECT id FROM mainline WHERE stock_on_hand' + (unassignedOnly ? ' AND ' + unassignedCondition : '') +
      ' ORDER BY random() LIMIT 10)' +
      ') AS preview_rows ORDER BY barcode_date ASC NULLS LAST, roll_id'
    );
    return { rows: result.rows, total: result.rowCount, pageSize };
  }
  const offset = (page - 1) * pageSize;

  const where = filters.map(([key], index) => key === 'day'
    ? 'day = $' + (index + 1)
    : 'strpos(lower(' + key + '::text), lower($' + (index + 1) + ')) > 0');
  if (unassignedOnly) where.push(unassignedCondition);
  const condition = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const values = filters.map(([, value]) => value);
  const groupedColumns = grouped ? columns.map(key => {
    if (key === 'barcode' && grouping.includes(key)) return 'coalesce(barcode_group, max(barcode)) AS barcode';
    if (key === 'roll_id') return 'min(roll_id) AS roll_id';
    return 'CASE WHEN count(' + key + ') = count(*) AND min(' + key + ') = max(' + key +
      ') THEN min(' + key + ') END AS ' + key;
  }) : [];
  const resultSource = grouped
    ? ', result_rows AS (SELECT ' + groupedColumns.join(', ') + ', min(barcode_date) AS barcode_date, count(*)::int AS amount, CASE WHEN count(*) = 1 THEN min(inventory_row_id) END AS inventory_row_id, ' +
      'CASE WHEN count(*) = 1 THEN min(barcode) END AS single_barcode FROM matches ' +
      'GROUP BY ' + (groupExpressions.length ? groupExpressions.join(', ') : '()') + ' HAVING count(*) > 0)'
    : '';
  const rowSource = grouped ? 'result_rows' : 'matches';
  const order = 'barcode_date ASC NULLS LAST, day DESC NULLS LAST, roll_id' + (grouped ? ', barcode, inventory, grade' : '');
  const result = await pool.query(
    'WITH source AS (' + inventorySource + ' WHERE m.stock_on_hand), matches AS (SELECT * FROM source' + condition + ')' + resultSource +
    ', page_rows AS (SELECT ' + columns.join(', ') + (grouped ? ', amount, inventory_row_id, single_barcode' : ', inventory_row_id, barcode_group') + ', barcode_date' +
    ' FROM ' + rowSource + ' ORDER BY ' + (preview ? 'random()' : order) + ' LIMIT $' + (values.length + 1) +
    ' OFFSET $' + (values.length + 2) + ') ' +
    'SELECT (SELECT count(*) FROM ' + (preview ? 'page_rows' : rowSource) + ') AS total, ' +
    'coalesce(json_agg(to_jsonb(page_rows) - \'barcode_date\' ORDER BY ' + order + '), \'[]\'::json) AS rows FROM page_rows',
    [...values, preview ? 10 : pageSize, preview ? 0 : offset]
  );
  return { rows: result.rows[0].rows, total: Number(result.rows[0].total), pageSize };
}

function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
  res.end(body);
}

const stockJobs = new Map();
let activeStockJob;

function requestStockImport(username) {
  if (activeStockJob) return activeStockJob;
  const id = randomBytes(16).toString('hex');
  const job = { id, status: 202, result: { id } };
  activeStockJob = job;
  stockJobs.set(id, job);
  runManualStockImport(() => {
    job.notice = { id, message: username + ' is updating stock' };
    const viewers = new Set();
    for (const connection of updates.clients) {
      const session = notificationSession(connection);
      if (session) viewers.add(session);
    }
    for (const session of viewers) {
      addStockNotice(session, job.notice);
      publishNotifications(session);
    }
  }).then(result => {
    job.status = result.busy ? 409 : 200;
    job.result = result.busy ? { error: 'Stock import is already running.' } : { inserted: result.inserted };
  }).catch(error => {
    const message = error instanceof StockImportError ? error.message : 'Stock import failed.';
    console.error(message, error.cause?.code || error.cause?.name || error.name);
    job.status = 503;
    job.result = { error: message };
  }).finally(() => {
    activeStockJob = undefined;
    setTimeout(() => stockJobs.delete(id), 10 * 60 * 1000).unref();
  });
  return job;
}

function notifyGroup(groupUrl, event = { type: 'cargo.group.updated' }) {
  for (const connection of updates.clients) {
    if (connection.cargoGroup === groupUrl && connection.readyState === 1 &&
        (connection.localDev || sessions.get(connection.sessionId)?.expires > Date.now())) {
      connection.send(JSON.stringify(event));
    }
  }
}

const { createCargoDelivery, getCargo, showCargoDelivery, ownsVehicleDelivery, uploadCargoWorkbook, cancelCargoPlan, getTransferPreset, verifyCargoExport, getCargoCustomer, getCargoDrivers, changePlanLock, canDeleteGroupFromList } = createCargoRoutes({
  pool, deliveryPage, getSession, canUseCargo, readForm, readBody, isCalendarDate,
  send, redirect, escapeHtml, withUsername, notifyGroup, notifyPlan, editorLevel: session => editorLevel(session)
});

const { accountLevel, editorLevel, showRoles, updateRole } = createRoleRoutes({
  pool, page: roleSettingsPage, localDevSession, getSession, readForm, send, escapeHtml, withUsername,
  renameSessions(previous, current) {
    for (const session of sessions.values()) {
      if (session.role !== 'guest' && session.username === previous) session.username = current;
    }
  }
});


const cargoWriteRoutes = new Set(['/api/cargo', '/api/cargo/cancel', '/api/cargo/workbooks', '/api/cargo/edit', '/api/cargo/plan', '/api/cargo/plan/release']);

async function operationalLevel(session) {
  try {
    return await accountLevel(session);
  } catch (error) {
    console.error('Operational permission lookup failed:', error.code || error.name);
    return null;
  }
}

function canWriteOperations(level) {
  return level === 0 || level === 1 || level === 2;
}

async function showCustomers(req, res, session, url) {
  if (!canUseCargo(session)) return redirect(res, '/');
  const page = (status, title, content) => send(res, status, 'text/html', withUsername(customerPage, session)
    .replace(/{{(customer-title|customer-content)}}/g, (_, key) => key === 'customer-title' ? escapeHtml(title) : content));
  if (url.pathname === '/customers') {
    const { rows } = await pool.query('SELECT id, code, decode FROM public.customercode ORDER BY lower(decode), code, id');
    const list = rows.map(customer => {
      const name = escapeHtml(customer.decode || customer.code || 'Customer ' + customer.id);
      return '<li><a class="customer-detail-link" href="/customers/detail?id=' + customer.id + '">' +
        '<strong>' + name + '</strong><small>' + escapeHtml(customer.code || '') + '</small></a></li>';
    }).join('');
    return page(200, 'Customers', '<label class="customer-search">Search customers <input type="search" id="customer-search" placeholder="Name or code"></label>' +
      '<p id="customer-search-empty" role="status"' + (rows.length ? ' hidden' : '') + '>No customers found.</p>' +
      '<ul class="customer-list" id="customer-list">' + list + '</ul>');
  }

  const id = Number(url.searchParams.get('id'));
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return page(404, 'Customer not found', '<a href="/customers">Back to Customers</a>');
  }
  const canWrite = canWriteOperations(await operationalLevel(session));
  const detailUrl = '/customers/detail?' + new URLSearchParams({ id });
  if (req.method === 'POST') {
    if (req.headers['sec-fetch-site'] === 'cross-site' || !canWrite) return send(res, 403, 'text/plain', 'You cannot change customer remarks.');
    const form = await readForm(req, 16000);
    if (form?.get('action') === 'delete') {
      const remarkId = form.get('remarkId') || '';
      if (!/^[0-9]{1,18}$/.test(remarkId)) return send(res, 400, 'text/plain', 'Choose a remark to delete.');
      const result = await pool.query('DELETE FROM public.customer_remarks WHERE customer_id = $1 AND id = $2', [id, remarkId]);
      if (!result.rowCount) return send(res, 404, 'text/plain', 'Remark not found for this customer.');
      return redirect(res, detailUrl + '&status=deleted');
    }
    const remark = form?.get('usualRemark')?.trim();
    if (!remark || remark.length > 1000) return send(res, 400, 'text/plain', 'Enter a usual remark of up to 1000 characters.');
    if (form.get('action') === 'edit') {
      const remarkId = form.get('remarkId') || '';
      const revision = form.get('revision') || '';
      if (!/^[0-9]{1,18}$/.test(remarkId) || !/^[a-f0-9]{32}$/.test(revision)) {
        return send(res, 400, 'text/plain', 'Choose a valid remark to edit.');
      }
      const result = await pool.query(
        'UPDATE public.customer_remarks SET remark = $3 WHERE customer_id = $1 AND id = $2 AND md5(remark) = $4',
        [id, remarkId, remark, revision]
      );
      if (!result.rowCount) return send(res, 409, 'text/plain', 'This remark changed or was deleted. Reopen the customer page and try again.');
      return redirect(res, detailUrl + '&status=updated');
    }
    const result = await pool.query(
      'INSERT INTO public.customer_remarks (customer_id, remark, added_by) SELECT id, $2, $3 FROM public.customercode WHERE id = $1',
      [id, remark, session.username]
    );
    if (!result.rowCount) return page(404, 'Customer not found', '<a href="/customers">Back to Customers</a>');
    return redirect(res, detailUrl + '&status=saved');
  }
  const { rows: [customer] } = await pool.query('SELECT code, decode FROM public.customercode WHERE id = $1', [id]);
  if (!customer) return page(404, 'Customer not found', '<a href="/customers">Back to Customers</a>');
  const { rows: remarks } = await pool.query(
    'SELECT id, remark, added_by, md5(remark) AS revision FROM public.customer_remarks WHERE customer_id = $1 ORDER BY id DESC', [id]
  );
  const action = escapeHtml(detailUrl);
  const list = remarks.length ? '<ul class="customer-remark-list">' + remarks.map(remark =>
    '<li><p class="customer-remark-text">' + escapeHtml(remark.remark) + '</p><small>' +
    (remark.added_by ? 'Added by ' + escapeHtml(remark.added_by) : 'Author unavailable') + '</small>' +
    (canWrite ? '<div class="cargo-actions customer-remark-actions">' +
      '<button type="button" data-edit-remark="' + remark.id + '" data-remark-revision="' + remark.revision + '">Edit</button>' +
      '<form class="customer-remark-delete" method="post" action="' + action + '">' +
      '<input type="hidden" name="action" value="delete"><input type="hidden" name="remarkId" value="' + remark.id +
      '"><button type="submit">Delete</button></form></div>' : '') + '</li>'
  ).join('') + '</ul>' : '<p>No usual remarks yet.</p>';
  const status = url.searchParams.get('status');
  const feedback = status === 'saved' ? 'Remark saved.' : status === 'deleted' ? 'Remark deleted.' : status === 'updated' ? 'Remark updated.' : '';
  return page(200, customer.decode || customer.code || 'Customer ' + id,
    '<a href="/customers">Back to Customers</a><section class="cargo-note customer-remark"><h2>Usual remarks</h2>' +
    (feedback ? '<p role="status">' + feedback + '</p>' : '') + list +
    (canWrite ? renderAddPanel('Add remark', '<form class="customer-remark-form" method="post" data-verify-write action="' + action +
      '"><label>Usual remark <textarea name="usualRemark" maxlength="1000" rows="3" required></textarea></label>' +
      '<button type="submit">Save remark</button></form>') : '') + '</section>' +
    (canWrite && remarks.length ? '<dialog id="customer-remark-edit" class="cargo-note cargo-create-dialog" aria-labelledby="customer-remark-edit-title">' +
      '<form class="customer-remark-form" method="post" data-verify-write action="' + action + '">' +
      '<h2 id="customer-remark-edit-title">Edit usual remark</h2>' +
      '<input type="hidden" name="action" value="edit"><input type="hidden" name="remarkId"><input type="hidden" name="revision">' +
      '<label>Usual remark <textarea name="usualRemark" maxlength="1000" rows="4" required autofocus></textarea></label>' +
      '<div class="cargo-actions cargo-create-actions"><button type="button" data-close-remark-edit>Cancel</button>' +
      '<button type="submit">Save changes</button></div></form></dialog>' +
      '<dialog id="customer-remark-confirm" class="cargo-note cargo-create-dialog" aria-labelledby="customer-remark-confirm-title">' +
      '<form method="dialog"><h2 id="customer-remark-confirm-title">Delete this remark?</h2>' +
      '<div class="cargo-actions cargo-create-actions"><button value="keep" autofocus>Keep remark</button>' +
      '<button value="delete" class="cargo-confirm-cancel">Delete remark</button></div></form></dialog>' : ''));
}

const salesOrders = createSalesOrderRoutes({ pool, send, readBody, canUseCargo, operationalLevel, canWriteOperations });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    const writing = req.method === 'POST';
    if (route === '/api/write-verification' && (req.method === 'GET' || writing)) {
      return await writeVerification.handle(req, res);
    }
    const protectsWrite = writing && (cargoWriteRoutes.has(route) ||
      ['/api/sales-orders', '/api/inventory/refresh', '/api/roles', '/customers/detail', '/cargo/delivery', '/vehicle/delivery'].includes(route));
    if (protectsWrite) {
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, 'application/json', '{"error":"Forbidden"}');
      const session = getSession(req);
      if (!session || session.role === 'guest') return send(res, 401, 'application/json', '{"error":"Sign in before changing data."}');
      if (!writeVerification.isVerified(session)) {
        return send(res, 428, 'application/json', '{"error":"Verify your identity before changing data.","verificationRequired":true}');
      }
    }
    if (route === '/register/password' && req.method === 'GET') {
      const session = getSession(req);
      return session && session.role !== 'guest' ? redirect(res, '/') : showRegistration(res, 200, '', false);
    }
    if (req.method === 'POST' && ['/register/password', '/settings/connect-line'].includes(route)) {
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, 'text/plain', 'Forbidden');
      return route === '/register/password' ? await registerWithPassword(req, res) : await beginConnectLine(req, res);
    }
    if (route === '/register' && req.method === 'GET') {
      return pendingRegistration(req)?.userId ? showRegistration(res, 200) : redirect(res, '/login');
    }
    if (route === '/register' && req.method === 'POST') {
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, 'text/plain', 'Forbidden');
      return await registerWithLine(req, res);
    }
    if (route === '/login/line' && req.method === 'GET') return beginLineSignIn(req, res);
    if (route === '/register/line/callback' && req.method === 'GET') {
      return await completeLineAuthorization(req, res, url.searchParams);
    }
    if (req.method === 'POST' && ['/login', '/guest', '/logout'].includes(route)) {
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, 'text/plain', 'Forbidden');
      if (route === '/login') return await signIn(req, res);
      if (route === '/guest') return startSession(req, res, 'guest');
      if (isLocalDevRequest(req)) {
        delete localDevSession.stockNotices;
        localDevSession.dismissedStockUpdate = activeStockJob?.id;
        publishNotifications(localDevSession);
      } else {
        const id = sessionId(req);
        sessions.delete(id);
        for (const connection of updates.clients) {
          if (connection.notifications && connection.sessionId === id) connection.close(1008);
        }
      }
      lineRegistrations.delete(registrationKey(req));
      registrationCookie(req, res, '', 0);
      res.appendHeader('Set-Cookie', cookie(req, '', 0));
      return redirect(res, isLocalDevRequest(req) ? '/' : '/login');
    }
    if (route === '/api/inventory/refresh' && ['POST', 'GET'].includes(req.method)) {
      const session = getSession(req);
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, 'text/plain', 'Forbidden');
      if (!session) return send(res, 401, 'application/json', '{"error":"Sign in to refresh inventory."}');
      if (session.role === 'guest') return send(res, 200, 'application/json', '{}');
      if (req.method === 'POST' && !canWriteOperations(await operationalLevel(session))) {
        return send(res, 403, 'application/json', '{"error":"Inventory updates require level 0, 1, or 2."}');
      }

      const job = req.method === 'POST' ? requestStockImport(session.username) : stockJobs.get(url.searchParams.get('id'));
      if (!job) return send(res, 404, 'application/json', '{"error":"Stock import status expired. Try Update again."}');
      return send(res, job.status, 'application/json', JSON.stringify(job.result));
    }
    const deliveryPageRoute = ['/cargo/delivery', '/vehicle/delivery'].includes(route);
    const editingDelivery = deliveryPageRoute && req.method === 'POST' &&
      ['group', 'addGroup', 'advance', 'returns', 'remark', 'instructionAck'].some(key => url.searchParams.has(key));
    if (req.method === 'POST' && (cargoWriteRoutes.has(route) || editingDelivery)) {
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, 'application/json', '{"error":"Forbidden"}');
      const writer = getSession(req);
      if (!writer) return send(res, 401, 'application/json', '{"error":"Sign in to change deliveries."}');
      const listDelete = editingDelivery && url.searchParams.has('group') && url.searchParams.has('deleteFromList')
        && !url.searchParams.has('addGroup') && !url.searchParams.has('advance') && !url.searchParams.has('returns') && !url.searchParams.has('remark') && !url.searchParams.has('instructionAck');
      const authorized = listDelete ? await canDeleteGroupFromList(writer) : canWriteOperations(await operationalLevel(writer));
      if (!canUseCargo(writer) || !authorized) {
        return send(res, 403, 'application/json', JSON.stringify({ error: listDelete ? 'Only an admin can delete a group from the list.' : 'Changing deliveries requires level 0, 1, or 2.' }));
      }
    }
    if (route === '/api/roles' && req.method === 'POST') return await updateRole(req, res);
    if (route === '/api/cargo' && req.method === 'POST') return await createCargoDelivery(req, res);
    if (req.method === 'POST' && (route === '/api/cargo/plan' || route === '/api/cargo/plan/release')) {
      return await changePlanLock(req, res, route.endsWith('/release'));
    }
    if (route === '/api/cargo/edit' && req.method === 'POST') return await createCargoDelivery(req, res, true);
    if (route === '/api/cargo/cancel' && req.method === 'POST') return await cancelCargoPlan(req, res);
    if (route === '/api/cargo/export' && req.method === 'POST') return await verifyCargoExport(req, res);
    if (route === '/api/cargo/workbooks' && req.method === 'POST') return await uploadCargoWorkbook(req, res, url.searchParams);
    if (route === '/api/sales-orders' && ['GET', 'POST'].includes(req.method)) {
      return await salesOrders(req, res, getSession(req), url.searchParams);
    }
    const writingCustomer = route === '/customers/detail' && req.method === 'POST';
    if (req.method !== 'GET' && !editingDelivery && !writingCustomer) {
      res.setHeader('Allow', ['/login', '/guest', '/logout', '/api/cargo', '/customers/detail'].includes(route) ? 'GET, POST' : 'GET');
      return send(res, 405, 'text/plain', 'Method not allowed');
    }
    const session = getSession(req);
    if (route === '/login') return session ? redirect(res, '/') : loginResponse(res, 200);
    if (route === '/styles.css') {
      const style = assets.get(route);
      return send(res, 200, style.type, style.body);
    }
    if (route === '/api/cargo/customer-lookup') return await getCargoCustomer(req, res, url.searchParams);
    if (route === '/api/cargo/drivers') return await getCargoDrivers(res, session);
    if (route === '/api/cargo/transfer-preset') return await getTransferPreset(res, session);
    if (['/api/cargo', '/api/cargo/rolls', '/api/vehicle'].includes(route)) {
      return await getCargo(res, session, route, url.searchParams);
    }
    if (!session) {
      if (['/api/inventory', '/api/roll-history', '/api/inventory/delivery'].includes(route)) return send(res, 401, 'application/json', '{"error":"Sign in to view inventory."}');
      return redirect(res, '/login');
    }
    if (route === '/') {
      const noticeExpires = new Date(session.createdAt || 0).getTime() + 24 * 60 * 60 * 1000;
      const home = homePage.replace('{{menu-choices}}', inventoryChoice + (canUseCargo(session) ? memberChoices + roleSettingsChoice + customersChoice + salesOrdersChoice : '') + userSettingsChoice)
        .replace('{{guest-menu}}', session.role === 'guest' ? ' guest-menu' : '')
        .replace('{{menu-preference-scope}}', menuPreferenceScope(req, session))
        .replace('{{account-created}}', noticeExpires > Date.now()
          ? '<p class="account-created" role="status" data-expires="' + noticeExpires + '"><strong>Your account is set.</strong> Contact an admin if you need to change your role.</p>'
          : '');
      return send(res, 200, 'text/html', withUsername(home, session));
    }
    if (route === '/customers' || route === '/customers/detail') return await showCustomers(req, res, session, url);
    if (route === '/roles') return await showRoles(res, session);
    if (['/cargo', '/cargo/delivery', '/vehicle', '/vehicle/delivery', '/sales-orders'].includes(route) && !canUseCargo(session)) return redirect(res, '/');
    if (deliveryPageRoute) {
      const canWrite = canWriteOperations(await operationalLevel(session));
      return await showCargoDelivery(req, res, session, url.searchParams, route.startsWith('/vehicle/') ? '/vehicle' : '/cargo', canWrite);
    }
    if (route === '/api/inventory/barcode-qr') {
      const barcode = url.searchParams.get('barcode');
      if (!barcode || Buffer.byteLength(barcode) > 512) return send(res, 400, 'text/plain', 'Invalid barcode.');
      const qr = await require('qrcode').toBuffer(barcode, { margin: 4, scale: 4 });
      return send(res, 200, 'image/png', qr);
    }
    if (route === '/api/roll-history' || route === '/api/inventory/delivery') {
      if (!canUseCargo(session)) return send(res, 403, 'application/json', '{"error":"Roll history is available to members."}');
      const id = Number(url.searchParams.get('id'));
      if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
        return send(res, 400, 'application/json', '{"error":"Invalid roll."}');
      }
      if (route === '/api/inventory/delivery') {
        const { rows: [assignment] } = await pool.query(`
          SELECT to_char(service_date, 'YYYY-MM-DD') AS day, delivery_code, stop_number
          FROM cargo_test.delivery_rolls
          WHERE mainline_id = $1 AND released_at IS NULL
          ORDER BY service_date DESC, delivery_code
          LIMIT 1
        `, [id]);
        const href = assignment ? '/cargo/delivery?' + new URLSearchParams({
          date: assignment.day, delivery: assignment.delivery_code, customer: assignment.stop_number ?? 1, focusRoll: id
        }) + '#cargo-jumped-group' : null;
        return send(res, 200, 'application/json', JSON.stringify({ href }));
      }
      const { rows } = await pool.query(`
        SELECT to_char(r.service_date, 'YYYY-MM-DD') AS day, d.status, d.origin, c.customer_name,
               r.released_at IS NOT NULL AND (d.status <> 'cancel' OR EXISTS (
                 SELECT 1 FROM cargo_test.return_receipts receipt JOIN cargo_test.return_tags tag ON tag.id = receipt.tag_id
                 WHERE receipt.mainline_id = r.mainline_id AND tag.service_date = r.service_date AND tag.delivery_code = r.delivery_code
               )) AS returned, r.transferred_at IS NOT NULL AS transferred,
               NULLIF(btrim(m.whodid::text), '') AS whodid
        FROM cargo_test.delivery_rolls AS r
        JOIN mainline AS m ON m.id = r.mainline_id
        JOIN cargo_test.deliveries AS d USING (service_date, delivery_code)
        LEFT JOIN cargo_test.delivery_customers AS c ON c.service_date = r.service_date
          AND c.delivery_code = r.delivery_code AND c.stop_number = coalesce(r.stop_number, 1)
        WHERE r.mainline_id = $1
        ORDER BY r.service_date DESC, r.delivery_code
      `, [id]);
      return send(res, 200, 'application/json', JSON.stringify(rows));
    }
    if (route === '/api/inventory') {
      return send(res, 200, 'application/json', JSON.stringify(await inventory(url.searchParams)));
    }
    const asset = assets.get(route);
    if (asset) {
      let body = asset.type === 'text/html' ? withUsername(asset.body, session) : asset.body;
      if (route === '/settings') {
        const messages = { connected: 'LINE connected.', 'already-connected': 'The account or LINE profile is already connected.',
          password: 'Enter your current MetaCargo password.', expired: 'Sign-in expired. Start again.',
          cancelled: 'LINE connection cancelled.', unavailable: 'LINE connection is temporarily unavailable.',
          signin: 'Sign in with your account to connect LINE.' };
        const notice = messages[url.searchParams.get('line')];
        let controls = '<p>Sign in with your account to connect LINE.</p>';
        if (session.role !== 'guest' && session !== localDevSession && pool) {
          const { rows: [account] } = await pool.query('SELECT lineconnection FROM users WHERE userid = $1', [session.username]);
          controls = account?.lineconnection?.trim() ? '<p>LINE is connected.</p>'
            : '<form class="login-form" method="post" action="/settings/connect-line">' +
              '<label>Current MetaCargo password <input name="password" type="password" autocomplete="current-password" maxlength="128" required></label>' +
              '<button type="submit">Connect LINE</button></form>';
        }
        body = body.replace('{{line-account-settings}}', () => '<section class="cargo-note" aria-label="LINE account">' +
          '<h2>LINE account</h2>' + (typeof notice === 'string' ? '<p role="status">' + escapeHtml(notice) + '</p>' : '') + controls + '</section>');
      }
      if (['/cargo', '/inventory', '/sales-orders'].includes(route)) {
        const level = await operationalLevel(session);
        const writable = canWriteOperations(level) || (route === '/inventory' && session.role === 'guest');
        body = body.replaceAll('{{write-visibility}}', writable ? '' : 'hidden')
          .replace('{{export-visibility}}', level === 0 || level === 1 ? '' : 'hidden');
      }
      return send(res, 200, asset.type, body);
    }

    send(res, 404, 'text/plain', 'Not found');
  } catch (error) {
    if (!error.status) console.error('Inventory request failed:', error.code || error.name);
    send(res, error.status || 503, 'application/json', JSON.stringify({
      error: error.status ? error.message : 'Inventory is temporarily unavailable.'
    }));
  }
});

const { WebSocketServer } = require('ws');
const updates = new WebSocketServer({ noServer: true, maxPayload: 1024 });
let scheduledStockUpdating = false;

function notificationSession(connection) {
  if (!connection.notifications || connection.readyState !== 1) return null;
  if (connection.localDev) return localDevSession;
  const session = sessions.get(connection.sessionId);
  return session?.expires > Date.now() ? session : null;
}

function addStockNotice(session, notice) {
  if (!notice || session.dismissedStockUpdate === notice.id) return;
  const items = session.stockNotices ??= [];
  if (items.some(item => item.id === notice.id)) return;
  items.unshift({ ...notice, unread: true });
  if (items.length > 20) items.length = 20;
}

function sendNotifications(connection, session) {
  connection.send(JSON.stringify({ type: 'notifications.list', items: session.stockNotices || [] }));
}

function publishNotifications(session) {
  for (const connection of updates.clients) {
    if (notificationSession(connection) === session) sendNotifications(connection, session);
  }
}

function notifyPlan(day, event) {
  for (const connection of updates.clients) {
    if ((connection.cargoBoardDate === day || (event.driver && connection.vehicleDriver === event.driver)) && connection.readyState === 1 &&
        (connection.localDev || sessions.get(connection.sessionId)?.expires > Date.now())) {
      connection.send(JSON.stringify({ ...event, day }));
    }
  }
}

function reportScheduledStockUpdate(updating) {
  scheduledStockUpdating = updating;
  const message = JSON.stringify({ type: 'inventory.stock-update', updating });
  for (const connection of updates.clients) {
    if (!connection.notifications && !connection.cargoGroup && !connection.cargoBoardDate && connection.readyState === 1 &&
        (connection.localDev || sessions.get(connection.sessionId)?.expires > Date.now())) {
      connection.send(message);
    }
  }
}

server.on('upgrade', async (request, socket, head) => {
  const url = new URL(request.url, 'http://localhost');
  const vehicleGroup = url.pathname === '/ws/vehicle/group';
  const cargoGroup = url.pathname === '/ws/cargo/group' || vehicleGroup;
  const cargoBoard = url.pathname === '/ws/cargo/board';
  const notifications = url.pathname === '/ws/notifications';
  if (url.pathname !== '/ws/inventory' && !cargoGroup && !cargoBoard && !notifications) {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return;
  }

  const session = getSession(request);
  const origin = request.headers.origin;
  if (notifications && (request.headers['sec-fetch-site'] === 'cross-site' ||
      (origin && (!URL.canParse(origin) || new URL(origin).host !== request.headers.host)))) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if (!session || ((cargoGroup || cargoBoard) && (!canUseCargo(session) || request.headers['sec-fetch-site'] === 'cross-site'))) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if (vehicleGroup) {
    try {
      if (!await ownsVehicleDelivery(session, url.searchParams)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
    } catch (error) {
      console.error('Vehicle subscription failed:', error.code || error.name);
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
  }
  if (cargoBoard && !isCalendarDate(url.searchParams.get('date') || '')) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  updates.handleUpgrade(request, socket, head, connection => {
    connection.sessionId = sessionId(request);
    connection.localDev = session === localDevSession;
    connection.notifications = notifications;
    if (cargoGroup) connection.cargoGroup = '/cargo/delivery?' + url.searchParams;
    if (cargoBoard) {
      connection.cargoBoardDate = url.searchParams.get('date');
      if (url.searchParams.get('vehicle') === '1') connection.vehicleDriver = session.username;
    }
    updates.emit('connection', connection, request);
  });
});

updates.on('connection', connection => {
  connection.on('error', () => connection.terminate());
  connection.isAlive = true;
  connection.on('pong', () => { connection.isAlive = true; });
  if (connection.notifications) {
    const session = notificationSession(connection);
    if (!session) return connection.close(1008);
    addStockNotice(session, activeStockJob?.notice);
    sendNotifications(connection, session);
    connection.on('message', payload => {
      if (notificationSession(connection) !== session || payload.toString() !== 'notifications.read') return;
      const unread = session.stockNotices?.filter(item => item.unread) || [];
      if (!unread.length) return;
      unread.forEach(item => { item.unread = false; });
      publishNotifications(session);
    });
    return;
  }
  const ready = connection.cargoGroup
    ? { type: 'cargo.group.ready' }
    : connection.cargoBoardDate ? { type: 'cargo.plan.ready' } : { type: 'inventory.ready', updating: scheduledStockUpdating };
  connection.send(JSON.stringify(ready));
});

const heartbeat = setInterval(() => {
  const now = Date.now();
  writeVerification.prune(now);
  for (const [id, session] of sessions) if (session.expires <= now) sessions.delete(id);
  for (const [key, entry] of lineRegistrations) if (entry.expires <= now) lineRegistrations.delete(key);
  for (const [ip, attempts] of loginAttempts) if (attempts.expires <= now) loginAttempts.delete(ip);
  for (const connection of updates.clients) {
    if (!connection.isAlive || (!connection.localDev && !sessions.has(connection.sessionId))) {
      connection.terminate();
      continue;
    }
    connection.isAlive = false;
    connection.ping();
  }
}, 30000);
heartbeat.unref();
server.on('close', () => {
  clearInterval(heartbeat);
  updates.close();
});


server.listen(Number(process.env.PORT || 3000), localDev ? '127.0.0.1' : '0.0.0.0', () => {
  console.log('Inventory listening on port ' + server.address().port);
  if (localDev) console.log('Local testing: sign-in bypass at http://127.0.0.1:' + server.address().port);
  if (process.env.ONEUSE_START_DATE) startStockSchedule(reportScheduledStockUpdate);
});
