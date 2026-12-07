const renderAddPanel = require('./addPanel');

const kinds = {
  group: 'Whole group rejected',
  partial: 'Some items rejected',
  prior: 'Pickup from earlier delivery',
  packaging: 'Empty packaging'
};

module.exports = function createReturnRoutes({ pool, readForm, send, redirect, escapeHtml, writeGroup, notifyPlan }) {
  async function findTags(day, code) {
    const { rows } = await pool.query(`
      SELECT t.*, COALESCE(sum(r.quantity), 0)::int AS received,
             array_agg(r.external_identifier ORDER BY r.id) FILTER (WHERE r.external_identifier IS NOT NULL) AS external_identifiers
      FROM cargo_test.return_tags t LEFT JOIN cargo_test.return_receipts r ON r.tag_id = t.id
      WHERE t.service_date = $1::date AND t.delivery_code = $2
      GROUP BY t.id ORDER BY t.id
    `, [day, code]);
    return rows;
  }

  async function report(db, day, code, stop, user, form) {
    const entries = form.has('kind')
      ? [{ kind: form.get('kind'), group: form.get('group'), quantity: form.get('quantity'), note: form.get('note') }]
      : [...new Set(form.getAll('group'))].map(group => ({ kind: 'group', group }));
    for (const kind of ['partial', 'prior']) {
      const notes = form.getAll(kind + 'Note');
      form.getAll(kind + 'Quantity').forEach((quantity, index) => entries.push({ kind, quantity, note: notes[index] }));
    }
    const packagingNote = form.get('packagingNote')?.trim();
    if (packagingNote) entries.push({ kind: 'packaging', quantity: '1', note: packagingNote });
    if (!entries.length) return 'Choose at least one return to report.';

    const tags = await db.query('SELECT kind, group_id, expected FROM cargo_test.return_tags WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3', [day, code, stop]);
    const { rows: groups } = await db.query(`
      SELECT NULLIF(btrim(item_group_id), '') AS group_id, count(*)::int AS loaded
      FROM cargo_test.delivery_rolls WHERE service_date = $1::date AND delivery_code = $2
        AND COALESCE(stop_number, 1) = $3 AND released_at IS NULL GROUP BY 1
    `, [day, code, stop]);
    const loaded = new Map(groups.map(row => [row.group_id, row.loaded]));
    const pending = [];
    for (const entry of entries) {
      const { kind } = entry;
      const note = entry.note?.trim() || '';
      const group = kind === 'group' ? entry.group || null : null;
      const expected = kind === 'group' ? loaded.get(group) : Number(entry.quantity);
      if (!Object.hasOwn(kinds, kind) || note.length > 500 ||
          !Number.isInteger(expected) || expected < 1 || (kind !== 'group' && expected > 999)) {
        return 'Choose loaded groups and enter a valid quantity for individual items.';
      }
      if (kind === 'group' && tags.rows.some(tag => tag.kind === kind && tag.group_id === group)) {
        return 'This group already has a return tag.';
      }
      if (kind === 'packaging' && tags.rows.some(tag => tag.kind === kind)) continue;
      pending.push({ kind, group_id: group, expected, note });
    }
    const rejected = [...tags.rows, ...pending].reduce((count, tag) =>
      count + (['group', 'partial'].includes(tag.kind) ? tag.expected : 0), 0);
    if (rejected > groups.reduce((count, group) => count + group.loaded, 0)) {
      return 'The rejected quantity exceeds the rolls loaded for this stop. Check for overlapping returns.';
    }
    for (const tag of pending) {
      await db.query(`
        INSERT INTO cargo_test.return_tags (service_date, delivery_code, stop_number, kind, group_id, expected, note, reported_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [day, code, stop, tag.kind, tag.group_id, tag.expected, tag.note, user]);
    }
  }

  async function receive(db, day, code, user, form) {
    const tagId = form.get('tag') || '';
    if (!/^[0-9]{1,18}$/.test(tagId)) return 'Choose a return tag.';
    const { rows: [tag] } = await db.query(
      'SELECT * FROM cargo_test.return_tags WHERE id = $3 AND service_date = $1::date AND delivery_code = $2', [day, code, tagId]
    );
    if (!tag) return 'Return tag not found.';
    const { rows: users } = await db.query('SELECT inventory::text AS inventory FROM users WHERE userid = $1 LIMIT 2', [user]);
    const inventory = users.length === 1 && users[0].inventory?.trim();
    if (!inventory) return 'Your account needs an inventory location before you can receive returns.';
    const { rows: [progress] } = await db.query(
      'SELECT COALESCE(sum(quantity), 0)::int AS received FROM cargo_test.return_receipts WHERE tag_id = $1', [tagId]
    );
    if (progress.received >= tag.expected) return 'This return is already fully received.';
    let roll = null;
    let quantity = 1;
    if (tag.kind === 'packaging') {
      quantity = tag.expected === 1 ? 1 : Number(form.get('quantity'));
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > tag.expected - progress.received) {
        return 'Enter a quantity within the outstanding packaging count.';
      }
    } else {
      const identifier = form.get('identifier')?.trim();
      if (!identifier || identifier.length > 120) return 'Scan a barcode or enter a roll ID.';
      const { rows } = await db.query(`
        SELECT id, destination IS DISTINCT FROM inventory AS away FROM mainline WHERE btrim(barcode) = $1 OR btrim(rollid::text) = $1
        ORDER BY id LIMIT 2 FOR UPDATE
      `, [identifier]);
      if (rows.length > 1) return identifier + ' was not unique.';
      if (!rows.length && tag.kind !== 'prior') return 'Roll not found in Inventory.';
      const { rowCount: alreadyRecorded } = await db.query(`
        SELECT 1 FROM cargo_test.return_receipts r JOIN cargo_test.return_tags t ON t.id = r.tag_id
        WHERE t.service_date = $1::date AND t.delivery_code = $2 AND r.external_identifier = $3
      `, [day, code, identifier]);
      if (alreadyRecorded) return 'This barcode has already been recorded for this trip.';
      if (!rows.length) {
        await db.query(`
          INSERT INTO cargo_test.return_receipts (tag_id, external_identifier, quantity, inventory, received_by)
          VALUES ($1, $2, 1, $3, $4)
        `, [tagId, identifier, inventory, user]);
        return;
      }
      roll = rows[0].id;
      const duplicate = await db.query(`
        SELECT 1 FROM cargo_test.return_receipts r JOIN cargo_test.return_tags t ON t.id = r.tag_id
        WHERE t.service_date = $1::date AND t.delivery_code = $2 AND r.mainline_id = $3
      `, [day, code, roll]);
      if (duplicate.rowCount) return 'This roll has already been received for this trip.';
      const { rows: assignments } = await db.query(`
        SELECT r.service_date = $1::date AND r.delivery_code = $2 AS current_trip,
               r.service_date <= $1::date AND d.status = 'finish' AS earlier_trip,
               COALESCE(r.stop_number, 1) AS stop_number, NULLIF(btrim(r.item_group_id), '') AS group_id
        FROM cargo_test.delivery_rolls r JOIN cargo_test.deliveries d USING (service_date, delivery_code)
        WHERE r.mainline_id = $3 AND r.released_at IS NULL
      `, [day, code, roll]);
      const assignment = assignments[0];
      const matches = tag.kind === 'prior'
        ? (assignments.length === 0 && rows[0].away) || (assignments.length === 1 && !assignment.current_trip && assignment.earlier_trip)
        : assignments.length === 1 && assignment.current_trip && assignment.stop_number === tag.stop_number &&
          (tag.kind !== 'group' || assignment.group_id === tag.group_id);
      if (!matches) return 'This roll does not match the return tag or has already been released.';
      if (tag.kind === 'partial') {
        const wholeGroup = await db.query(`
          SELECT 1 FROM cargo_test.return_tags WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3
            AND kind = 'group' AND group_id IS NOT DISTINCT FROM $4
        `, [day, code, tag.stop_number, assignment.group_id]);
        if (wholeGroup.rowCount) return 'Receive this roll under its whole-group return tag.';
      }
      await db.query('UPDATE mainline SET inventory = $2, destination = NULL, whodid = $3, stock_on_hand = TRUE WHERE id = $1', [roll, inventory, user]);
      await db.query('UPDATE cargo_test.delivery_rolls SET released_at = now() WHERE mainline_id = $1 AND released_at IS NULL', [roll]);
    }
    await db.query(`
      INSERT INTO cargo_test.return_receipts (tag_id, mainline_id, quantity, inventory, received_by) VALUES ($1, $2, $3, $4, $5)
    `, [tagId, roll, quantity, inventory, user]);
  }

  async function change(req, res, context) {
    const { day, code, driver, session, board, stop, activeStop } = context;
    const form = await readForm(req);
    const reporting = form?.get('returnAction') === 'report';
    const receiving = form?.get('returnAction') === 'receive';
    if ((!reporting && !receiving) || (reporting && driver === null) || (receiving && driver !== null)) {
      return send(res, 403, 'text/plain', 'This return action is unavailable here.');
    }
    const result = await writeGroup(day, code, driver, async (db, _locks, delivery) => {
      if (reporting) {
        if (delivery.status !== 'arrived' || (delivery.current_stop || activeStop) !== stop) return 'Open the current arrival stop to report a return.';
        return report(db, day, code, stop, session.username, form);
      }
      if (!['return', 'finish'].includes(delivery.status) && !(delivery.status === 'cancel' && delivery.cancelled_cargo_receivable)) return 'This trip must be on Return or Finish before receiving.';
      return receive(db, day, code, session.username, form);
    });
    const query = new URLSearchParams({ date: day, delivery: code, customer: stop });
    const error = result.error || result.result;
    const receiveTag = form?.get('tag') || '';
    if (receiving && /^[0-9]{1,18}$/.test(receiveTag)) {
      query.set('receiveTag', receiveTag);
      if (form.get('scanMode') === 'manual') query.set('scanMode', 'manual');
    }
    if (error) query.set('returnError', error);
    else notifyPlan(day, { type: 'cargo.plan.updated', code });
    return redirect(res, board + '/delivery?' + query + '#cargo-returns');
  }

  function render({ tags, stop, groups, day, code, board, canReport, canReceive, error }) {
    if (!canReport && !tags.length && !error) return '';
    const action = board + '/delivery?' + new URLSearchParams({ date: day, delivery: code, customer: stop, returns: '1' });
    const submit = (kind, body) => '<form method="post" data-verify-write action="' + escapeHtml(action) + '"><input type="hidden" name="returnAction" value="' + kind + '">' + body + '</form>';
    const qty = '<label>Quantity <input type="number" name="quantity" min="1" max="999" value="1" required></label>';
    const reportedGroups = new Set(tags.filter(tag => tag.kind === 'group').map(tag => tag.group_id));
    const eligibleGroups = Array.from(groups).filter(group => !reportedGroups.has(group))
      .sort((a, b) => (a ?? '').localeCompare(b ?? '', undefined, { numeric: true }));
    const choose = (kind, fields) => '<details class="cargo-return-choice" name="return-type"><summary>' +
      kinds[kind] + '</summary>' + fields + '</details>';
    const tagForms = canReport ? renderAddPanel('Report a return', submit('report', '<div class="cargo-return-forms">' +
      (eligibleGroups.length ? choose('group', '<label><input type="checkbox" data-return-all> All loaded groups</label>' +
        eligibleGroups.map(group => '<label><input type="checkbox" name="group" value="' + escapeHtml(group ?? '') + '"> ' +
          escapeHtml(group ?? 'Ungrouped rolls') + '</label>').join('')) : '') +
      ['partial', 'prior'].map(kind => choose(kind, '<div data-return-entries></div>' +
        '<template><div class="cargo-return-entry"><label>Quantity <input type="number" name="' + kind +
        'Quantity" min="1" max="999" value="1" required></label><label>Note <input name="' + kind +
        'Note" maxlength="500"></label><button type="button" data-remove-return>Remove</button></div></template>' +
        '<button type="button" data-add-return>Add entry</button>')).join('') +
      (tags.some(tag => tag.kind === 'packaging') ? '' : choose('packaging', '<label>Note <textarea name="packagingNote" maxlength="500" rows="3"></textarea></label>')) +
      '<button type="submit">Save returns</button></div>')) : '';
    const list = tags.map(tag => '<li><strong>' + kinds[tag.kind] +
      (tag.group_id ? ' &middot; ' + escapeHtml(tag.group_id) : '') + '</strong> &middot; Stop ' + tag.stop_number +
      (tag.kind === 'packaging' && tag.expected === 1
        ? '<p>' + (tag.received ? 'Received' : 'Pending receipt') + '</p>'
        : '<p>' + tag.received + ' of ' + tag.expected + ' received &middot; ' +
          (tag.received === tag.expected ? 'Complete' : 'Pending receipt') + '</p>') +
      (tag.note ? '<p>' + escapeHtml(tag.note) + '</p>' : '') +
      (tag.external_identifiers?.length
        ? '<p>Recorded outside Inventory</p><ul>' + tag.external_identifiers.map(identifier =>
          '<li>' + escapeHtml(identifier) + '</li>').join('') + '</ul>' : '') +
      (canReceive && tag.received < tag.expected ? submit('receive', '<input type="hidden" name="tag" value="' + tag.id + '">' +
        (tag.kind === 'packaging' ? (tag.expected === 1 ? '' : qty) : '<div class="cargo-return-scan"><label>Barcode or roll ID <input name="identifier" maxlength="120" autocomplete="off" required></label>' +
          '<button type="button" class="cargo-return-scan-mode" aria-pressed="true">Auto</button><input type="hidden" name="scanMode"></div>') +
        '<button>Receive</button>') : '') + '</li>').join('');
    return '<section class="cargo-note cargo-returns" id="cargo-returns"><h2>Returns</h2>' +
      (error ? '<p role="alert">' + escapeHtml(error) + '</p>' : '') + tagForms + (list ? '<ul>' + list + '</ul>' : '') + '</section>';
  }

  return { findTags, change, render };
};
