const { createHash } = require('node:crypto');
const { readSheet } = require('read-excel-file/node');

const maxWorkbookBytes = 10 * 1024 * 1024;

function calendarDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !value.startsWith('0000-') && new Date(value).toJSON()?.slice(0, 10) === value;
}

const removedColumns = /^(?:no\.?|unit price(?:\s*\(.*\))?|request(?:ed)?(?: delivery)? date|order date)$/i;

function cleanOrderCells(cells) {
  return cells.filter(([header]) => !removedColumns.test(header)).map(([header, value]) =>
    [header, /^customer name$/i.test(header) ? '' : value]);
}

function orderKey(day, cells, occurrences) {
  const identity = JSON.stringify([day, cells.filter(([header]) => !/^(?:no\.?|customer name)$/i.test(header))]);
  const occurrence = (occurrences.get(identity) ?? 0) + 1;
  occurrences.set(identity, occurrence);
  return 'v2:' + createHash('sha256').update(JSON.stringify([identity, occurrence])).digest('hex');
}

function orderCodeCandidates(order) {
  return [7, 8].flatMap(serialLength => {
    const code = order.slice(0, -serialLength);
    const serial = order.slice(-serialLength);
    return /^[A-Z0-9]{3,5}$/.test(code) && /[A-Z]/.test(code) && /^\d+$/.test(serial)
      ? [{ code, serialLength }] : [];
  });
}

function showOrderCustomer(cells, directory) {
  const order = (cells.find(([header]) => /^so number$/i.test(header))?.[1] || '').toUpperCase();
  const candidates = orderCodeCandidates(order).map(candidate => candidate.code);
  if (!candidates.length) {
    const prefix = order.match(/^[A-Z0-9]{3,5}/)?.[0] || '';
    for (let length = prefix.length; length >= 3; length--) candidates.push(prefix.slice(0, length));
  }
  const name = directory.get(candidates.find(code => directory.has(code))) || '';
  return cells.map(([header, value]) => [header, /^customer name$/i.test(header) ? name : value]);
}

async function learnSalesOrderCustomers(db, customerRows) {
  if (!customerRows.length) return 0;
  const { rows } = await db.query(`
    SELECT DISTINCT upper(btrim(code)) AS code FROM public.customercode WHERE code IS NOT NULL
  `);
  const knownCodes = new Set(rows.map(row => row.code));
  const listings = customerRows.map(({ order, name }) => ({ length: order.length, name, candidates: orderCodeCandidates(order) }));
  const knownLengths = new Set(listings.flatMap(({ candidates }) => {
    const known = candidates.filter(candidate => knownCodes.has(candidate.code));
    return known.length === 1 ? [known[0].serialLength] : [];
  }));
  const usualLength = knownLengths.size === 1 ? [...knownLengths][0] : 8;
  const newCustomers = new Map();
  for (const { length, name, candidates } of listings) {
    if (!name || !candidates.length || candidates.some(candidate => knownCodes.has(candidate.code))) continue;
    const preferredLength = length === 10 || length === 11 ? 7 : usualLength;
    const { code } = candidates.find(candidate => candidate.serialLength === preferredLength) || candidates[0];
    if (!newCustomers.has(code)) newCustomers.set(code, new Set());
    newCustomers.get(code).add(name);
  }
  const entries = [...newCustomers].flatMap(([code, names]) => names.size === 1 ? [{ code, name: [...names][0] }] : []);
  if (!entries.length) return 0;
  const result = await db.query(`
    INSERT INTO public.customercode (code, decode)
    SELECT item.code, item.name FROM jsonb_to_recordset($1::jsonb) AS item(code text, name text)
    WHERE NOT EXISTS (SELECT 1 FROM public.customercode c WHERE upper(btrim(c.code)) = item.code)
    ON CONFLICT (code) DO NOTHING
  `, [JSON.stringify(entries)]);
  return result.rowCount;
}

async function migrateSalesOrderRows(db) {
  const legacy = await db.query(`
    SELECT id, request_date::text AS day, cells FROM public.sales_order_rows
    WHERE key NOT LIKE 'v2:%' ORDER BY id
  `);
  if (!legacy.rowCount) return 0;
  const { rows } = await db.query(`
    SELECT key FROM public.sales_order_rows WHERE key LIKE 'v2:%'
  `);
  const existingKeys = new Set(rows.map(row => row.key));
  const occurrences = new Map();
  const updates = legacy.rows.map(row => {
    const cells = cleanOrderCells(row.cells);
    let key = orderKey(row.day, cells, occurrences);
    while (existingKeys.has(key)) key = orderKey(row.day, cells, occurrences);
    return { id: row.id, key, cells };
  });
  const result = await db.query(`
    UPDATE public.sales_order_rows AS orders SET key = item.key, cells = item.cells
    FROM jsonb_to_recordset($1::jsonb) AS item(id bigint, key text, cells jsonb)
    WHERE orders.id = item.id
  `, [JSON.stringify(updates)]);
  return result.rowCount;
}

async function parseSalesOrders(workbook) {
  const rows = await readSheet(workbook);
  const headers = rows[0]?.map(value => String(value ?? '').trim());
  if (headers?.[2]?.toLowerCase() !== 'so number' || headers[15]?.toLowerCase() !== 'request delivery date') {
    throw new Error('Expected SO Number in column C and Request Delivery Date in column P.');
  }
  if (rows.length > 10001 || headers.length > 64) {
    throw new Error('The workbook exceeds 10,000 rows or 64 columns.');
  }

  const columns = headers.map((header, index) => header || 'Column ' + (index + 1));
  if (new Set(columns).size !== columns.length) throw new Error('The workbook has duplicate column names.');
  const occurrences = new Map();
  const orders = [];
  const customerRows = [];
  const customerColumn = columns.findIndex(header => /^customer name$/i.test(header));
  for (const [index, row] of rows.entries()) {
    if (index === 0 || row.every(cell => cell == null || String(cell).trim() === '')) continue;
    const values = columns.map((_, column) => {
      const cell = row[column];
      return cell instanceof Date ? cell.toISOString().slice(0, 10) : String(cell ?? '').trim();
    });
    const requestDate = values[15];
    if (!values[2] || !calendarDate(requestDate)) {
      throw new Error('Excel row ' + (index + 1) + ' needs an SO Number and a valid Request Delivery Date.');
    }

    const cells = cleanOrderCells(columns.map((header, column) => [header, values[column]]));
    if (values[customerColumn]) customerRows.push({ order: values[2].toUpperCase(), name: values[customerColumn] });
    const key = orderKey(requestDate, cells, occurrences);
    orders.push({ key, request_date: requestDate, cells });
  }
  if (!orders.length) throw new Error('The workbook has no sales order rows.');
  return { orders, customerRows };
}

function createSalesOrderRoutes({ pool, send, readBody, canUseCargo, operationalLevel, canWriteOperations }) {
  const json = (res, status, body) => send(res, status, 'application/json', JSON.stringify(body));

  return async function salesOrders(req, res, session, params) {
    if (!session) return json(res, 401, { error: 'Sign in to view Sales Orders.' });
    if (!canUseCargo(session)) return json(res, 403, { error: 'Sales Orders is available to members.' });
    if (!pool) return json(res, 503, { error: 'Sales Orders storage is unavailable.' });
    if (req.method === 'GET') {
      const date = params.get('date');
      if (date !== null && !calendarDate(date)) return json(res, 400, { error: 'Choose a valid request date.' });
      try {
        const { rows } = await pool.query(
          'SELECT request_date::text AS day, cells FROM public.sales_order_rows ' +
          'WHERE request_date = COALESCE($1::date, (SELECT max(request_date) FROM public.sales_order_rows)) ORDER BY id',
          [date]
        );
        if (!rows.length) return json(res, 200, { date, rows: [] });
        const { rows: customers } = await pool.query(`
          SELECT upper(btrim(code)) AS code, min(btrim(decode)) AS name
          FROM public.customercode WHERE btrim(code) ~ '^[A-Za-z0-9]{3,5}$' AND NULLIF(btrim(decode), '') IS NOT NULL
          GROUP BY upper(btrim(code)) HAVING count(DISTINCT btrim(decode)) = 1
        `);
        const directory = new Map(customers.map(customer => [customer.code, customer.name]));
        return json(res, 200, {
          date: rows[0].day,
          rows: rows.map(row => showOrderCustomer(cleanOrderCells(row.cells), directory))
        });
      } catch (error) {
        if (error.code === '42P01') return json(res, 200, { date, rows: [] });
        console.error('Sales Orders query failed:', error.code || error.name);
        return json(res, 503, { error: 'Could not load sales orders from the database.' });
      }
    }
    if (!canWriteOperations(await operationalLevel(session))) {
      return json(res, 403, { error: 'Importing sales orders requires level 0, 1, or 2.' });
    }
    if (!/\.xlsx$/i.test(params.get('filename') ?? '') ||
        req.headers['content-type'] !== 'application/octet-stream') {
      return json(res, 400, { error: 'Choose a Sales Order .xlsx workbook.' });
    }
    if (Number(req.headers['content-length']) > maxWorkbookBytes) {
      return json(res, 413, { error: 'The workbook exceeds 10 MB.' });
    }
    const workbook = await readBody(req, maxWorkbookBytes);
    if (!workbook) return json(res, 413, { error: 'The workbook exceeds 10 MB.' });
    let parsed;
    try {
      parsed = await parseSalesOrders(workbook);
    } catch (error) {
      return json(res, 400, { error: error.message.startsWith('Excel row ') || /^(Expected SO|The workbook)/.test(error.message)
        ? error.message : 'This file could not be read as a Sales Order workbook.' });
    }

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT pg_advisory_xact_lock(hashtext('metacargo.sales_order_rows'))");
      await db.query(`
        CREATE TABLE IF NOT EXISTS public.sales_order_rows (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          key text NOT NULL UNIQUE,
          request_date date NOT NULL,
          cells jsonb NOT NULL
        )
      `);
      await db.query('CREATE INDEX IF NOT EXISTS sales_order_rows_date_id ON public.sales_order_rows (request_date, id)');
      const { orders, customerRows } = parsed;
      const customersAdded = await learnSalesOrderCustomers(db, customerRows);
      await migrateSalesOrderRows(db);
      const result = await db.query(`
        INSERT INTO public.sales_order_rows (key, request_date, cells)
        SELECT key, request_date, cells
        FROM jsonb_to_recordset($1::jsonb) AS item(key text, request_date date, cells jsonb)
        ON CONFLICT (key) DO NOTHING
      `, [JSON.stringify(orders)]);
      await db.query('COMMIT');
      return json(res, 200, {
        added: result.rowCount,
        skipped: orders.length - result.rowCount,
        customersAdded,
        dates: [...new Set(orders.map(order => order.request_date))].sort()
      });
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      console.error('Sales Orders import failed:', error.code || error.name);
      return json(res, 503, { error: 'Could not save the Sales Order workbook to the database.' });
    } finally {
      db.release();
    }
  };
}

module.exports = { createSalesOrderRoutes, parseSalesOrders, migrateSalesOrderRows, learnSalesOrderCustomers };
