const { createHash, randomBytes } = require('node:crypto');
const createReturnRoutes = require('./cargoReturns');
const renderAddPanel = require('./addPanel');

const warehouses = ['กรุงเทพมหานคร', 'ชลบุรี'];
function warehouseIndex(value) {
  const name = value?.trim();
  return name === '0' || name === '1' ? Number(name) : warehouses.indexOf(name);
}

function warehouseTransfer(origin, destination) {
  const from = warehouseIndex(origin);
  const to = warehouseIndex(destination);
  if (from < 0 || to < 0 || from === to) return null;
  return { from, sourceValues: [String(from), warehouses[from]], destination: warehouses[to] };
}

module.exports = function createCargoRoutes({
  pool, deliveryPage, getSession, canUseCargo, readForm, readBody, isCalendarDate,
  send, redirect, escapeHtml, withUsername, notifyGroup, notifyPlan, editorLevel
}) {
  const returns = createReturnRoutes({ pool, readForm, send, redirect, escapeHtml, writeGroup, notifyPlan });

  const pendingReturns = 'FROM cargo_test.return_tags t WHERE (t.service_date, t.delivery_code) = (d.service_date, d.delivery_code) ' +
    'AND t.expected > COALESCE((SELECT sum(r.quantity) FROM cargo_test.return_receipts r WHERE r.tag_id = t.id), 0)';
  const activeDriverTrip = "SELECT 1 FROM cargo_test.deliveries WHERE driver = $1 AND status IN ('departs', 'arrived', 'return', 'repair')";
  const activeTripMessage = 'Finish your active trip before starting another.';
  async function driverHasActiveTrip(driver, db = pool) {
    return (await db.query(activeDriverTrip + ' LIMIT 1', [driver])).rowCount > 0;
  }

  const tripDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', dateStyle: 'medium' });
  const tripClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', timeStyle: 'medium', hourCycle: 'h23' });
  function formatTripTime(value) {
    if (!value) return 'Unrecorded';
    const timestamp = new Date(value);
    return tripDate.format(timestamp) + '\n' + tripClock.format(timestamp);
  }
  const formatTripDuration = seconds => {
    if (!Number.isFinite(seconds)) return 'Unrecorded';
    const duration = Math.max(0, Math.floor(seconds));
    return [Math.floor(duration / 3600), Math.floor(duration / 60) % 60, duration % 60]
      .map(value => String(value).padStart(2, '0')).join(':');
  };

  const cancelledCargoReceivable = "(d.departed_at IS NOT NULL OR d.breakdown_at IS NOT NULL OR " +
    "d.trip_events @> jsonb_build_array(jsonb_build_object('type', 'cancelRemaining'))) AS cancelled_cargo_receivable";
  const actualDeparture = "to_char(d.departed_at AT TIME ZONE 'Asia/Bangkok', 'HH24:MI') AS actual_departure";
  async function cargoDeliveries(day, driver = null) {
    return pool.query(
      "SELECT d.delivery_code, d.status, d.origin, d.driver, d.round_number, d.customer_count, d.trip_type, left(d.planned_departure::text, 5) AS planned_departure, " + actualDeparture + ", d.departed_at, d.stage_started_at, d.current_stop, d.completed_stops, d.detour_warehouse, d.detour_arrived_at, d.cancelled_by, d.breakdown_at, " + cancelledCargoReceivable + ", d.repair_log -> -1 ->> 'note' AS repair_note, stop.customer_name AS destination, CASE WHEN d.edit_expires_at > now() THEN d.edit_by END AS edit_by, d.edit_expires_at, " +
      '(SELECT count(*)::int ' + pendingReturns + ') AS pending_returns, ' +
      "CASE WHEN $2::text IS NOT NULL AND d.status = 'plan' THEN EXISTS (" + activeDriverTrip.replace('$1', '$2') + ") ELSE false END AS start_blocked " +
      'FROM cargo_test.deliveries AS d LEFT JOIN cargo_test.delivery_customers AS stop ON ' +
      "d.trip_type IN ('one-way', 'pickup') AND (stop.service_date, stop.delivery_code, stop.stop_number) = (d.service_date, d.delivery_code, 1) " +
      'WHERE d.service_date = $1::date AND ($2::text IS NULL OR d.driver = $2) ORDER BY d.delivery_code',
      [day, driver]
    );
  }

  const driverRole = "lower(btrim(u.role::text)) = 'driver'";

  async function canAssignAnyDriver(session) {
    if (await editorLevel(session) !== null) return true;
    const result = await pool.query(
      'SELECT can_assign_any_driver FROM users WHERE userid = $1 LIMIT 2', [session.username]
    );
    return result.rows.length === 1 && result.rows[0].can_assign_any_driver === true;
  }

  async function matchDirectoryCustomers(values, oneWay) {
    const input = values.map(value => oneWay && warehouseIndex(value) >= 0 ? '' : value.toLowerCase());
    if (!input.some(Boolean)) return values.map(() => null);
    const { rows } = await pool.query(`
      SELECT c.id, c.code, c.decode, lower(btrim(c.code)) AS code_key, lower(btrim(c.decode)) AS name_key,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('note', r.remark, 'by', r.added_by) ORDER BY r.id)
          FROM public.customer_remarks r WHERE r.customer_id = c.id), '[]'::jsonb) AS remarks
      FROM public.customercode c
      WHERE lower(btrim(c.code)) = ANY($1::text[]) OR lower(btrim(c.decode)) = ANY($1::text[])
    `, [input.filter(Boolean)]);
    return input.map(key => {
      if (!key) return null;
      const codeMatches = rows.filter(customer => customer.code_key === key);
      const matches = codeMatches.length ? codeMatches : rows.filter(customer => customer.name_key === key);
      if (matches.length > 1) return { ambiguous: true };
      if (!matches.length) return null;
      const { id, code, decode, remarks } = matches[0];
      return { id, code, name: decode?.trim() || code, remarks };
    });
  }

  async function getCargoCustomer(req, res, params) {
    const session = getSession(req);
    if (!session || !canUseCargo(session)) return send(res, 403, 'application/json', '{"error":"Sign in to look up customers."}');
    const value = (params.get('value') || '').trim().slice(0, 80);
    const [customer] = await matchDirectoryCustomers([value], params.get('tripType') === 'one-way');
    return send(res, 200, 'application/json', JSON.stringify({ customer }));
  }

  async function createCargoDelivery(req, res, editing = false) {
    const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
    if (req.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Forbidden' });
    const session = getSession(req);
    if (!session) return json(401, { error: 'Sign in to create a delivery.' });
    if (!canUseCargo(session)) return json(403, { error: 'Cargo is available to members.' });
    const fields = await readForm(req, 24000);
    if (!fields) return json(413, { error: 'The delivery form is too large.' });
    const day = fields.get('date') || '';
    const [driver, origin, vehicle] = ['driver', 'origin', 'vehicle'].map(key => fields.get(key)?.trim());
    const code = fields.get('delivery') || '';
    if (editing && (!code.trim() || code.length > 120)) return json(400, { error: 'Choose a valid plan.' });
    const tripType = fields.get('tripType') || 'customer';
    if (!['customer', 'one-way', 'pickup'].includes(tripType)) return json(400, { error: 'Choose a delivery type.' });
    const pickup = tripType === 'pickup';
    const oneWay = tripType === 'one-way';
    const round = oneWay || pickup ? 1 : Number(fields.get('round'));
    const destination = fields.get('destination')?.trim();
    const plannedDeparture = fields.get('plannedDeparture');
    if (plannedDeparture && !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(plannedDeparture)) {
      return json(400, { error: 'Enter a valid planned departure time.' });
    }
    const instructions = (fields.get('instructions') || '').trim();
    const names = fields.getAll('customer');
    const notes = fields.getAll('stopInstruction');
    const customerFields = oneWay || pickup ? [[destination, pickup ? '' : fields.get('destinationInstruction') || '']]
      : names.map((name, index) => [name.trim(), notes[index] || '']).filter(([name]) => name);
    const enteredCustomers = customerFields.map(([name]) => name);
    const stopInstructions = customerFields.map(([, note]) => note.trim());
    if (instructions.length > 1000 || stopInstructions.some(note => note.length > 500)) {
      return json(400, { error: 'Trip instructions are limited to 1000 characters and customer instructions to 500.' });
    }
    if (!isCalendarDate(day) || (pickup ? [origin] : [driver, origin, vehicle]).some(value => !value || value.length > 80) ||
        !Number.isInteger(round) || round < 1 || round > 9999 || enteredCustomers.length < 1 ||
        enteredCustomers.length > 20 || enteredCustomers.some(name => !name || name.length > 80)) {
      return json(400, { error: pickup ? 'Enter the warehouse and customer.' : oneWay ? 'Enter a driver, origin, destination, and vehicle type.' : 'Enter a driver, origin, round, vehicle type, and 1 to 20 customer names.' });
    }
    try {
      const directory = await matchDirectoryCustomers(enteredCustomers, oneWay);
      if (directory.some(customer => customer?.ambiguous)) {
        return json(400, { error: 'More than one customer matches that name. Enter the customer code.' });
      }
      const customers = enteredCustomers.map((name, index) => directory[index]?.name || name);
      if (new Set(customers.map(name => name.toLowerCase())).size !== customers.length) {
        return json(400, { error: 'Enter each customer only once.' });
      }
      const directoryStops = JSON.stringify(directory);
      const deliveryCode = editing ? code : randomBytes(16).toString('hex');
      const unrestricted = await canAssignAnyDriver(session);
      const values = [day, deliveryCode, origin, pickup ? null : driver, round, customers, pickup ? null : vehicle, tripType, unrestricted];
      if (editing) {
        const result = await saveCargoPlan([...values, fields.get('token'), session.username, instructions, stopInstructions, plannedDeparture, directoryStops]);
        if (!result.rowCount) {
          const problem = await planConflict(day, code, 'The driver is unavailable or a linked stop would be altered.');
          return json(409, problem);
        }
        notifyPlan(day, { type: 'cargo.plan.updated', code });
        return json(200, { deliveryCode });
      }
      const result = await pool.query(
        `WITH delivery AS (
           INSERT INTO cargo_test.deliveries
             (service_date, delivery_code, status, origin, driver, round_number, customer_count, vehicle_type, trip_type, instructions, stop_instructions, planned_departure)
           SELECT $1::date, $2, 'plan', $3, $4, $5, CASE WHEN $8 = 'one-way' THEN 0 ELSE cardinality($6::text[]) END, $7, $8, $10, $11::text[], NULLIF($12, '')::time
           WHERE $8 = 'pickup' OR EXISTS (SELECT 1 FROM users u WHERE u.userid = $4 AND ($9::boolean OR ${driverRole}))
           RETURNING service_date, delivery_code
         )
         INSERT INTO cargo_test.delivery_customers (service_date, delivery_code, stop_number, customer_name, directory_customer_id, usual_remarks)
         SELECT service_date, delivery_code, n::integer, name, ($13::jsonb -> ((n - 1)::int) ->> 'id')::integer,
           COALESCE($13::jsonb -> ((n - 1)::int) -> 'remarks', '[]'::jsonb)
         FROM delivery CROSS JOIN unnest($6::text[]) WITH ORDINALITY AS customer(name, n)`,
        [...values, instructions, stopInstructions, plannedDeparture, directoryStops]
      );
      if (!result.rowCount) return json(400, { error: 'Choose an eligible driver from the list.' });
      notifyPlan(day, { type: 'cargo.plan.created', code: deliveryCode });
      return json(201, { deliveryCode });
    } catch (error) {
      console.error('Cargo create failed:', error.code || error.name);
      return json(503, { error: 'The delivery could not be saved. Try again.' });
    }
  }

  async function planConflict(day, code, fallback) {
    const { rows: [plan] } = await pool.query(
      'SELECT status, cancelled_by, CASE WHEN edit_expires_at > now() THEN edit_by END AS editor ' +
      'FROM cargo_test.deliveries WHERE service_date = $1::date AND delivery_code = $2', [day, code]
    );
    if (plan?.status === 'cancel') {
      return { error: (plan.cancelled_by || 'Another user') + ' already cancelled this plan.', cancelled: true, by: plan.cancelled_by };
    }
    if (!plan || plan.status !== 'plan') return { error: 'This delivery is no longer in Plan.', unavailable: true };
    return { error: plan.editor ? fallback || plan.editor + ' is editing this plan.' : fallback || 'The edit lock expired. Open the plan again.' };
  }

  async function changePlanLock(req, res, release = false) {
    const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
    const session = getSession(req);
    const form = await readForm(req);
    const day = form?.get('date') || '';
    const code = form?.get('delivery') || '';
    const oldToken = form?.get('token') || '';
    if (!isCalendarDate(day) || !code.trim() || code.length > 120 || (oldToken && !/^[a-f0-9]{32}$/.test(oldToken))) {
      return json(400, { error: 'Choose a valid plan.' });
    }
    if (release) {
      const result = await pool.query(
        'UPDATE cargo_test.deliveries SET edit_token = NULL, edit_by = NULL, edit_expires_at = NULL ' +
        'WHERE service_date = $1::date AND delivery_code = $2 AND edit_token = $3 AND edit_by = $4',
        [day, code, oldToken, session.username]
      );
      if (result.rowCount) notifyPlan(day, { type: 'cargo.plan.unlocked', code });
      return json(200, {});
    }
    const token = oldToken || randomBytes(16).toString('hex');
    const { rows: [plan] } = await pool.query(`
      WITH locked AS (
        UPDATE cargo_test.deliveries SET edit_token = $3, edit_by = $4, edit_expires_at = now() + interval '90 seconds'
        WHERE service_date = $1::date AND delivery_code = $2 AND status = 'plan'
          AND (($5::boolean AND edit_token = $3 AND edit_by = $4 AND edit_expires_at > now())
            OR (NOT $5::boolean AND (edit_expires_at IS NULL OR edit_expires_at <= now())))
        RETURNING service_date, delivery_code, trip_type, driver, origin, round_number, vehicle_type, edit_expires_at, instructions, stop_instructions, left(planned_departure::text, 5) AS planned_departure
      )
      SELECT d.*, (SELECT COALESCE(json_agg(c.customer_name ORDER BY c.stop_number), '[]')
        FROM cargo_test.delivery_customers c
        WHERE (c.service_date, c.delivery_code) = (d.service_date, d.delivery_code)) AS stops
      , (SELECT COALESCE(json_agg(customer.code ORDER BY c.stop_number), '[]')
        FROM cargo_test.delivery_customers c LEFT JOIN public.customercode customer ON customer.id = c.directory_customer_id
        WHERE (c.service_date, c.delivery_code) = (d.service_date, d.delivery_code)) AS stop_codes
      FROM locked d
    `, [day, code, token, session.username, Boolean(oldToken)]);
    if (!plan) return json(409, await planConflict(day, code, oldToken ? 'The edit lock expired. Open the plan again.' : undefined));
    notifyPlan(day, { type: 'cargo.plan.locked', code, editor: session.username, expires: plan.edit_expires_at });
    return json(200, { plan, token });
  }

  async function saveCargoPlan(values) {
    return pool.query(`
      WITH plan AS MATERIALIZED (
        SELECT * FROM cargo_test.deliveries
        WHERE service_date = $1::date AND delivery_code = $2 AND status = 'plan' AND trip_type = $8
          AND edit_token = $10 AND edit_by = $11 AND edit_expires_at > now()
        FOR UPDATE
      ), new_stops AS (
        SELECT name, n::int AS stop_number, ($15::jsonb -> ((n - 1)::int) ->> 'id')::integer AS directory_customer_id,
          COALESCE($15::jsonb -> ((n - 1)::int) -> 'remarks', '[]'::jsonb) AS usual_remarks
        FROM unnest($6::text[]) WITH ORDINALITY AS customer(name, n)
      ), linked AS (
        SELECT service_date, delivery_code, COALESCE(stop_number, 1) AS stop_number FROM cargo_test.delivery_rolls
        WHERE service_date = $1::date AND delivery_code = $2
        UNION
        SELECT service_date, delivery_code, stop_number FROM cargo_test.delivery_item_groups
        WHERE service_date = $1::date AND delivery_code = $2
        UNION
        SELECT service_date, delivery_code, stop_number FROM cargo_test.delivery_customers
        WHERE service_date = $1::date AND delivery_code = $2 AND jsonb_array_length(special_remarks) > 0
        UNION
        SELECT service_date, delivery_code, unnest(completed_stops) AS stop_number FROM plan
      ), updated AS (
        UPDATE cargo_test.deliveries AS d
        SET origin = $3, driver = $4, round_number = $5, vehicle_type = $7,
            instructions = $12, stop_instructions = $13::text[],
            planned_departure = CASE WHEN $14::text IS NULL THEN d.planned_departure ELSE NULLIF($14, '')::time END,
            edit_token = NULL, edit_by = NULL, edit_expires_at = NULL,
            customer_count = CASE WHEN $8 = 'one-way' THEN 0 ELSE cardinality($6::text[]) END
        FROM plan
        WHERE (d.service_date, d.delivery_code) = (plan.service_date, plan.delivery_code)
          AND (plan.driver IS NOT DISTINCT FROM $4 OR EXISTS (SELECT 1 FROM users u WHERE u.userid = $4 AND ($9::boolean OR ${driverRole})))
          AND (plan.origin = $3 OR NOT EXISTS (
            SELECT 1 FROM cargo_test.delivery_rolls AS r
            WHERE r.service_date = $1::date AND r.delivery_code = $2
              AND r.transfer_origin IS NOT NULL AND r.released_at IS NULL
          ))
          AND NOT EXISTS (
            SELECT 1 FROM linked l
            LEFT JOIN cargo_test.delivery_customers c USING (service_date, delivery_code, stop_number)
            LEFT JOIN new_stops n USING (stop_number)
            WHERE n.name IS DISTINCT FROM c.customer_name
              OR (c.directory_customer_id IS NOT NULL AND n.directory_customer_id IS DISTINCT FROM c.directory_customer_id)
          )
        RETURNING d.service_date, d.delivery_code
      ), saved_stops AS (
        INSERT INTO cargo_test.delivery_customers AS c (service_date, delivery_code, stop_number, customer_name, directory_customer_id, usual_remarks)
        SELECT service_date, delivery_code, stop_number, name, directory_customer_id, usual_remarks FROM updated CROSS JOIN new_stops
        ON CONFLICT (service_date, delivery_code, stop_number) DO UPDATE SET customer_name = EXCLUDED.customer_name,
          directory_customer_id = EXCLUDED.directory_customer_id,
          usual_remarks = CASE WHEN c.stop_number = ANY(COALESCE((SELECT completed_stops FROM plan), '{}'::integer[]))
            THEN c.usual_remarks ELSE EXCLUDED.usual_remarks END
      ), removed_stops AS (
        DELETE FROM cargo_test.delivery_customers c USING updated d
        WHERE (c.service_date, c.delivery_code) = (d.service_date, d.delivery_code)
          AND NOT EXISTS (SELECT 1 FROM new_stops WHERE stop_number = c.stop_number)
      )
      SELECT 1 FROM updated
    `, values);
  }

  async function cargoRolls(day, deliveryCode, driver = null) {
    return pool.query(
      'SELECT d.driver, d.round_number, d.vehicle_type, d.origin, d.status, d.customer_count, d.trip_type, d.current_stop, d.completed_stops, d.skipped_stops, d.skipped_stop_notes, d.breakdown_at, d.breakdown_note, d.departed_at, d.repair_log, d.repair_resume_status, d.return_inventory, d.detour_warehouse, d.detour_arrived_at, d.stage_started_at, d.trip_events, ' + cancelledCargoReceivable + ', d.instructions, d.stop_instructions, d.instruction_checks, left(d.planned_departure::text, 5) AS planned_departure, ' + actualDeparture + ', r.released_at, CASE WHEN d.edit_expires_at > now() THEN d.edit_by END AS editing_user, m.id AS mainline_id, m.barcode, m.rollid::text AS rollid, m.whodid::text AS whodid, ' +
      'NULLIF(btrim(to_jsonb(r)->>\'item_group_id\'), \'\') AS item_group_id, COALESCE((to_jsonb(r)->>\'stop_number\')::integer, 1) AS stop_number FROM cargo_test.deliveries AS d ' +
      'LEFT JOIN cargo_test.delivery_rolls AS r USING (service_date, delivery_code) ' +
      'LEFT JOIN mainline AS m ON m.id = r.mainline_id ' +
      'WHERE d.service_date = $1::date AND d.delivery_code = $2 AND ($3::text IS NULL OR d.driver = $3) ORDER BY m.barcode, m.id',
      [day, deliveryCode, driver]
    );
  }

  async function itemGroups(day, code, stopNumber, rolls, db = pool) {
    const groups = new Set(rolls.flatMap(row =>
      row.mainline_id === null || row.stop_number !== stopNumber ? [] : [row.item_group_id]));
    const { rows } = await db.query(
      'SELECT item_group_id FROM cargo_test.delivery_item_groups ' +
      'WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3 ORDER BY id',
      [day, code, stopNumber]
    );
    for (const { item_group_id: groupId } of rows) {
      groups.delete(groupId);
      groups.add(groupId);
    }
    return groups;
  }

  function addGroupForm(url) {
    return '<form class="cargo-add-group" method="post" data-verify-write action="' + escapeHtml(url) + '">' +
      '<button type="submit">Add item group IDs</button></form>';
  }

  const cargoFrozen = 'Cargo can only be changed in Plan or at a confirmed warehouse detour for a pending customer.';
  function cargoItemsEditable(delivery, stop) {
    if (Number.isInteger(stop) && delivery.completed_stops?.includes(stop)) return false;
    return delivery.status === 'plan' || (delivery.status === 'departs' && Boolean(delivery.detour_arrived_at) && Number.isInteger(stop));
  }

  async function createItemGroup(res, day, code, stopNumber, rolls, board, driver) {
    const created = await writeGroup(day, code, driver, async db => {
      const groups = await itemGroups(day, code, stopNumber, rolls, db);
      let number = 1;
      while (groups.has('Group ' + number)) number++;
      const groupId = 'Group ' + number;
      await db.query(
        'INSERT INTO cargo_test.delivery_item_groups (service_date, delivery_code, stop_number, item_group_id) VALUES ($1, $2, $3, $4)',
        [day, code, stopNumber, groupId]
      );
      return groupId;
    }, stopNumber);
    if (created.error) return send(res, 409, 'text/plain', created.error);
    const query = new URLSearchParams({ date: day, delivery: code, customer: stopNumber });
    notifyGroup('/cargo/delivery?' + query, { type: 'cargo.group.list.updated' });
    query.set('group', created.result);
    return redirect(res, board + '/delivery?' + query);
  }

  async function canDeleteGroupFromList(session) {
    if (session.role === 'admin') return true;
    const { rows } = await pool.query("SELECT role FROM users WHERE userid = $1 LIMIT 2", [session.username]);
    return rows.length === 1 && String(rows[0].role).trim().toLowerCase() === 'admin';
  }

  function groupLockKey(stop, group) {
    return JSON.stringify([stop, group]);
  }

  async function writeGroup(day, code, driver, write, cargoRestriction = false) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const { rows: [delivery] } = await db.query(
        "SELECT status, driver, origin, trip_type, current_stop, completed_stops, detour_warehouse, detour_arrived_at, departed_at, trip_events, group_edit_locks, " + cancelledCargoReceivable + ", CASE WHEN edit_expires_at > now() THEN edit_by END AS editor FROM cargo_test.deliveries " +
        "AS d WHERE service_date = $1::date AND delivery_code = $2 AND ($3::text IS NULL OR driver = $3) FOR UPDATE",
        [day, code, driver]
      );
      if (!delivery || delivery.editor || (delivery.status === 'cancel' && !delivery.cancelled_cargo_receivable) || (cargoRestriction && !cargoItemsEditable(delivery, cargoRestriction))) {
        await db.query('ROLLBACK');
        return { error: delivery?.editor ? delivery.editor + ' is editing this plan.' : cargoRestriction && delivery ? cargoFrozen : 'This delivery is unavailable.' };
      }
      const result = await write(db, delivery.group_edit_locks, delivery);
      await db.query('COMMIT');
      return { result };
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  async function deleteItemGroup(db, day, code, stop, group, username, bypass) {
    const args = [day, code, stop, group];
    const groupRolls = "service_date = $1::date AND delivery_code = $2 AND COALESCE(stop_number, 1) = $3 AND NULLIF(btrim(item_group_id), '') = $4";
    const { rows } = await db.query(
      "SELECT m.whodid::text AS owner, r.transferred_at FROM cargo_test.delivery_rolls r JOIN mainline m ON m.id = r.mainline_id WHERE " +
      groupRolls + " ORDER BY m.id FOR UPDATE OF m", args
    );
    if (rows.some(row => row.transferred_at) || (!bypass && rows.some(row => row.owner !== username))) return false;
    await db.query(
      "WITH removed AS (DELETE FROM cargo_test.delivery_rolls WHERE " + groupRolls + " RETURNING mainline_id, transfer_origin) " +
      "UPDATE mainline m SET destination = NULL, inventory = CASE WHEN m.inventory = 'moving' " +
      "THEN COALESCE(removed.transfer_origin, m.inventory) ELSE m.inventory END FROM removed WHERE m.id = removed.mainline_id", args
    );
    await db.query(
      'DELETE FROM cargo_test.delivery_item_groups WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3 AND item_group_id = $4', args
    );
    const { rows: groups } = await db.query(`
      SELECT item_group_id FROM cargo_test.delivery_item_groups
      WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3
      UNION
      SELECT btrim(item_group_id) FROM cargo_test.delivery_rolls
      WHERE service_date = $1::date AND delivery_code = $2 AND COALESCE(stop_number, 1) = $3
    `, args.slice(0, 3));
    const deletedNumber = /^Group ([1-9]\d*)$/.exec(group)?.[1];
    const numbered = groups.map(row => /^Group ([1-9]\d*)$/.exec(row.item_group_id))
      .filter(Boolean).map(match => Number(match[1])).sort((a, b) => a - b);
    const remaining = new Set(groups.map(row => row.item_group_id));
    if (deletedNumber) {
      for (const number of numbered.filter(value => value > Number(deletedNumber))) {
        const oldName = 'Group ' + number;
        const newName = 'Group ' + (number - 1);
        const values = [day, code, stop, oldName, newName];
        await db.query(
          'UPDATE cargo_test.delivery_item_groups SET item_group_id = $5 WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3 AND item_group_id = $4', values
        );
        await db.query(
          'UPDATE cargo_test.delivery_rolls SET item_group_id = $5 WHERE service_date = $1::date AND delivery_code = $2 AND COALESCE(stop_number, 1) = $3 AND btrim(item_group_id) = $4', values
        );
        remaining.delete(oldName);
        remaining.add(newName);
      }
    }
    const numbers = numbered.map(number => deletedNumber && number > Number(deletedNumber) ? number - 1 : number);
    const previous = deletedNumber && numbers.filter(number => number < Number(deletedNumber)).at(-1);
    return { next: previous ? 'Group ' + previous : remaining.values().next().value };
  }

  async function removeGroupRoll(db, day, code, stopNumber, groupId, id, driver, username, canDeleteAny) {
    const result = await db.query(`
      WITH owned AS (
        SELECT m.id
        FROM mainline AS m
        JOIN cargo_test.delivery_rolls AS r ON r.mainline_id = m.id
        JOIN cargo_test.deliveries AS d USING (service_date, delivery_code)
        WHERE d.service_date = $1::date AND d.delivery_code = $2 AND m.id = $4 AND r.released_at IS NULL
          AND COALESCE(r.stop_number, 1) = $5
          AND NULLIF(btrim(r.item_group_id), '') IS NOT DISTINCT FROM $3::text
          AND ($6::text IS NULL OR d.driver = $6) AND (m.whodid = $7 OR $8::boolean)
        FOR UPDATE OF m
      ), removed AS (
        DELETE FROM cargo_test.delivery_rolls AS r USING owned
        WHERE r.service_date = $1::date AND r.delivery_code = $2 AND r.mainline_id = owned.id
          AND COALESCE(r.stop_number, 1) = $5
          AND NULLIF(btrim(r.item_group_id), '') IS NOT DISTINCT FROM $3::text
        RETURNING r.mainline_id, r.transfer_origin
      ), kept_group AS (
        INSERT INTO cargo_test.delivery_item_groups (service_date, delivery_code, stop_number, item_group_id)
        SELECT $1::date, $2, $5, $3 FROM removed
        WHERE $3::text IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM cargo_test.delivery_rolls AS other
          WHERE other.service_date = $1::date AND other.delivery_code = $2
            AND other.mainline_id <> removed.mainline_id AND COALESCE(other.stop_number, 1) = $5
            AND NULLIF(btrim(other.item_group_id), '') = $3
        )
        ON CONFLICT (service_date, delivery_code, stop_number, item_group_id) DO NOTHING
      )
      UPDATE mainline AS m SET destination = NULL,
        inventory = CASE WHEN m.inventory = 'moving' THEN COALESCE(removed.transfer_origin, m.inventory) ELSE m.inventory END
      FROM removed WHERE m.id = removed.mainline_id RETURNING m.id
    `, [day, code, groupId, id, stopNumber, driver, username, canDeleteAny]);
    return result.rowCount > 0;
  }

  async function showCargoGroup(req, res, session, day, code, stopNumber, groupId, rows, groupExists, board, driver, canWrite) {
    const deliveryQuery = new URLSearchParams({ date: day, delivery: code, customer: stopNumber });
    const back = board + '/delivery?' + deliveryQuery;
    const groupUrl = back + '&' + new URLSearchParams({ group: groupId ?? '' });
    const assigned = rows.filter(row => row.mainline_id !== null && row.stop_number === stopNumber && row.item_group_id === groupId);
    const canDeleteAny = canWrite && board === '/cargo' && assigned.length > 0 && (await editorLevel(session)) !== null;
    const rollsForClient = assigned.map(row => ({
      id: row.mainline_id, barcode: row.barcode?.trim() || '', rollId: row.rollid?.trim() || '',
      canDelete: canWrite && !row.released_at && (canDeleteAny || row.whodid === session.username)
    }));
    const groupOverride = canWrite && groupId !== null && (await editorLevel(session)) !== null;
    const canDeleteGroup = canWrite && groupId !== null && (groupOverride || assigned.every(row => row.whodid === session.username));
    const wantsJson = req.headers.accept === 'application/json';
    const groupError = (status, error) => wantsJson
      ? send(res, status, 'application/json', JSON.stringify({ error }))
      : send(res, status, 'text/plain', error);
    const lockKey = groupLockKey(stopNumber, groupId);
    const updateUrl = '/cargo/delivery?' + deliveryQuery + '&' + new URLSearchParams({ group: groupId ?? '' });
    const activeLock = locks => {
      const lock = locks?.[lockKey];
      return lock?.expires > Date.now() ? lock : null;
    };
    const setLocks = (db, locks) => db.query(
      'UPDATE cargo_test.deliveries SET group_edit_locks = $3::jsonb WHERE service_date = $1::date AND delivery_code = $2',
      [day, code, JSON.stringify(locks)]
    );
    let duplicateIdentifier = false;
    let status = groupExists ? 200 : 404;
    let message = '';

    if (status === 200 && req.method === 'POST') {
      const form = await readForm(req);
      if (!canWrite && !(form?.has('deleteGroup') && form.has('fromList'))) return groupError(403, 'Changing this group requires write access.');
      const rollId = form?.get('deleteRoll');
      const identifier = form?.get('barcode')?.trim();
      const token = form?.get('editToken') || '';
      const lockAction = form?.get('groupLock');
      const owns = lock => lock?.token === token && lock.editor === session.username;
      const lockError = lock => ({ error: lock.editor + ' is currently editing this group.' });
      const write = (action, claim = false) => writeGroup(day, code, driver, async (db, locks, delivery) => {
        const tagged = await db.query(
          'SELECT 1 FROM cargo_test.return_tags WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3 LIMIT 1',
          [day, code, stopNumber]
        );
        if (tagged.rowCount) return { error: 'This stop has reported returns. Its roll list is preserved for receiving.' };
        const lock = activeLock(locks);
        if (lock && !owns(lock)) return lockError(lock);
        if (claim) {
          if (!/^[a-f0-9]{32}$/.test(token)) return { error: 'Reload the group before adding a roll.' };
          locks[lockKey] = { token, confirmation: lock?.confirmation || randomBytes(16).toString('hex'), editor: session.username, expires: Date.now() + 90000 };
          await setLocks(db, locks);
        }
        const value = await action(db, delivery);
        return value?.error ? value : { value };
      }, stopNumber);
      if (lockAction === 'renew' || lockAction === 'release') {
        const change = await writeGroup(day, code, driver, async (db, locks) => {
          if (!owns(activeLock(locks))) return false;
          if (lockAction === 'release') delete locks[lockKey];
          else locks[lockKey].expires = Date.now() + 90000;
          await setLocks(db, locks);
          return true;
        }, stopNumber);
        if (change.result && lockAction === 'release') notifyGroup(updateUrl);
        return send(res, change.result ? 200 : 409, 'application/json', JSON.stringify({ active: Boolean(change.result) }));
      }
      if (form?.has('deleteGroup')) {
        if (groupId === null || (!canWrite && !form.has('fromList'))) return groupError(403, 'This item group cannot be deleted.');
        const fromList = form.has('fromList');
        const override = fromList && await canDeleteGroupFromList(session);
        if (fromList && !override) return groupError(403, 'Only an admin can delete a group from the list.');
        const deletion = await writeGroup(day, code, driver, async (db, locks) => {
          const tagged = await db.query(
            'SELECT 1 FROM cargo_test.return_tags WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3 LIMIT 1',
            [day, code, stopNumber]
          );
          if (tagged.rowCount) return { error: 'This stop has reported returns. Its groups are preserved for receiving.' };
          const lock = activeLock(locks);
          if (lock && !(fromList ? override && form.get('confirmedEditor') === lock.editor && form.get('confirmedLock') === lock.confirmation : owns(lock))) {
            return lockError(lock);
          }
          const number = /^Group ([1-9]\d*)$/.exec(groupId)?.[1];
          for (const [key, entry] of Object.entries(locks)) {
            const [stop, name] = JSON.parse(key);
            const later = /^Group ([1-9]\d*)$/.exec(name)?.[1];
            if (number && stop === stopNumber && Number(later) > Number(number) && entry.expires > Date.now()) {
              return { error: entry.editor + ' is editing ' + name + '. Wait before renumbering it.' };
            }
          }
          const removed = await deleteItemGroup(db, day, code, stopNumber, groupId, session.username, groupOverride || fromList);
          if (removed) {
            delete locks[lockKey];
            await setLocks(db, locks);
          }
          return removed;
        }, stopNumber);
        if (deletion.error || deletion.result?.error) return groupError(409, deletion.error || deletion.result.error);
        if (!deletion.result) return groupError(403, 'You can only delete the group if you added every roll.');
        notifyGroup(updateUrl, { type: 'cargo.group.deleted', by: session.username });
        notifyGroup('/cargo/delivery?' + deliveryQuery, { type: 'cargo.group.list.updated' });
        const next = deletion.result.next;
        const destination = form.has('fromList') || next === undefined ? back
          : back + '&' + new URLSearchParams({ group: next ?? '' });
        if (wantsJson) return send(res, 200, 'application/json', JSON.stringify({ back: destination }));
        return redirect(res, destination);
      }
      if (rollId !== null && rollId !== undefined) {
        const roll = rollsForClient.find(row => String(row.id) === rollId && row.canDelete);
        const removal = roll && await write(db =>
          removeGroupRoll(db, day, code, stopNumber, groupId, roll.id, driver, session.username, canDeleteAny));
        if (removal?.error || removal?.result?.error) return groupError(409, removal.error || removal.result.error);
        if (removal?.result?.value) {
          notifyGroup(updateUrl);
          notifyGroup('/cargo/delivery?' + deliveryQuery, { type: 'cargo.group.list.updated' });
          const listBack = assigned.length === 1 && groupId === null ? back : undefined;
          if (wantsJson) return send(res, 200, 'application/json', JSON.stringify({ deleted: true, back: listBack }));
          return redirect(res, listBack || groupUrl);
        }
        status = 403;
        message = board === '/cargo'
          ? 'Only the person who last added this roll or a level 0 or 1 user can delete it.'
          : 'Only the person who last added this roll can delete it.';
      } else if (!identifier || identifier.length > 120) {
        status = 400;
        message = 'Enter a barcode or roll ID of up to 120 characters.';
      } else {
        const scan = await write(async (db, delivery) => {
          let transfer = null;
          if (delivery.trip_type === 'one-way') {
            const { rows: [stop] } = await db.query(`
              SELECT c.customer_name, (SELECT inventory::text FROM users WHERE userid = $4) AS user_inventory
              FROM cargo_test.delivery_customers AS c
              WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3
            `, [day, code, stopNumber, session.username]);
            transfer = warehouseTransfer(delivery.origin, stop?.customer_name);
            if (transfer && warehouseIndex(stop.user_inventory) !== transfer.from) {
              return { error: 'Your inventory must match the transfer origin before you can add rolls.' };
            }
          }
          return db.query(`
          WITH customer AS (
            SELECT c.customer_name
            FROM cargo_test.delivery_customers AS c
            JOIN cargo_test.deliveries AS d USING (service_date, delivery_code)
            WHERE c.service_date = $1::date AND c.delivery_code = $2 AND c.stop_number = $5
              AND NULLIF(btrim(c.customer_name), '') IS NOT NULL
              AND ($6::text IS NULL OR d.driver = $6)
              AND (EXISTS (
                SELECT 1 FROM cargo_test.delivery_rolls AS r
                WHERE r.service_date = c.service_date AND r.delivery_code = c.delivery_code
                  AND COALESCE(r.stop_number, 1) = c.stop_number
                  AND NULLIF(btrim(r.item_group_id), '') IS NOT DISTINCT FROM $3::text
              ) OR EXISTS (
                SELECT 1 FROM cargo_test.delivery_item_groups AS g
                WHERE g.service_date = c.service_date AND g.delivery_code = c.delivery_code
                  AND g.stop_number = c.stop_number AND g.item_group_id = $3
              ))
          ), matches AS (
            SELECT id FROM mainline
            WHERE stock_on_hand AND (btrim(barcode) = $4 OR btrim(rollid::text) = $4)
            ORDER BY id LIMIT 2
          ), available AS (
            SELECT m.id, m.inventory::text AS inventory FROM mainline AS m JOIN matches USING (id)
            WHERE m.stock_on_hand AND (SELECT count(*) FROM matches) = 1
              AND ($8::text[] IS NULL OR btrim(m.inventory::text) = ANY($8::text[]))
              AND (
                NULLIF(btrim(m.destination), '') IS NULL
                OR m.destination::text IS NOT DISTINCT FROM m.inventory::text
                -- Temporary location exception. Remove the following OR line to restore the standard rule.
                OR (m.destination::text = 'แคราย' AND m.inventory::text = 'กรุงเทพมหานคร')
              )
              AND NOT EXISTS (SELECT 1 FROM cargo_test.delivery_rolls AS r WHERE r.mainline_id = m.id AND r.released_at IS NULL)
            FOR UPDATE OF m
          ), added AS (
            INSERT INTO cargo_test.delivery_rolls (service_date, delivery_code, mainline_id, item_group_id, stop_number, transfer_origin)
            SELECT $1::date, $2, available.id, $3, $5, CASE WHEN $8::text[] IS NOT NULL THEN available.inventory END
            FROM available CROSS JOIN customer
            ON CONFLICT (service_date, delivery_code, mainline_id) DO NOTHING
            RETURNING mainline_id, transfer_origin
          ), updated AS (
            UPDATE mainline AS m SET destination = customer.customer_name, whodid = $7,
              inventory = CASE WHEN added.transfer_origin IS NOT NULL THEN 'moving' ELSE m.inventory END
            FROM added CROSS JOIN customer WHERE m.id = added.mainline_id
            RETURNING m.id
          )
          SELECT (SELECT count(*)::int FROM matches) AS matches, EXISTS (SELECT 1 FROM customer) AS valid_customer,
                 EXISTS (SELECT 1 FROM updated) AS added,
                 $8::text[] IS NOT NULL AND EXISTS (
                   SELECT 1 FROM matches JOIN mainline AS m USING (id)
                   WHERE NOT COALESCE(btrim(m.inventory::text) = ANY($8::text[]), false)
                     AND NOT EXISTS (SELECT 1 FROM cargo_test.delivery_rolls AS r WHERE r.mainline_id = m.id AND r.released_at IS NULL)
                 ) AS wrong_inventory
          `, [day, code, groupId, identifier, stopNumber, driver, session.username, transfer?.sourceValues ?? null]);
        }, true);
        if (scan.error || scan.result?.error) return groupError(409, scan.error || scan.result.error);
        notifyGroup(updateUrl);
        const { rows: [result] } = scan.result.value;
        duplicateIdentifier = result.valid_customer && result.matches > 1;
        if (result.added) {
          notifyGroup('/cargo/delivery?' + deliveryQuery, { type: 'cargo.group.list.updated' });
          if (wantsJson) return send(res, 200, 'application/json', '{"added":true}');
          return redirect(res, groupUrl);
        }
        status = !result.valid_customer ? 409 : result.matches ? 409 : 404;
        message = !result.valid_customer ? 'This group needs a saved customer before you can scan barcodes.'
          : result.matches === 0 ? 'Barcode or roll ID was not found in Inventory.'
          : result.matches > 1 ? 'This identifier matches more than one inventory roll.'
          : result.wrong_inventory ? 'This roll is not in the transfer origin inventory.'
          : 'This roll is already assigned or its destination differs from its inventory.';
      }
    }

    if (wantsJson) {
      const { rows: [delivery] } = await pool.query(
        'SELECT group_edit_locks FROM cargo_test.deliveries WHERE service_date = $1::date AND delivery_code = $2', [day, code]
      );
      const lock = activeLock(delivery?.group_edit_locks);
      const body = status === 200 ? { rolls: rollsForClient, canDeleteGroup, editor: lock?.editor, confirmation: lock?.confirmation, expires: lock?.expires,
        ownsLock: Boolean(lock && lock.token === req.headers['x-group-edit-token']) }
        : { error: message || 'Item group not found.', duplicateIdentifier };
      return send(res, status, 'application/json', JSON.stringify(body));
    }

    const details = groupExists
      ? '<section class="cargo-note"><form class="cargo-barcode-form" method="post" ' + (canWrite ? '' : 'hidden ') + 'action="' + escapeHtml(groupUrl) + '">' +
        '<label>Barcode or roll ID <input name="barcode" type="text" maxlength="120" autocomplete="off" required autofocus></label>' +
        '<button type="button" id="cargo-barcode-mode">Auto</button></form>' +
        '<p id="cargo-group-lock-status" role="status"></p><p id="cargo-barcode-status" role="status">' + escapeHtml(message) + '</p>' + (canWrite ? '<div class="cargo-group-actions cargo-group-scan-actions">' : '') +
        (canWrite && groupId !== null ? '<button type="button" id="cargo-delete-group"' +
          (canDeleteGroup ? '' : ' disabled') + '>Delete item group</button>' : '') + (canWrite ? addGroupForm(groupUrl + '&addGroup=1') + '</div>' : '') + '</section>'
      : '';
    const rolls = groupExists
      ? '<button type="button" id="cargo-roll-id-toggle" aria-pressed="false">Show roll IDs</button>' +
        '<ol class="cargo-note-list" id="cargo-group-barcodes">' + rollsForClient.map(roll =>
          '<li><button type="button" class="cargo-barcode-link" data-roll-key="' + roll.id + '" data-barcode="' + escapeHtml(roll.barcode) +
          '" data-roll-id="' + escapeHtml(roll.rollId) + '">' + escapeHtml(roll.barcode || roll.rollId) + '</button>' +
          '<button type="button" class="cargo-roll-delete" data-delete-roll="' + roll.id + '" aria-label="Delete roll ' +
          escapeHtml(roll.rollId || roll.barcode) + '" title="Delete roll"' + (roll.canDelete ? '' : ' disabled') + '>&minus;</button></li>'
        ).join('') + '</ol>'
      : '<p>Item group not found.</p>';
    const values = {
      back: escapeHtml(back), backLabel: 'Back to Delivery', heading: escapeHtml(groupId ?? 'placeholder'),
      date: day, sectionTitle: 'Barcodes', details, rolls
    };
    const html = withUsername(deliveryPage, session).replace(/{{(back|backLabel|heading|date|sectionTitle|rolls|details)}}/g, (_, key) => values[key]);
    return send(res, status, 'text/html', html);
  }

  async function queueUndeliveredRolls(db, day, code, stops, note, username) {
    if (!stops.length) return;
    await db.query(`
      INSERT INTO cargo_test.return_tags
        (service_date, delivery_code, stop_number, kind, group_id, expected, note, reported_by)
      SELECT $1::date, $2, COALESCE(r.stop_number, 1), 'group', NULLIF(btrim(r.item_group_id), ''), count(*)::int, $4, $5
      FROM cargo_test.delivery_rolls r
      WHERE r.service_date = $1::date AND r.delivery_code = $2 AND COALESCE(r.stop_number, 1) = ANY($3::integer[])
        AND r.released_at IS NULL
      GROUP BY COALESCE(r.stop_number, 1), NULLIF(btrim(r.item_group_id), '')
    `, [day, code, stops, note, username]);
  }

  async function addCustomerRemark(req, res, day, code, customer, username) {
    const form = await readForm(req);
    const note = form?.get('note')?.trim();
    if (!note || note.length > 500) return send(res, 400, 'text/plain', 'Enter a remark of up to 500 characters.');
    const saved = await writeGroup(day, code, null, async (db, _locks, delivery) => {
      if (delivery.completed_stops?.includes(customer.stop_number)) return 0;
      const result = await db.query(`
        UPDATE cargo_test.delivery_customers
        SET special_remarks = special_remarks || jsonb_build_array(jsonb_build_object('note', $5::text, 'by', $6::text))
        WHERE service_date = $1::date AND delivery_code = $2 AND stop_number = $3 AND customer_name = $4
      `, [day, code, customer.stop_number, customer.customer_name, note, username]);
      return result.rowCount;
    }, true);
    if (saved.error || !saved.result) {
      return send(res, 409, 'text/plain', saved.error || 'The selected customer changed. Open the delivery again.');
    }
    const query = new URLSearchParams({ date: day, delivery: code, customer: customer.stop_number });
    return redirect(res, '/cargo/delivery?' + query + '#cargo-special-remarks');
  }

  function instructionItems(summary, customer) {
    const make = (kind, stop, index, text, label, by) => ({
      key: createHash('sha256').update(JSON.stringify([summary.driver, kind, stop, index, text])).digest('hex'),
      text, label, by
    });
    const instructions = [
      make('trip', 0, 0, summary.instructions, 'Trip instructions'),
      make('customer', customer.stop_number, 0, summary.stop_instructions?.[customer.stop_number - 1], customer.customer_name + ' instructions')
    ].filter(item => item.text);
    const remarks = (customer.special_remarks || []).map((remark, index) =>
      make('remark', customer.stop_number, index, remark.note, null, remark.by));
    const usual = (customer.usual_remarks || []).map((remark, index) =>
      make('usual', customer.stop_number, index, remark.note, null, remark.by));
    return { instructions, remarks, usual };
  }

  async function checkInstruction(req, res, day, code, driver, summary, customer) {
    const form = await readForm(req);
    const key = form?.get('key');
    const checked = form?.get('checked');
    const { instructions, remarks, usual } = instructionItems(summary, customer);
    if (!['1', '0'].includes(checked) || ![...instructions, ...remarks, ...usual].some(item => item.key === key)) {
      return send(res, 400, 'application/json', JSON.stringify({ error: 'Choose an instruction on this delivery.' }));
    }
    const saved = await writeGroup(day, code, driver, db => db.query(
      'UPDATE cargo_test.deliveries SET instruction_checks = CASE WHEN $4::boolean ' +
      "THEN instruction_checks || jsonb_build_object($3::text, true) ELSE instruction_checks - $3::text END " +
      'WHERE service_date = $1::date AND delivery_code = $2', [day, code, key, checked === '1']
    ));
    if (saved.error) return send(res, 409, 'application/json', JSON.stringify({ error: saved.error }));
    return send(res, 200, 'application/json', JSON.stringify({ checked: checked === '1' }));
  }

  async function showCargoDelivery(req, res, session, params, board = '/cargo', canWrite = false) {
    const driver = board === '/vehicle' ? session.username : null;
    const day = params.get('date') || '';
    const code = params.get('delivery') || '';
    const validDate = isCalendarDate(day);
    const boardQuery = new URLSearchParams({ date: day });
    const back = validDate ? board + '?' + boardQuery : board;
    let heading = 'Delivery';
    let status;
    let content;
    let deliveryDetails = '';
    if (!validDate || !code.trim() || code.length > 120) {
      status = 400;
      content = '<p>Choose a delivery from the Cargo board.</p>';
    } else {
      try {
        const { rows } = await cargoRolls(day, code, driver);
        if (!rows.length) {
          status = 404;
          content = '<p>Delivery not found for this date.</p>';
        } else {
          status = 200;
          const summary = rows[0];
          if (summary.editing_user) {
            return send(res, 423, 'text/plain', summary.editing_user + ' is editing this plan.');
          }
          const oneWay = summary.trip_type === 'one-way';
          const pickup = summary.trip_type === 'pickup';
          const canChangeCargo = canWrite && summary.status === 'plan';
          heading = pickup ? 'Customer pickup' : 'Driver ' + summary.driver + (oneWay ? ' \u00b7 One-way' : ' \u00b7 Round ' + summary.round_number);
          const { rows: stops } = await pool.query(
            `SELECT c.stop_number, c.customer_name, c.special_remarks, c.usual_remarks,
              COALESCE(NULLIF(btrim(customer.code), ''), (
                SELECT CASE WHEN count(*) = 1 THEN NULLIF(btrim(min(legacy.code)), '') END
                FROM public.customercode legacy
                WHERE c.directory_customer_id IS NULL AND lower(btrim(legacy.decode)) = lower(btrim(c.customer_name))
              )) AS customer_code
            FROM cargo_test.delivery_customers c LEFT JOIN public.customercode customer ON customer.id = c.directory_customer_id
            WHERE c.service_date = $1::date AND c.delivery_code = $2 ORDER BY c.stop_number`,
            [day, code]
          );
          const customers = stops.length ? stops : Array.from({ length: Math.max(summary.customer_count, 1) },
            (_, index) => ({ stop_number: index + 1, customer_name: 'placeholder' }));
          if (summary.status === 'finish' && summary.completed_stops?.length) {
            const order = new Map(summary.completed_stops.map((stop, index) => [stop, index]));
            customers.sort((a, b) => (order.get(a.stop_number) ?? Infinity) - (order.get(b.stop_number) ?? Infinity));
          }
          const activeIndex = Math.max(0, customers.findIndex(customer => customer.stop_number === summary.current_stop));
          const activeStop = customers[activeIndex];
          const completedStops = summary.completed_stops ?? customers
            .slice(0, activeIndex + (['arrived', 'return', 'finish'].includes(summary.repair_resume_status || summary.status) ? 1 : 0))
            .map(customer => customer.stop_number);
          const remainingStops = customers.filter(customer => !completedStops.includes(customer.stop_number));
          const nextStop = remainingStops[0];
          const requestedStop = Number(params.get('customer') || (driver === null || summary.status === 'finish' ? customers[0] : activeStop).stop_number);
          const customerIndex = customers.findIndex(customer => customer.stop_number === requestedStop);
          const groupId = params.get('group') || null;
          if (req.method === 'POST' && params.has('instructionAck')) {
            if (driver === null || !canWrite || customerIndex < 0) {
              return send(res, 403, 'application/json', JSON.stringify({ error: 'This instruction is unavailable.' }));
            }
            return await checkInstruction(req, res, day, code, driver, summary, customers[customerIndex]);
          }
          if (req.method === 'POST' && params.has('remark')) {
            if (driver !== null || !canChangeCargo) return send(res, 403, 'text/plain', 'Special remarks can only be added in MetaCargo during Plan.');
            const customer = stops.find(stop => stop.stop_number === requestedStop);
            if (!customer) return send(res, 404, 'text/plain', 'Customer stop not found.');
            return await addCustomerRemark(req, res, day, code, customer, session.username);
          }
          if (req.method === 'POST' && params.has('returns')) {
            if (!canWrite || customerIndex < 0) return send(res, 403, 'text/plain', 'This return action is unavailable.');
            return await returns.change(req, res, { day, code, driver, session, board, stop: requestedStop, activeStop: activeStop.stop_number });
          }
          if (req.method === 'POST' && params.has('addGroup')) {
            if (!canWrite || !cargoItemsEditable(summary, requestedStop)) return send(res, 409, 'text/plain', cargoFrozen);
            if (customerIndex < 0) return send(res, 404, 'text/plain', 'Customer not found.');
            return await createItemGroup(res, day, code, requestedStop, rows, board, driver);
          }
          if (params.has('group')) {
            if (req.method === 'POST' && !cargoItemsEditable(summary, requestedStop)) {
              return req.headers.accept === 'application/json'
                ? send(res, 409, 'application/json', JSON.stringify({ error: cargoFrozen }))
                : send(res, 409, 'text/plain', cargoFrozen);
            }
            const groupExists = customerIndex >= 0 && (await itemGroups(day, code, requestedStop, rows)).has(groupId);
            return await showCargoGroup(req, res, session, day, code, requestedStop,
              groupId, groupExists ? rows : [], groupExists, board, driver, canWrite && cargoItemsEditable(summary, requestedStop));
          }
          const index = Math.max(customerIndex, 0);
          const selected = customers[index];
          const previous = customers[(index + customers.length - 1) % customers.length];
          const next = customers[(index + 1) % customers.length];
          const customerArrow = (customer, label, arrow) =>
            '<button type="submit" name="customer" value="' + customer.stop_number +
            '" aria-label="' + label + '" title="' + label + '"' + (customers.length === 1 ? ' disabled' : '') +
            '>' + arrow + '</button>';
          const selector = pickup || (oneWay && !selected.customer_code) ? '' : '<section class="cargo-note cargo-delivery-stops" aria-labelledby="trip-customer-title">' +
            '<form class="cargo-customer-switcher" action="' + board + '/delivery" method="get">' +
            '<input type="hidden" name="date" value="' + day + '">' +
            '<input type="hidden" name="delivery" value="' + escapeHtml(code) + '">' +
            customerArrow(previous, 'Previous customer', '&larr;') +
            '<div><h2 id="trip-customer-title">Customer</h2><p>' + escapeHtml(selected.customer_name) +
            ' (' + (index + 1) + ' of ' + customers.length + ')</p></div>' +
            customerArrow(next, 'Next customer', '&rarr;') + '</form></section>';
          const atWarehouse = canWrite && summary.status === 'departs' && summary.detour_arrived_at;
          const replanAction = atWarehouse && ['warehousePlan', 'Back to Plan', 'Move this delivery back to Plan?',
            'You can edit the remaining delivery on the Cargo board. Completed stops will stay locked.'];
          const warehouseCancel = atWarehouse && ['warehouseCancel', 'Cancel remaining delivery', 'Cancel the remaining delivery?',
            'Completed stops stay recorded. Rolls for pending stops will be queued for warehouse receiving.'];
          const pickupAction = pickup && canChangeCargo && driver === null && [
            'pickupDepart', 'Record departure', 'Record pickup departure?',
            'Confirm the customer has left with the scanned items.'
          ];
          const nextAction = canWrite && driver !== null && {
            plan: ['departs', 'Start', 'Start this trip?', 'The driving timer will start.'],
            departs: summary.detour_warehouse
              ? summary.detour_arrived_at
                ? ['resumeDelivery', 'Resume delivery', 'Ready to resume delivery?', 'Cargo edits will close and you will continue to ' + activeStop.customer_name + '.']
                : ['warehouseArrival', 'Arrived at warehouse', 'Arrived at the warehouse?', 'Item groups will open for changes on pending stops.']
              : ['arrived', 'Arrive', 'Arrive at this stop?', 'The time at this destination will start counting.'],
            arrived: nextStop
              ? ['departs', 'Depart for next customer', 'Depart for the next customer?', 'The driving timer will restart for ' + nextStop.customer_name + '.']
              : ['return', 'Return', 'Start the return trip?', 'The return timer will start.'],
            return: ['finish', 'Finish delivery', 'Finish this delivery?', 'The trip will move to Finish Delivery.']
          }[summary.status];
          const canProgress = canWrite && driver !== null;
          const repairAction = canProgress && ['departs', 'arrived', 'return'].includes(summary.status) && [
            'repair', 'Repair delay', 'Pause for a repair?', 'The repair timer will run until you resume this trip.'
          ];
          const resumeAction = canProgress && summary.status === 'repair' && [
            'resume', 'Resume trip', 'Resume this trip?', 'The repair timer will stop and the trip will return to its previous stage.'
          ];
          const alternateStops = remainingStops.filter(stop => stop.stop_number !== activeStop.stop_number);
          const skipAction = nextAction && summary.status === 'departs' && !summary.detour_warehouse && [
            'skip', 'Couldn\'t deliver', 'Skip ' + activeStop.customer_name + '?',
            'This marks the entire stop as undelivered. Its loaded rolls will be listed for warehouse receiving.'
          ];
          const standardChoice = nextAction && (nextAction[0] === 'return' ||
            (nextAction[0] === 'departs' && customers.length > 1)) && (await editorLevel(session)) !== null;
          const changingWarehouse = canProgress && summary.status === 'return';
          const outboundCourse = canProgress && summary.status === 'departs';
          const needInventories = outboundCourse || changingWarehouse || (standardChoice && nextAction[0] === 'return') || (skipAction && !alternateStops.length);
          let returnChoices;
          if (needInventories) {
            const { rows: inventories } = await pool.query(`
              SELECT DISTINCT btrim(inventory::text) AS name FROM users WHERE NULLIF(btrim(inventory::text), '') IS NOT NULL
              UNION
              SELECT DISTINCT btrim(inventory::text) AS name FROM mainline WHERE NULLIF(btrim(inventory::text), '') IS NOT NULL AND inventory::text <> 'moving'
              ORDER BY name
            `);
            returnChoices = { label: 'Return warehouse', options: inventories.map(({ name }) => [name, name]) };
          }
          const customerChoices = stops => ({
            label: 'Customer',
            options: stops.map(stop => [String(stop.stop_number), stop.customer_name,
              [...(stop.usual_remarks || []).map(remark => remark.note), summary.stop_instructions?.[stop.stop_number - 1]]
                .filter(Boolean).join('\n')])
          });
          const choices = standardChoice ? (nextAction[0] === 'return' ? returnChoices : customerChoices(remainingStops)) : null;
          const skipChoices = skipAction ? (alternateStops.length ? customerChoices(alternateStops) : returnChoices) : null;
          const courseWarehouses = needInventories ? returnChoices.options
            .filter(([name]) => name !== (changingWarehouse ? summary.return_inventory : summary.detour_warehouse))
            .map(([name, label]) => ['warehouse:' + name, label]) : [];
          const courseCustomers = outboundCourse
            ? customerChoices(alternateStops).options.map(([value, label, note]) => ['customer:' + value, label, note]) : [];
          const courseChoices = changingWarehouse ? { label: 'Return warehouse', options: courseWarehouses }
            : outboundCourse ? { groups: [
              { label: 'Go to another customer', options: courseCustomers },
              { label: 'Go to a warehouse', options: courseWarehouses }
            ] } : null;
          const courseAction = (courseWarehouses.length || courseCustomers.length) && (outboundCourse || changingWarehouse) && [
            'course', 'Change course', 'Change course?',
            changingWarehouse ? 'Choose a different warehouse.' : 'Choose where to go next.'
          ];
          if (req.method === 'POST' && params.has('advance')) {
            const requested = params.get('advance');
            if (requested === 'pickupDepart') {
              if (!pickupAction) return send(res, 409, 'text/plain', 'This pickup can no longer record departure.');
              const result = await writeGroup(day, code, null, db => db.query(`
                WITH departure AS (SELECT clock_timestamp() AS stamp)
                UPDATE cargo_test.deliveries SET status = 'finish', departed_at = departure.stamp, stage_started_at = departure.stamp
                FROM departure WHERE service_date = $1::date AND delivery_code = $2 AND trip_type = 'pickup' AND status = 'plan'
              `, [day, code]), true);
              if (result.error || !result.result?.rowCount) return send(res, 409, 'text/plain', result.error || 'Pickup already recorded.');
              notifyPlan(day, { type: 'cargo.plan.updated', code, stage: 'finish' });
              return redirect(res, '/cargo/delivery?' + new URLSearchParams({ date: day, delivery: code }));
            }
            if (requested === 'warehousePlan' || requested === 'warehouseCancel') {
              const cancel = requested === 'warehouseCancel';
              if (!atWarehouse || params.get('warehouseAt') !== summary.detour_arrived_at.toISOString()) {
                return send(res, 409, 'text/plain', 'Confirm warehouse arrival before changing the plan.');
              }
              const moved = await writeGroup(day, code, driver, async (db, _locks, delivery) => {
                if (delivery.status !== 'departs' || delivery.detour_arrived_at?.toISOString() !== params.get('warehouseAt')) return false;
                if (cancel) {
                  await cancelDelivery(db, day, code, session.username, { ...delivery, completed_stops: delivery.completed_stops ?? completedStops });
                } else {
                  await db.query(`
                    UPDATE cargo_test.deliveries SET status = 'plan', stage_started_at = NULL,
                      detour_warehouse = NULL, detour_arrived_at = NULL, group_edit_locks = '{}'::jsonb,
                      completed_stops = COALESCE(completed_stops, $4::integer[]),
                      trip_events = trip_events || jsonb_build_array(jsonb_build_object(
                        'type', 'replan', 'at', clock_timestamp(), 'fromStop', current_stop,
                        'warehouse', detour_warehouse, 'by', $3::text))
                    WHERE service_date = $1::date AND delivery_code = $2
                  `, [day, code, session.username, completedStops]);
                }
                return true;
              });
              if (moved.error || !moved.result) return send(res, 409, 'text/plain', moved.error || 'The warehouse stop has already changed.');
              notifyPlan(day, { type: 'cargo.plan.updated', code, driver: summary.driver,
                stage: cancel ? 'cancel' : 'plan', warehouseLoadChanged: true });
              return redirect(res, back);
            }
            if (requested === 'warehouseArrival') {
              if (nextAction?.[0] !== 'warehouseArrival' || params.get('detour') !== summary.detour_warehouse ||
                  params.get('stop') !== String(activeStop.stop_number)) {
                return send(res, 409, 'text/plain', 'This warehouse detour has already changed.');
              }
              const result = await pool.query(`
                WITH arrival AS (SELECT clock_timestamp() AS stamp)
                UPDATE cargo_test.deliveries SET detour_arrived_at = arrival.stamp,
                  trip_events = trip_events || jsonb_build_array(jsonb_build_object(
                    'type', 'warehouseArrival', 'at', arrival.stamp, 'fromStop', $6::integer, 'warehouse', detour_warehouse))
                FROM arrival WHERE service_date = $1::date AND delivery_code = $2 AND driver = $3 AND status = 'departs'
                  AND current_stop IS NOT DISTINCT FROM $4::integer AND detour_warehouse = $5 AND detour_arrived_at IS NULL
              `, [day, code, driver, summary.current_stop, summary.detour_warehouse, activeStop.stop_number]);
              if (!result.rowCount) return send(res, 409, 'text/plain', 'This warehouse detour has already changed.');
              notifyPlan(day, { type: 'cargo.plan.updated', code, driver, stage: 'departs', warehouseLoadChanged: true });
              return redirect(res, '/vehicle/delivery?' + new URLSearchParams({ date: day, delivery: code, customer: activeStop.stop_number }));
            }
            if (requested === 'course' || requested === 'resumeDelivery') {
              const rerouting = requested === 'course';
              if (!(rerouting ? courseAction : nextAction?.[0] === 'resumeDelivery') ||
                  params.get('stage') !== summary.status || params.get('stop') !== String(activeStop.stop_number) ||
                  params.get('detour') !== (summary.detour_warehouse || '') ||
                  (changingWarehouse && params.get('warehouse') !== (summary.return_inventory || ''))) {
                return send(res, 409, 'text/plain', 'This trip has already moved or has no other destination.');
              }
              const form = rerouting ? await readForm(req) : null;
              const choice = form?.get('stageChoice');
              if (rerouting && ![...courseCustomers, ...courseWarehouses].some(([value]) => value === choice)) {
                return send(res, 400, 'text/plain', 'Choose an available destination.');
              }
              const customer = choice?.startsWith('customer:') ? Number(choice.slice(9)) : null;
              const warehouse = choice?.startsWith('warehouse:') ? choice.slice(10) : null;
              const result = await pool.query(`
                UPDATE cargo_test.deliveries SET current_stop = COALESCE($7::integer, current_stop),
                  return_inventory = COALESCE($8::text, return_inventory), detour_warehouse = $9::text, detour_arrived_at = NULL,
                  group_edit_locks = CASE WHEN detour_arrived_at IS NOT NULL THEN '{}'::jsonb ELSE group_edit_locks END,
                  trip_events = trip_events || jsonb_build_array(jsonb_build_object(
                    'type', $11::text, 'at', clock_timestamp(), 'fromStop', $12::integer,
                    'toStop', COALESCE($7::integer, $12::integer), 'warehouse', COALESCE($8::text, $9::text),
                    'previousWarehouse', COALESCE(detour_warehouse, return_inventory)))
                WHERE service_date = $1::date AND delivery_code = $2 AND driver = $3 AND status = $4
                  AND current_stop IS NOT DISTINCT FROM $5::integer AND return_inventory IS NOT DISTINCT FROM $6::text
                  AND detour_warehouse IS NOT DISTINCT FROM $10::text AND date_trunc('milliseconds', detour_arrived_at) IS NOT DISTINCT FROM $13::timestamptz
                  AND (edit_expires_at IS NULL OR edit_expires_at <= now())
              `, [day, code, driver, summary.status, summary.current_stop, summary.return_inventory,
                customer, changingWarehouse ? warehouse : null, outboundCourse ? warehouse : null, summary.detour_warehouse,
                rerouting ? 'course' : 'resumeDelivery', activeStop.stop_number, summary.detour_arrived_at]);
              if (!result.rowCount) return send(res, 409, 'text/plain', 'This trip has already moved.');
              notifyPlan(day, { type: 'cargo.plan.updated', code, driver, stage: summary.status, warehouseLoadChanged: Boolean(summary.detour_arrived_at) });
              return redirect(res, back);
            }
            if (requested === 'repair' || requested === 'resume') {
              const repair = requested === 'repair';
              if (!(repair ? repairAction : resumeAction) || params.get('stage') !== summary.status ||
                  params.get('stop') !== String(activeStop.stop_number)) {
                return send(res, 409, 'text/plain', 'This trip has already moved or cannot change repair status.');
              }
              const form = await readForm(req);
              const note = (form?.get('repairNote') || '').trim();
              if (note.length > 500) return send(res, 400, 'text/plain', 'The note must be 500 characters or fewer.');
              const changed = await pool.query(`
                WITH transition AS (SELECT clock_timestamp() AS stamp)
                UPDATE cargo_test.deliveries SET
                  status = CASE WHEN $7::boolean THEN 'repair' ELSE repair_resume_status END,
                  repair_resume_status = CASE WHEN $7::boolean THEN status ELSE NULL END,
                  repair_prior_started_at = CASE WHEN $7::boolean THEN
                    COALESCE(stage_started_at, CASE WHEN status = 'departs' THEN departed_at END) ELSE NULL END,
                  stage_started_at = CASE WHEN $7::boolean THEN transition.stamp
                    ELSE COALESCE(repair_prior_started_at + (transition.stamp - stage_started_at), transition.stamp) END,
                  repair_log = CASE WHEN $7::boolean THEN repair_log || jsonb_build_array(jsonb_build_object(
                    'started', transition.stamp, 'note', $6::text, 'by', $3::text, 'stop', $8::integer, 'stage', status))
                    ELSE jsonb_set(repair_log, ARRAY[(jsonb_array_length(repair_log) - 1)::text],
                      (repair_log -> -1) || jsonb_build_object('ended', transition.stamp, 'resumeNote', $6::text)) END
                FROM transition
                WHERE service_date = $1::date AND delivery_code = $2 AND driver = $3 AND status = $4
                  AND current_stop IS NOT DISTINCT FROM $5::integer
                  AND (edit_expires_at IS NULL OR edit_expires_at <= now())
                  AND ($7::boolean OR repair_resume_status IS NOT NULL)
                RETURNING status
              `, [day, code, driver, summary.status, summary.current_stop, note, repair, activeStop.stop_number]);
              if (!changed.rowCount) return send(res, 409, 'text/plain', 'This trip has already moved or cannot change repair status.');
              notifyPlan(day, { type: 'cargo.plan.updated', code, driver, stage: changed.rows[0].status, warehouseLoadChanged: Boolean(summary.detour_arrived_at) });
              return redirect(res, back);
            }
            const skipping = requested === 'skip';
            const action = skipping ? skipAction : nextAction;
            const options = skipping ? skipChoices : choices;
            const target = skipping ? (alternateStops.length ? 'departs' : 'return') : requested;
            if (!action || action[0] !== requested || params.get('stage') !== summary.status ||
                params.get('stop') !== String(activeStop.stop_number)) {
              return send(res, 409, 'text/plain', 'This trip has already moved or cannot change stage.');
            }
            const form = options ? await readForm(req) : null;
            const selection = form?.get('stageChoice');
            if (skipping && form?.get('skipConfirmed') !== '1') return send(res, 400, 'text/plain', 'Confirm the skipped stop before choosing a destination.');
            const skipNote = skipping ? (form?.get('skipNote') || '').trim() : '';
            if (skipNote.length > 500) return send(res, 400, 'text/plain', 'The note must be 500 characters or fewer.');
            if (options && !options.options.some(([value]) => value === selection)) {
              return send(res, 400, 'text/plain', 'Choose a valid ' + options.label.toLowerCase() + '.');
            }
            const destinationStop = target === 'departs'
              ? (selection ? Number(selection) : nextStop.stop_number) : activeStop.stop_number;
            const visited = (target === 'arrived' || skipping)
              ? [...new Set([...completedStops, activeStop.stop_number])] : completedStops;
            const updateStage = db => db.query(
              "WITH transition AS (SELECT clock_timestamp() AS stamp) " +
              "UPDATE cargo_test.deliveries SET status = $4, current_stop = $6, stage_started_at = transition.stamp, " +
              "completed_stops = $8::integer[], return_inventory = COALESCE($9, return_inventory), " +
              "skipped_stops = CASE WHEN $10::integer IS NULL THEN skipped_stops ELSE array_append(skipped_stops, $10) END, " +
              "skipped_stop_notes = CASE WHEN $10::integer IS NULL OR $11::text = '' THEN skipped_stop_notes " +
              "ELSE skipped_stop_notes || jsonb_build_object(($10::integer)::text, $11::text) END, " +
              "departed_at = CASE WHEN $3 = 'plan' THEN COALESCE(departed_at, transition.stamp) ELSE departed_at END, " +
              "trip_events = trip_events || jsonb_build_array(jsonb_build_object(" +
              "'type', CASE WHEN $10::integer IS NOT NULL THEN 'skip' ELSE 'stage' END, 'at', transition.stamp, " +
              "'from', $3::text, 'to', $4::text, 'fromStop', $12::integer, 'toStop', $6::integer, " +
              "'elapsed', EXTRACT(EPOCH FROM transition.stamp - stage_started_at))) FROM transition " +
              "WHERE service_date = $1::date AND delivery_code = $2 AND status = $3 AND driver = $5 " +
              "AND current_stop IS NOT DISTINCT FROM $7::integer AND detour_warehouse IS NULL AND (edit_expires_at IS NULL OR edit_expires_at <= now())",
              [day, code, summary.status, target, driver, destinationStop, summary.current_stop, visited, target === 'return' ? selection : null, skipping ? activeStop.stop_number : null, skipNote, activeStop.stop_number]
            );
            let changed;
            if (skipping) {
              const skipped = await writeGroup(day, code, driver, async db => {
                const result = await updateStage(db);
                if (result.rowCount) {
                  await queueUndeliveredRolls(db, day, code, [activeStop.stop_number],
                    'Customer stop skipped: ' + activeStop.customer_name + (skipNote ? '\n' + skipNote : ''), session.username);
                }
                return result;
              });
              if (skipped.error) return send(res, 409, 'text/plain', skipped.error);
              changed = skipped.result;
            } else if (summary.status === 'plan') {
              const started = await writeGroup(day, code, driver, async db => {
                await db.query("SELECT pg_advisory_xact_lock(hashtextextended('cargo driver departure:' || $1, 0))", [driver]);
                if (await driverHasActiveTrip(driver, db)) return null;
                return updateStage(db);
              });
              if (started.error || !started.result) return send(res, 409, 'text/plain', started.error || activeTripMessage);
              changed = started.result;
            } else if (oneWay && target === 'arrived') {
              const arrival = await writeGroup(day, code, driver, async (db, _locks, delivery) => {
                const result = await updateStage(db);
                const transfer = warehouseTransfer(delivery.origin, activeStop.customer_name);
                if (result.rowCount && transfer) {
                  await completeWarehouseTransfer(db, day, code, activeStop.stop_number, transfer, session.username);
                }
                return result;
              });
              if (arrival.error) return send(res, 409, 'text/plain', arrival.error);
              changed = arrival.result;
            } else {
              changed = await updateStage(pool);
            }
            if (!changed.rowCount) {
              const conflict = await planConflict(day, code, 'This trip has already moved or is being edited.');
              return send(res, 409, 'text/plain', conflict.error);
            }
            notifyPlan(day, { type: 'cargo.plan.updated', code, driver, stage: target });
            return redirect(res, back);
          }
          const startBlocked = Boolean(nextAction && summary.status === 'plan' && await driverHasActiveTrip(driver));
          const fields = pickup ? [
            ['Customer', stops[0]?.customer_name],
            ['Warehouse', summary.origin],
            ['Actual departure', summary.actual_departure ? summary.actual_departure + ' (Bangkok time)' : 'Unrecorded']
          ] : [
            ['Planned departure', summary.planned_departure ? summary.planned_departure + ' (Bangkok time)' : 'Unscheduled'],
            ['Actual departure', summary.actual_departure ? summary.actual_departure + ' (Bangkok time)' : 'Unrecorded'],
            ['Vehicle', summary.vehicle_type],
            ['Driver', summary.driver],
            ...(oneWay ? [] : [['Round', summary.round_number]]),
            ['From', summary.origin],
            ['To', stops.length ? customers.map(stop => stop.customer_code || stop.customer_name).join(', ') : ''],
            ...(driver !== null && customers.length > 1 && ['departs', 'arrived'].includes(summary.status)
              ? [['Current stop', activeStop.customer_name + ' (' + (activeIndex + 1) + ' of ' + customers.length + ')']] : []),
            ['Status', {
              plan: 'Plan', departs: 'Departs', arrived: 'Arrived Waiting',
              repair: 'Repair', return: 'Return', finish: 'Finish Delivery', cancel: 'Cancel'
            }[summary.status]],
            ...(summary.breakdown_at ? [['Cancellation reason', 'Vehicle breakdown'],
              ...(summary.breakdown_note ? [['Breakdown note', summary.breakdown_note]] : [])] : []),
            ...(summary.return_inventory ? [['Return inventory', summary.return_inventory]] : []),
            ...(summary.detour_warehouse ? [['Warehouse detour', summary.detour_warehouse],
              ...(summary.detour_arrived_at ? [['Arrived at warehouse', formatTripTime(summary.detour_arrived_at)]] : [])] : []),
            ...(summary.skipped_stops?.length ? [['Undelivered stops', customers
              .filter(customer => summary.skipped_stops.includes(customer.stop_number)).map(customer => customer.customer_name).join(', ')]] : []),
            ...customers.filter(customer => summary.skipped_stop_notes?.[customer.stop_number])
              .map(customer => [customer.customer_name + ' skip note', summary.skipped_stop_notes[customer.stop_number]]),
            ...(summary.status === 'finish' ? [['Finished at', formatTripTime(summary.stage_started_at)]] : [])
          ];
          function renderStageAction(action, options, disabled = false) {
            if (!action) return '';
            const skipping = action[0] === 'skip';
            const course = action[0] === 'course';
            const repair = ['repair', 'resume'].includes(action[0]);
            const query = new URLSearchParams({ date: day, delivery: code, advance: action[0], stage: summary.status, stop: activeStop.stop_number });
            if (course || ['resumeDelivery', 'warehouseArrival'].includes(action[0])) query.set('detour', summary.detour_warehouse || '');
            if (course && changingWarehouse) query.set('warehouse', summary.return_inventory || '');
            if (['warehousePlan', 'warehouseCancel'].includes(action[0])) query.set('warehouseAt', summary.detour_arrived_at.toISOString());
            const title = options && !skipping && !course ? 'Choose ' + (options.label === 'Customer' ? 'a customer' : 'a return warehouse') : action[2];
            const renderOptions = ({ label, options }, hidden = false) =>
              '<fieldset class="vehicle-stage-options"' + (hidden ? ' hidden disabled' : '') + '><legend>' + escapeHtml(label) + '</legend>' +
              (options.length ? options.map(([value, text, instruction]) =>
                '<label><input type="radio" name="vehicleChoice" required value="' + escapeHtml(value) + '">' +
                '<span>' + escapeHtml(text) + (instruction ? '<small class="vehicle-choice-instruction">' + escapeHtml(instruction) + '</small>' : '') +
                '</span></label>').join('') : '<p>No destinations available.</p>') + '</fieldset>';
            const choiceContent = options?.groups
              ? '<div class="vehicle-course-choices"><div class="vehicle-course-types">' + options.groups.map((group, index) =>
                '<button type="button" data-course-type="' + index + '"' + (group.options.length ? '' : ' disabled') + '>' +
                escapeHtml(group.label) + '</button>').join('') + '</div>' + options.groups.map(group => renderOptions(group, true)).join('') + '</div>'
              : options ? renderOptions(options) : '';
            return '<form method="post" action="' + board + '/delivery?' + escapeHtml(query.toString()) +
              '" class="vehicle-stage-form" data-title="' + escapeHtml(title) + '" data-description="' +
              escapeHtml(options && !skipping && !course ? '' : action[3]) + '" data-confirm="' +
              (skipping ? 'Confirm skip' : escapeHtml(action[1])) + '">' +
              (options ? '<template class="vehicle-stage-choice">' + choiceContent +
                '</template><input type="hidden" name="stageChoice">' : '') +
              (skipping ? '<template class="vehicle-skip-note-template"><label class="vehicle-skip-note">Note <textarea maxlength="500" rows="3"></textarea></label></template>' +
                '<input type="hidden" name="skipNote"><input type="hidden" name="skipConfirmed">' : '') +
              (repair ? '<template class="vehicle-skip-note-template"><label class="vehicle-skip-note">Note <textarea maxlength="500" rows="3"></textarea></label></template>' +
                '<input type="hidden" name="repairNote">' : '') +
              '<button type="submit" class="' + (['repair', 'warehousePlan', 'warehouseCancel'].includes(action[0]) || course ? 'vehicle-secondary-button' :
                'vehicle-start-button' + (skipping ? ' vehicle-skip-button' : '')) + '"' +
              (disabled ? ' disabled' : '') + '>' + escapeHtml(action[1]) + '</button></form>';
          }
          deliveryDetails = '<section class="cargo-note cargo-delivery-stops"><h2>Delivery details</h2>' +
            '<dl class="cargo-delivery-summary">' + fields.map(([label, value]) =>
              '<div><dt>' + label + '</dt><dd>' + escapeHtml(String(value || 'placeholder')) + '</dd></div>'
            ).join('') + '</dl>' + renderStageAction(pickupAction) + renderStageAction(nextAction, choices, startBlocked) + renderStageAction(skipAction, skipChoices) +
            (repairAction ? '<div class="vehicle-secondary-actions">' + renderStageAction(repairAction) +
              renderStageAction(courseAction, courseChoices) + '</div>' : '') + renderStageAction(resumeAction) +
            (atWarehouse ? '<div class="vehicle-secondary-actions">' + renderStageAction(replanAction) + renderStageAction(warehouseCancel) + '</div>' : '') +
            (startBlocked ? '<p role="status">' + activeTripMessage + '</p>' : '') + '</section>' + selector;

          const tripEvents = summary.trip_events || [];
          if (summary.status === 'finish' && !pickup) {
            const stop = selected.stop_number;
            const arrivalIndex = tripEvents.findIndex(event => event.type === 'stage' && event.to === 'arrived' && event.toStop === stop);
            const skippedIndex = tripEvents.findIndex(event => event.type === 'skip' && event.fromStop === stop);
            const arrival = tripEvents[arrivalIndex];
            const skipped = tripEvents[skippedIndex];
            const stopIndex = arrivalIndex >= 0 ? arrivalIndex : skippedIndex;
            const start = stopIndex >= 0 ? tripEvents.slice(0, stopIndex).findLast(event => event.to === 'departs') : null;
            const nextDeparture = arrival ? tripEvents.slice(arrivalIndex + 1)
              .find(event => event.from === 'arrived' && event.fromStop === stop) : null;
            const finish = tripEvents.findLast(event => event.to === 'finish');
            const returnStart = tripEvents.findLast(event => event.to === 'return');
            const timing = [
              ['Driving started', formatTripTime(start?.at)],
              [skipped || summary.skipped_stops?.includes(stop) ? 'Skipped at' : 'Arrived', formatTripTime((arrival || skipped)?.at)],
              ['Driving time', formatTripDuration((arrival || skipped)?.elapsed)],
              ['Left customer', formatTripTime(nextDeparture?.at)],
              ['Time at customer', formatTripDuration(nextDeparture?.elapsed)],
              ...(returnStart?.fromStop === stop ? [
                ['Return started', formatTripTime(returnStart.at)],
                ['Return driving time', formatTripDuration(finish?.elapsed)]
              ] : [])
            ];
            deliveryDetails += '<section class="cargo-note cargo-delivery-stops"><h2>Timing for ' + escapeHtml(selected.customer_name) +
              '</h2><dl class="cargo-delivery-summary">' + timing.map(([label, value]) =>
                '<div><dt>' + label + '</dt><dd>' + escapeHtml(value) + '</dd></div>').join('') + '</dl></section>';
          }
          const courseHistory = tripEvents.filter(event => ['course', 'resumeDelivery', 'warehouseArrival', 'replan'].includes(event.type) &&
            (summary.status !== 'finish' || event.fromStop === selected.stop_number || event.toStop === selected.stop_number));
          if (courseHistory.length) {
            deliveryDetails += '<section class="cargo-note"><h2>Course changes</h2><ul>' + courseHistory.map(event => {
              const from = customers.find(customer => customer.stop_number === event.fromStop)?.customer_name || 'Unknown stop';
              const to = customers.find(customer => customer.stop_number === event.toStop)?.customer_name || 'Unknown stop';
              const action = event.type === 'resumeDelivery' ? 'Resumed delivery to ' + to
                : event.type === 'warehouseArrival' ? 'Arrived at ' + event.warehouse
                : event.type === 'replan' ? 'Returned to Plan at ' + event.warehouse
                : 'Changed course from ' + (event.previousWarehouse || from) + ' to ' + (event.warehouse || to);
              return '<li>' + escapeHtml(action) + '<time class="cargo-history-time">' + escapeHtml(formatTripTime(event.at)) + '</time></li>';
            }).join('') + '</ul></section>';
          }
          const repairs = (summary.repair_log || []).filter(repair =>
            summary.status !== 'finish' || !repair.stop || repair.stop === selected.stop_number);
          if (repairs.length) {
            deliveryDetails += '<section class="cargo-note cargo-trip-instructions"><h2>Repair history</h2><ul>' +
              repairs.map(repair => {
                const duration = repair.ended ? Math.floor((Date.parse(repair.ended) - Date.parse(repair.started)) / 1000) : null;
                const elapsed = duration === null ? 'In progress' : formatTripDuration(duration);
                return '<li><strong>' + elapsed + '</strong> &middot; ' + escapeHtml(repair.by) + '<time class="cargo-history-time">' + escapeHtml(formatTripTime(repair.started)) + '</time>' +
                  (repair.note ? '<p>' + escapeHtml(repair.note) + '</p>' : '') +
                  (repair.resumeNote ? '<p>' + escapeHtml(repair.resumeNote) + '</p>' : '') + '</li>';
              }).join('') + '</ul></section>';
          }
          const groups = await itemGroups(day, code, selected.stop_number, rows);
          const barcodeCounts = new Map();
          let totalBarcodes = 0;
          for (const row of rows) {
            if (row.mainline_id === null || row.stop_number !== selected.stop_number || !row.barcode?.trim()) continue;
            barcodeCounts.set(row.item_group_id, (barcodeCounts.get(row.item_group_id) ?? 0) + 1);
            totalBarcodes++;
          }
          const focusRoll = Number(params.get('focusRoll'));
          const focusedRoll = focusRoll > 0 ? rows.find(row => row.mainline_id === focusRoll &&
            row.stop_number === selected.stop_number && !row.released_at) : undefined;
          const { instructions, remarks, usual } = instructionItems(summary, selected);
          const checkUrl = '/vehicle/delivery?' + new URLSearchParams({
            date: day, delivery: code, customer: selected.stop_number, instructionAck: '1'
          });
          const instructionText = item => driver === null ? '<p>' + escapeHtml(item.text) + '</p>'
            : '<label class="cargo-instruction-check"><input type="checkbox" data-instruction-key="' + item.key +
              '" data-instruction-url="' + escapeHtml(checkUrl) + '"' +
              (summary.instruction_checks[item.key] ? ' checked' : '') + (canWrite ? '' : ' disabled') +
              '><span>' + escapeHtml(item.text) + '</span></label><small class="cargo-instruction-status" role="status"></small>';
          if (instructions.length) {
            deliveryDetails = '<section class="cargo-note cargo-trip-instructions"><h2>Driver instructions</h2>' +
              instructions.map(item => '<h3>' + escapeHtml(item.label) + '</h3>' + instructionText(item)).join('') +
              '</section>' + deliveryDetails;
          }
          const canAddRemark = !pickup && driver === null && canChangeCargo && !completedStops.includes(selected.stop_number) && stops.some(stop => stop.stop_number === selected.stop_number);
          if (canAddRemark || usual.length || remarks.length) {
            const action = '/cargo/delivery?' + new URLSearchParams({
              date: day, delivery: code, customer: selected.stop_number, remark: '1'
            });
            deliveryDetails += '<section class="cargo-note cargo-returns cargo-trip-instructions" id="cargo-special-remarks">' +
              '<h2>Remarks for ' + escapeHtml(selected.customer_name) + '</h2>' +
              (canAddRemark ? renderAddPanel('Add special remark', '<form method="post" data-verify-write action="' + escapeHtml(action) + '">' +
                '<label>Note <textarea name="note" rows="3" maxlength="500" required></textarea></label>' +
                '<button type="submit">Save remark</button></form>') : '') +
              (usual.length || remarks.length ? '<ul>' +
                usual.map(item => '<li>' + instructionText(item) + '<small>(Usual remark)' +
                  (item.by ? ' &middot; ' + escapeHtml(item.by) : '') + '</small></li>').join('') +
                remarks.map(item => '<li>' + instructionText(item) + '<small>' +
                  escapeHtml(item.by) + '</small></li>').join('') + '</ul>' : '') + '</section>';
          }
          const tags = await returns.findTags(day, code);
          deliveryDetails += returns.render({
            tags: driver === null ? tags : tags.filter(tag => tag.stop_number === selected.stop_number),
            day, code, stop: selected.stop_number, board,
            groups: new Set(rows.filter(row => row.mainline_id !== null && !row.released_at &&
              row.stop_number === selected.stop_number).map(row => row.item_group_id)),
            canReport: canWrite && driver !== null && summary.status === 'arrived' && selected.stop_number === activeStop.stop_number,
            canReceive: canWrite && driver === null && (['return', 'finish'].includes(summary.status) || (summary.status === 'cancel' && summary.cancelled_cargo_receivable)),
            error: (params.get('returnError') || '').slice(0, 500)
          });
          const groupListUrl = board + '/delivery?' + new URLSearchParams({
            date: day, delivery: code, customer: selected.stop_number
          });
          const addGroupUrl = groupListUrl + '&addGroup=1';
          const editableItems = cargoItemsEditable(summary, selected.stop_number);
          const canChangeItems = canWrite && editableItems;
          const override = editableItems && await canDeleteGroupFromList(session);
          content = ((canChangeItems || override) ? '<div class="cargo-group-actions">' + (canChangeItems ? addGroupForm(addGroupUrl) : '') +
            (override ? '<button type="button" id="cargo-group-delete-mode" aria-pressed="false">Delete item group</button>' : '') + '</div>' : '') +
            '<div id="cargo-item-groups" data-list-url="' + escapeHtml(groupListUrl) + '">' +
            '<p class="source cargo-group-total">Total barcodes: ' + totalBarcodes.toLocaleString() + '</p>' +
            (groups.size ? Array.from(groups, groupId => {
            const query = new URLSearchParams({ date: day, delivery: code, customer: selected.stop_number, group: groupId ?? '' });
            const count = barcodeCounts.get(groupId) ?? 0;
            const highlight = focusedRoll && focusedRoll.item_group_id === groupId ? ' id="cargo-jumped-group"' : '';
            return '<a class="cargo-item-group"' + highlight + ' href="' + board + '/delivery?' + escapeHtml(query.toString()) + '">' +
              '<span>' + escapeHtml(groupId ?? 'placeholder') + '</span>' +
              '<span class="cargo-group-barcode-count">' + count.toLocaleString() + (count === 1 ? ' barcode' : ' barcodes') + '</span></a>' +
              (override && groupId !== null
                ? '<form method="post" class="cargo-group-list-delete" action="' + board + '/delivery?' + escapeHtml(query.toString()) +
                  '&amp;deleteFromList=1" hidden><input type="hidden" name="deleteGroup" value="1"><input type="hidden" name="fromList" value="1">' +
                  '</form>' : '');
          }).join('') : '<p>placeholder</p>') + '</div>';
        }
      } catch (error) {
        console.error('Cargo delivery request failed:', error.code || error.name);
        status = 503;
        content = '<p>Delivery barcodes are temporarily unavailable.</p>';
      }
    }
    const html = withUsername(deliveryPage, session).replace(/{{(back|backLabel|heading|date|sectionTitle|rolls|details)}}/g, (_, key) => ({
      back: escapeHtml(back), backLabel: board === '/vehicle' ? 'Back to Your Vehicle' : 'Back to Cargo', sectionTitle: 'Item group IDs', heading: escapeHtml(heading), date: validDate ? day : '', rolls: content, details: deliveryDetails
    })[key]);
    return send(res, status, 'text/html', html);
  }

  async function getCargo(res, session, route, params) {
    if (!session) return send(res, 401, 'application/json', '{"error":"Sign in to view Cargo."}');
    if (!canUseCargo(session)) return send(res, 403, 'application/json', '{"error":"Cargo is available to members."}');
    const day = params.get('date') || '';
    if (!isCalendarDate(day)) return send(res, 400, 'application/json', '{"error":"Choose a valid delivery date."}');
    const driver = route === '/api/vehicle' ? session.username : null;
    try {
      if (!pool) throw new Error('Missing database connection');
      if (route === '/api/cargo/rolls') {
        const code = params.get('delivery') || '';
        if (!code.trim() || code.length > 120) return send(res, 400, 'application/json', '{"error":"Choose a valid delivery."}');
        const { rows } = await cargoRolls(day, code, driver);
        if (!rows.length) return send(res, 404, 'application/json', '{"error":"Delivery not found for this date."}');
        if (rows[0].editing_user) return send(res, 423, 'application/json', JSON.stringify({ error: rows[0].editing_user + ' is editing this plan.' }));
        const barcodes = rows.flatMap(row => row.barcode === null ? [] : [row.barcode]);
        return send(res, 200, 'application/json', JSON.stringify({ barcodes }));
      }
      const { rows } = await cargoDeliveries(day, driver);
      return send(res, 200, 'application/json', JSON.stringify({ deliveries: rows }));
    } catch (error) {
      console.error('Cargo request failed:', error.code || error.name);
      return send(res, 503, 'application/json', '{"error":"Cargo deliveries are temporarily unavailable."}');
    }
  }

  async function ownsVehicleDelivery(session, params) {
    const day = params.get('date') || '';
    const code = params.get('delivery') || '';
    if (!pool || !isCalendarDate(day) || !code.trim() || code.length > 120) return false;
    const result = await pool.query(
      'SELECT 1 FROM cargo_test.deliveries WHERE service_date = $1::date AND delivery_code = $2 AND driver = $3',
      [day, code, session.username]
    );
    return result.rowCount > 0;
  }

  async function uploadCargoWorkbook(req, res, params) {
    const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
    if (req.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Forbidden' });
    const session = getSession(req);
    if (!session) return json(401, { error: 'Sign in to upload a workbook.' });
    if (!canUseCargo(session)) return json(403, { error: 'Cargo is available to members.' });

    const filename = (params.get('filename') || '').trim();
    const extension = filename.match(/\.(xls|xlsx)$/i)?.[1].toLowerCase();
    if (!extension || filename.length > 255 || /[\u0000-\u001f\u007f/\\]/.test(filename)) {
      return json(400, { error: 'Choose an .xls or .xlsx workbook.' });
    }
    if (req.headers['content-type'] !== 'application/octet-stream') {
      return json(415, { error: 'Upload the workbook using the file picker.' });
    }
    const limit = 10 * 1024 * 1024;
    if (Number(req.headers['content-length']) > limit) return json(413, { error: 'The workbook exceeds 10 MB.' });
    const workbook = await readBody(req, limit);
    if (workbook === null) return json(413, { error: 'The workbook exceeds 10 MB.' });
    const signature = extension === 'xls' ? 'd0cf11e0a1b11ae1' : '504b0304';
    if (!workbook.subarray(0, signature.length / 2).equals(Buffer.from(signature, 'hex'))) {
      return json(400, { error: 'The file does not match the selected Excel format.' });
    }
    if (!pool) return json(503, { error: 'Workbook storage is unavailable.' });

    try {
      const { rows: [upload] } = await pool.query(
        'INSERT INTO cargo_test.plan_workbook_uploads (filename, uploaded_by, workbook) VALUES ($1, $2, $3) RETURNING id',
        [filename, session.username, workbook]
      );
      return json(201, { id: upload.id, filename });
    } catch (error) {
      console.error('Cargo workbook upload failed:', error.code || error.name);
      return json(503, { error: 'The workbook could not be saved. Try again.' });
    }
  }

  async function completeWarehouseTransfer(db, day, code, stop, transfer, username) {
    await db.query(`
      WITH arrived AS (
        UPDATE cargo_test.delivery_rolls AS r
        SET transferred_at = now(), released_at = now(),
            transfer_origin = COALESCE(r.transfer_origin, m.inventory::text)
        FROM mainline AS m
        WHERE r.service_date = $1::date AND r.delivery_code = $2
          AND COALESCE(r.stop_number, 1) = $3 AND r.released_at IS NULL AND m.id = r.mainline_id
          AND ((r.transfer_origin = ANY($4::text[]) AND m.inventory = 'moving')
            OR (r.transfer_origin IS NULL AND btrim(m.inventory::text) = ANY($4::text[])))
        RETURNING r.mainline_id
      )
      UPDATE mainline AS m SET inventory = $5, destination = NULL, whodid = $6, stock_on_hand = TRUE
      FROM arrived WHERE m.id = arrived.mainline_id
    `, [day, code, stop, transfer.sourceValues, transfer.destination, username]);
  }

  async function cancelDelivery(db, day, code, username, delivery) {
    const receiving = Boolean(delivery.departed_at || delivery.detour_arrived_at ||
      delivery.trip_events.some(event => event.type === 'replan'));
    await db.query(`
      UPDATE cargo_test.deliveries SET status = 'cancel', cancelled_by = $3, detour_warehouse = NULL,
        detour_arrived_at = NULL, edit_token = NULL, edit_by = NULL, edit_expires_at = NULL, group_edit_locks = '{}'::jsonb,
        trip_events = CASE WHEN $4::boolean THEN trip_events || jsonb_build_array(jsonb_build_object(
          'type', 'cancelRemaining', 'at', clock_timestamp(), 'by', $3::text)) ELSE trip_events END
      WHERE service_date = $1::date AND delivery_code = $2
    `, [day, code, username, receiving]);
    if (!receiving) {
      await db.query(`
        WITH released AS (
          UPDATE cargo_test.delivery_rolls
          SET released_at = now()
          WHERE service_date = $1::date AND delivery_code = $2 AND released_at IS NULL
          RETURNING mainline_id, transfer_origin
        )
        UPDATE mainline AS m
        SET inventory = CASE WHEN m.inventory = 'moving' THEN COALESCE(released.transfer_origin, m.inventory) ELSE m.inventory END,
            destination = NULL
        FROM released WHERE m.id = released.mainline_id
          AND NOT EXISTS (
            SELECT 1 FROM cargo_test.delivery_rolls AS r
            WHERE r.mainline_id = m.id AND r.released_at IS NULL
              AND (r.service_date, r.delivery_code) <> ($1::date, $2)
          )
      `, [day, code]);
      return false;
    }
    const { rows } = await db.query(`
      SELECT stop_number FROM cargo_test.delivery_customers
      WHERE service_date = $1::date AND delivery_code = $2 AND NOT (stop_number = ANY($3::integer[]))
    `, [day, code, delivery.completed_stops || []]);
    await queueUndeliveredRolls(db, day, code, rows.map(row => row.stop_number), 'Remaining delivery cancelled', username);
    return true;
  }

  async function cancelCargoPlan(req, res) {
    const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
    if (req.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Forbidden' });
    const session = getSession(req);
    if (!session) return json(401, { error: 'Sign in to cancel a plan.' });
    if (!canUseCargo(session)) return json(403, { error: 'Cargo is available to members.' });

    const form = await readForm(req);
    const day = form?.get('date') || '';
    const code = form?.get('delivery') || '';
    if (!isCalendarDate(day) || !code.trim() || code.length > 120) {
      return json(400, { error: 'Choose a valid planned delivery.' });
    }
    try {
      const result = await writeGroup(day, code, null, async (db, _locks, delivery) => {
        const receiving = await cancelDelivery(db, day, code, session.username, delivery);
        return { driver: delivery.driver, receiving };
      }, true);
      if (!result.result) return json(409, await planConflict(day, code));
      const { driver, receiving } = result.result;
      notifyPlan(day, { type: 'cargo.plan.cancelled', code, by: session.username, driver, receiving });
      return json(200, { status: 'cancel' });
    } catch (error) {
      console.error('Cargo cancellation failed:', error.code || error.name);
      return json(503, { error: 'The delivery could not be cancelled. Try again.' });
    }
  }

  async function verifyCargoExport(req, res) {
    const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
    if (req.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Forbidden' });
    const session = getSession(req);
    if (!session) return json(401, { error: 'Sign in to export a delivery.' });
    try {
      if (await editorLevel(session) === null) return json(403, { error: 'Export requires level 0 or 1.' });
      const form = await readForm(req);
      const day = form?.get('date') || '';
      const code = form?.get('delivery') || '';
      if (!isCalendarDate(day) || !code.trim() || code.length > 120) {
        return json(400, { error: 'Choose a valid finished delivery.' });
      }
      const result = await pool.query(
        'SELECT EXISTS (SELECT 1 ' + pendingReturns + ') AS has_pending_returns ' +
        "FROM cargo_test.deliveries d WHERE service_date = $1::date AND delivery_code = $2 AND status = 'finish'",
        [day, code]
      );
      if (!result.rowCount) return json(409, { error: 'Only finished deliveries can be exported.' });
      if (result.rows[0].has_pending_returns) return json(409, { error: 'Receive all returns before exporting this delivery.', pendingReturns: true });
      return json(200, { ready: true });
    } catch (error) {
      console.error('Cargo export verification failed:', error.code || error.name);
      return json(503, { error: 'Could not verify the export. Try again.' });
    }
  }

  async function getCargoDrivers(res, session) {
    const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
    if (!session) return json(401, { error: 'Sign in to view drivers.' });
    if (!canUseCargo(session)) return json(403, { error: 'Cargo is available to members.' });
    try {
      const unrestricted = await canAssignAnyDriver(session);
      const { rows } = await pool.query(
        "SELECT u.userid AS username, u.inventory::text AS inventory, to_jsonb(u)->>'vehicle' AS vehicle FROM users u " +
        'WHERE ($1::boolean OR ' + driverRole + ') AND length(btrim(u.userid)) BETWEEN 1 AND 80 ORDER BY username', [unrestricted]
      );
      const drivers = rows.map(({ username, inventory, vehicle }) => {
        let saved = { vehicle };
        if (vehicle?.trim().startsWith('{')) {
          try { saved = JSON.parse(vehicle); } catch { saved = {}; }
        }
        const defaults = {};
        for (const [field, value] of Object.entries({ origin: inventory, destination: saved?.destination, vehicle: saved?.vehicle })) {
          if (typeof value === 'string' && value.trim() && value.length <= 80) defaults[field] = value.trim();
        }
        return { username, defaults };
      });
      return json(200, { drivers });
    } catch (error) {
      console.error('Cargo driver lookup failed:', error.code || error.name);
      return json(503, { error: 'Could not load drivers. Reopen the form to try again.' });
    }
  }

  async function getTransferPreset(res, session) {
    const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body));
    if (!session) return json(401, { error: 'Sign in to use the transfer preset.' });
    if (!canUseCargo(session)) return json(403, { error: 'Cargo is available to members.' });
    try {
      const { rows } = await pool.query('SELECT inventory::text AS inventory FROM users WHERE userid = $1 LIMIT 2', [session.username]);
      const inventory = rows.length === 1 ? rows[0].inventory?.trim() : '';
      const from = warehouseIndex(inventory);
      if (from >= 0) return json(200, { origin: String(from), customer: String(1 - from) });
      return json(409, { error: 'There is no transfer preset for your inventory yet.' });
    } catch (error) {
      console.error('Cargo transfer preset failed:', error.code || error.name);
      return json(503, { error: 'Could not load the transfer preset.' });
    }
  }

  return { createCargoDelivery, getCargo, showCargoDelivery, ownsVehicleDelivery, uploadCargoWorkbook, cancelCargoPlan, getTransferPreset, verifyCargoExport, getCargoCustomer, getCargoDrivers, changePlanLock, canDeleteGroupFromList };
};
