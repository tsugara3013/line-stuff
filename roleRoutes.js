const { randomBytes, timingSafeEqual } = require('node:crypto');

const editableColumns = new Map([
  ['username', 'userid'], ['role', 'role'], ['inventory', 'inventory'], ['level', 'level']
]);

module.exports = function createRoleRoutes({
  pool, page, localDevSession, getSession, readForm, send, escapeHtml, withUsername, renameSessions
}) {
  const tokens = new WeakMap();

  async function accountLevel(session, db = pool) {
    if (!session || session.role === 'guest') return null;
    if (session === localDevSession) return 0;
    if (!db) return null;
    const { rows } = await db.query('SELECT level FROM users WHERE userid = $1 LIMIT 2', [session.username]);
    return rows.length === 1 ? rows[0].level : null;
  }

  async function editorLevel(session, db = pool) {
    const level = await accountLevel(session, db);
    return level === 0 || level === 1 ? level : null;
  }

  async function showRoles(res, session) {
    let status = 200;
    let message = '';
    let records = '';
    let csrf = '';
    try {
      const level = await editorLevel(session);
      if (level === null) {
        const html = withUsername(page, session).replace(/{{(records|status|csrf|editorVisibility)}}/g,
          (_, key) => key === 'status' ? 'underdevelopment' : key === 'editorVisibility' ? 'hidden' : '');
        return send(res, 200, 'text/html', html);
      }
      if (!tokens.has(session)) tokens.set(session, randomBytes(32).toString('hex'));
      csrf = tokens.get(session);
      const { rows } = await pool.query('SELECT userid, role, inventory, level FROM users ORDER BY userid');
      records = rows.map(account => {
        const editable = level === 0 || account.level !== 0;
        const cells = [account.userid, account.role, account.inventory, account.level]
          .map((value, index) => {
            const text = escapeHtml(String(value ?? ''));
            const field = ['username', 'role', 'inventory', 'level'][index];
            const content = editable
              ? '<button type="button" class="role-cell" data-field="' + field + '" data-value="' + text + '">' + (text || '—') + '</button>'
              : text;
            return '<td>' + content + '</td>';
          }).join('');
        return '<tr data-username="' + escapeHtml(account.userid) + '">' + cells + '</tr>';
      }).join('');
      if (!rows.length) message = 'No users found.';
    } catch (error) {
      console.error('Role settings lookup failed:', error.code || error.name);
      status = 503;
      message = 'User roles are temporarily unavailable.';
    }
    const values = { records, status: message, csrf, editorVisibility: csrf ? '' : 'hidden' };
    const html = withUsername(page, session).replace(/{{(records|status|csrf|editorVisibility)}}/g, (_, key) => values[key]);
    return send(res, status, 'text/html', html);
  }

  async function updateRole(req, res) {
    const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
    const session = getSession(req);
    if (!session) return json(401, { error: 'Sign in to edit user settings.' });
    const token = req.headers['x-role-csrf'];
    const expected = tokens.get(session);
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || !expected ||
        req.headers['sec-fetch-site'] === 'cross-site' ||
        !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(expected, 'hex'))) {
      return json(403, { error: 'Reload Role Setting and try again.' });
    }

    const fields = await readForm(req);
    const username = fields?.get('username') || '';
    const field = fields?.get('field');
    const column = editableColumns.get(field);
    const value = fields?.get('value')?.trim() || '';
    if (!username || username.length > 120 || !column || !value || value.length > 120 ||
        /[\u0000-\u001f\u007f]/.test(value) ||
        (field === 'username' && !/^[\p{L}\p{N}_.-]{3,50}$/u.test(value)) ||
        (field === 'level' && !/^[0-3]$/.test(value))) {
      return json(400, { error: 'Enter a valid value for this field.' });
    }

    let client;
    let committed = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');
      const level = await editorLevel(session, client);
      if (level === null) return json(403, { error: 'Role Setting requires level 0 or 1.' });
      const { rows: accounts } = await client.query('SELECT level FROM users WHERE userid = $1 LIMIT 2', [username]);
      if (accounts.length !== 1) return json(404, { error: 'The account could not be found uniquely.' });
      const targetLevel = accounts[0].level;
      if (level !== 0 && (targetLevel === 0 || (field === 'level' && value === '0'))) {
        return json(403, { error: 'Only level 0 can change or grant level 0 access.' });
      }
      if (field === 'level' && targetLevel === 0 && value !== '0') {
        const { rows: [result] } = await client.query('SELECT count(*)::int AS total FROM users WHERE level = 0');
        if (result.total <= 1) return json(409, { error: 'Keep at least one level 0 account.' });
      }
      if (field === 'username' && value !== username) {
        const collision = await client.query('SELECT 1 FROM users WHERE userid = $1 LIMIT 1', [value]);
        if (collision.rowCount) return json(409, { error: 'That username is already in use.' });
      }
      await client.query('UPDATE users SET ' + column + ' = $1 WHERE userid = $2',
        [field === 'level' ? Number(value) : value, username]);
      if (field === 'username' && value !== username) {
        await client.query('UPDATE cargo_test.deliveries SET driver = $1 WHERE driver = $2', [value, username]);
        await client.query('UPDATE mainline SET whodid = $1 WHERE whodid = $2', [value, username]);
      }
      await client.query('COMMIT');
      committed = true;
      if (field === 'username' && value !== username) renameSessions(username, value);
      console.info('Role setting updated', { actor: session.username, account: username, field });
      return json(200, { saved: true });
    } catch (error) {
      if (error.code === '23505') return json(409, { error: 'That username is already in use.' });
      console.error('Role settings update failed:', error.code || error.name);
      return json(503, { error: 'The change could not be saved.' });
    } finally {
      if (client) {
        try {
          if (!committed) await client.query('ROLLBACK');
          client.release();
        } catch (error) {
          client.release(error);
        }
      }
    }
  }

  return { accountLevel, editorLevel, showRoles, updateRole };
};
