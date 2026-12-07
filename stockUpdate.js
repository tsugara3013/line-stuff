const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Client } = require('pg');

const origin = 'https://siamnomura.codex.co.th';
const timeZone = 'Asia/Bangkok';
const dayMs = 24 * 60 * 60 * 1000;
const bangkokOffsetMs = 7 * 60 * 60 * 1000;
const scheduleOffsetMs = 23 * 60 * 60 * 1000 - bangkokOffsetMs;
const lockKey = 3601723;
const reportOrigin = 'https://siamnomura-server.codex.co.th';
const reportPath = '/api/report/stock_on_hand/class_a';
const stockPageTimeout = 60000;
const chonburiInventory = 'ชลบุรี';
const inventorySource = readFileSync(join(__dirname, 'mainline.sql'), 'utf8').trim();

class StockImportError extends Error {}
class StockSessionExpired extends StockImportError {}
let pending = Promise.resolve();

function bangkokDate(now = Date.now()) {
    return new Date(now + bangkokOffsetMs).toISOString().slice(0, 10);
}

function nextDate(date) {
    return new Date(Date.parse(date) + dayMs).toISOString().slice(0, 10);
}

async function selectDate(page, picker, date, today) {
    const dropdown = page.locator('.ant-picker-dropdown:visible').first();
    await picker.click();

    if (date === today) {
        await dropdown.locator('.ant-picker-today-btn').click();
        return;
    }

    const firstDay = dropdown.locator('.ant-picker-cell-in-view[title]').first();
    await firstDay.waitFor({ state: 'visible' });
    const firstDate = await firstDay.getAttribute('title');
    const currentMonth = firstDate.slice(0, 7);

    const [year, month] = date.split('-').map(Number);
    const [shownYear, shownMonth] = currentMonth.split('-').map(Number);
    const months = (year - shownYear) * 12 + month - shownMonth;
    const direction = months < 0 ? 'prev' : 'next';
    for (let i = 0; i < Math.abs(months); i++) {
        await dropdown.locator('.ant-picker-header-' + direction + '-btn').click();
    }

    await dropdown.locator('.ant-picker-cell-in-view[title="' + date + '"]').click();
}

async function openStockPage(page) {
    page.setDefaultTimeout(stockPageTimeout);
    await page.goto(origin + '/signin', { waitUntil: 'domcontentloaded' });
    await page.locator('input').nth(0).fill(process.env.NUDSARA);
    await page.locator('input').nth(1).fill(process.env.NUDSARA_PASSWORD);
    await page.locator('input').nth(1).press('Enter');
    await page.locator('.system-version-panel__sectionTitle').first()
        .waitFor({ state: 'visible' });
}

async function logoutStockPage(page) {
    const logout = page.getByText(/^(?:logout|log out|sign out|ออกจากระบบ)$/i);
    await logout.click({ timeout: 5000 });
    await page.waitForURL(url => url.origin === origin && url.pathname === '/signin', { timeout: 5000 });
}

function isStockSignIn(url) {
    return url.origin === origin && url.pathname === '/signin';
}

async function withStockSession(page, action) {
    if (isStockSignIn(new URL(page.url()))) throw new StockSessionExpired('Stock site session expired.');
    let onNavigation;
    const expired = new Promise((_, reject) => {
        onNavigation = frame => {
            if (frame === page.mainFrame() && isStockSignIn(new URL(frame.url()))) {
                reject(new StockSessionExpired('Stock site session expired.'));
            }
        };
        page.on('framenavigated', onNavigation);
    });
    try {
        return await Promise.race([expired, action()]);
    } finally {
        page.off('framenavigated', onNavigation);
    }
}

async function waitForReport(page, offset, date, action) {
    const [response] = await Promise.all([
        page.waitForResponse(response => {
            const url = new URL(response.url());
            const search = url.searchParams.get('search');
            return (url.origin === origin || url.origin === reportOrigin) && url.pathname === reportPath &&
                url.searchParams.get('offSet') === String(offset) &&
                (date ? search?.includes(date) : !search);
        }),
        action()
    ]);

    if (response.status() === 401) throw new StockSessionExpired('Stock site session expired.');
    if (!response.ok()) throw new Error('Stock report returned HTTP ' + response.status());
    const report = await response.json();
    if (report.success === false) throw new Error('Stock report rejected the request.');

    await page.locator('.ant-spin-spinning:visible').first().waitFor({ state: 'hidden' });
    const pageSize = Number(new URL(response.url()).searchParams.get('limit'));
    const total = Number(report.limit);
    if (!Number.isInteger(pageSize) || pageSize < 1 || report.limit == null || !Number.isInteger(total) || total < 0) {
        throw new Error('Stock report returned invalid pagination.');
    }
    if (!Array.isArray(report.data)) throw new Error('Stock report did not return a row list.');
    return { pageSize, total, rows: report.data };
}

async function openReport(page) {
    await waitForReport(page, 0, null, () =>
        page.goto(origin + '/stock_on_hand_class_a', { waitUntil: 'domcontentloaded' })
    );
    await page.locator('.mainContent').waitFor({ state: 'visible' });
}

async function classifyStockInventory(client, ids) {
    if (!ids.length) return 0;
    const result = await client.query(`
        UPDATE mainline AS stock SET inventory = $2
        FROM (
            ${inventorySource}
            WHERE m.id = ANY($1::integer[])
        ) AS decoded
        WHERE stock.id = decoded.inventory_row_id
          AND decoded.film_type ILIKE '%ch%'
          AND stock.inventory IS DISTINCT FROM $2
          AND NOT EXISTS (
              SELECT 1 FROM cargo_test.delivery_rolls AS r WHERE r.mainline_id = stock.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM cargo_test.return_receipts AS receipt WHERE receipt.mainline_id = stock.id
          )
    `, [ids, chonburiInventory]);
    return result.rowCount;
}

async function storeStockRows(client, rows) {
    const result = await client.query(`
        WITH reported AS (
            SELECT * FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY
                AS stock(barcode, inventory, rollid, sequence)
        ), restored AS (
            UPDATE mainline AS m SET stock_on_hand = TRUE
            FROM reported AS stock
            WHERE btrim(m.barcode) = stock.barcode AND NOT m.stock_on_hand
        )
        INSERT INTO mainline (barcode, inventory, whodid, rollid, destination)
        SELECT DISTINCT ON (stock.barcode) stock.barcode, stock.inventory, 'krit', stock.rollid, NULL
        FROM reported AS stock
        WHERE NOT EXISTS (SELECT 1 FROM mainline WHERE btrim(barcode) = stock.barcode)
        ORDER BY stock.barcode, stock.sequence
        ON CONFLICT DO NOTHING
        RETURNING id
    `, [rows.map(row => row[0]), rows.map(row => row[1]), rows.map(row => row[2])]);
    await classifyStockInventory(client, result.rows.map(row => row.id));
    return result.rowCount;
}

async function importDate(page, client, date, today) {
    const picker = page.locator('.ant-picker').first();
    let pageNumber = 1;
    try {
        let report = await withStockSession(page, () => waitForReport(page, 0, date, () => selectDate(page, picker, date, today)));
        const { pageSize, total } = report;
        if (total === 0 && report.rows.length !== 0) {
            throw new Error('Stock report returned rows for an empty date.');
        }

        let inserted = 0;
        for (let offset = 0; offset < total; offset += pageSize) {
            const rowCount = Math.min(total - offset, pageSize);
            const rows = report.rows.map(row => [row?.barcode, row?.inventory, row?.roll_supplier_id]
                .map(value => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : null));
            if (rows.length !== rowCount || rows.some(([barcode, inventory, rollid]) => !barcode || inventory == null || !rollid)) {
                throw new Error('Unexpected stock table rows.');
            }

            inserted += await storeStockRows(client, rows);

            const nextOffset = offset + pageSize;
            if (nextOffset >= total) return inserted;

            pageNumber++;
            const next = page.locator('.ant-pagination-next').first();
            const active = page.locator('.ant-pagination-item-active[title="' + (pageNumber - 1) + '"]');
            report = await withStockSession(page, async () => {
                await active.waitFor({ state: 'visible' });
                return waitForReport(page, nextOffset, date, () => next.click());
            });
            if (report.total !== total || report.pageSize !== pageSize) {
                throw new StockImportError('stock data is in motion. wait for stable data and try again.');
            }
        }
        return inserted;
    } catch (error) {
        if (error instanceof StockImportError) throw error;
        throw new StockImportError('Stock import failed for ' + date + ' on page ' + pageNumber + '.', { cause: error });
    }
}

async function importNewStock(onStarted = () => {}) {
    const connectionString = process.env.ONEUSE_DATABASE || process.env.DATABASE_URL;
    if (!connectionString || !process.env.NUDSARA || !process.env.NUDSARA_PASSWORD) {
        throw new StockImportError('Stock import requires ONEUSE_DATABASE or DATABASE_URL, plus NUDSARA and NUDSARA_PASSWORD.');
    }

    const client = new Client({ connectionString, connectionTimeoutMillis: 5000 });
    let stage = 'connecting to PostgreSQL';
    let browser;
    let page;
    let signedIn = false;
    let transaction = false;
    try {
        await client.connect();
        stage = 'opening the stock checkpoint';
        await client.query('BEGIN');
        transaction = true;
        const lock = await client.query('SELECT pg_try_advisory_xact_lock($1) AS acquired', [lockKey]);
        if (!lock.rows[0].acquired) {
            await client.query('ROLLBACK');
            return { busy: true };
        }

        await client.query(`CREATE TABLE IF NOT EXISTS oneuse_stock_checkpoint (
            singleton boolean PRIMARY KEY DEFAULT TRUE CHECK (singleton),
            resume_date date NOT NULL
        )`);
        const checkpoint = await client.query(
            "SELECT to_char(resume_date, 'YYYY-MM-DD') AS resume_date FROM oneuse_stock_checkpoint WHERE singleton"
        );
        const today = bangkokDate();
        const start = checkpoint.rows[0]?.resume_date ?? process.env.ONEUSE_START_DATE;
        if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
            !Number.isFinite(Date.parse(start)) || nextDate(start) <= start ||
            new Date(Date.parse(start)).toISOString().slice(0, 10) !== start || start > today) {
            throw new StockImportError('Set ONEUSE_START_DATE to the first Bangkok date to import (YYYY-MM-DD, today or earlier).');
        }

        onStarted();
        stage = 'starting Playwright Chromium';
        const { chromium } = require('playwright');
        browser = await chromium.launch({ headless: true });
        page = await browser.newPage({ timezoneId: timeZone });
        stage = 'signing in to the stock site';
        await openStockPage(page);
        signedIn = true;
        stage = 'opening the Class A stock report';
        async function reopenStockSession() {
            console.log('Stock site session expired. Signing in again.');
            await page.close();
            signedIn = false;
            page = await browser.newPage({ timezoneId: timeZone });
            await openStockPage(page);
            signedIn = true;
            await withStockSession(page, () => openReport(page));
        }
        try {
            await withStockSession(page, () => openReport(page));
        } catch (error) {
            if (!(error instanceof StockSessionExpired)) throw error;
            await reopenStockSession();
        }

        let inserted = 0;
        for (let date = start; date <= today; date = nextDate(date)) {
            await client.query('SAVEPOINT stock_date');
            try {
                inserted += await importDate(page, client, date, today);
            } catch (error) {
                if (!(error instanceof StockSessionExpired)) throw error;
                await client.query('ROLLBACK TO SAVEPOINT stock_date');
                await reopenStockSession();
                inserted += await importDate(page, client, date, today);
            }
            await client.query('RELEASE SAVEPOINT stock_date');
        }

        stage = 'saving the stock checkpoint';
        // Revisit today on the next run to catch stock entered after this run.
        await client.query(
            `INSERT INTO oneuse_stock_checkpoint (singleton, resume_date)
             VALUES (TRUE, $1)
             ON CONFLICT (singleton) DO UPDATE SET resume_date = EXCLUDED.resume_date`,
            [today]
        );
        await client.query('COMMIT');
        return { inserted, from: start, through: today };
    } catch (error) {
        if (transaction) await client.query('ROLLBACK').catch(() => {});
        if (error instanceof StockImportError) throw error;
        throw new StockImportError('Stock import failed while ' + stage + '.', { cause: error });
    } finally {
        if (signedIn) {
            try {
                await logoutStockPage(page);
            } catch (error) {
                console.warn('Could not sign out of the stock site:', error.name);
            }
        }
        try {
            await browser?.close();
        } finally {
            await client.end();
        }
    }
}

function runStockImport(importStock = importNewStock) {
    const run = pending.then(() => importStock());
    pending = run.catch(() => {});
    return run;
}

let manualImport;

function runManualStockImport(onStarted) {
    manualImport ??= runStockImport(() => importNewStock(onStarted)).finally(() => { manualImport = undefined; });
    return manualImport;
}

function startStockSchedule(onUpdating = () => {}) {
    let timer;
    function scheduleNextRun() {
        const now = Date.now();
        const todayAtEleven = Math.floor(now / dayMs) * dayMs + scheduleOffsetMs;
        const nextRun = todayAtEleven > now ? todayAtEleven : todayAtEleven + dayMs;
        timer = setTimeout(() => {
            scheduleNextRun();
            runStockImport(async () => {
                onUpdating(true);
                try {
                    return await importNewStock();
                } finally {
                    onUpdating(false);
                }
            }).then(result => {
                console.log('Scheduled stock import', result);
            }).catch(error => {
                console.error('Scheduled stock import failed:', error.message, error.cause?.code || error.cause?.name || '');
            });
        }, nextRun - now);
    }
    scheduleNextRun();
    return () => clearTimeout(timer);
}

async function cleanUpExistingStock() {
    const connectionString = process.env.ONEUSE_DATABASE || process.env.DATABASE_URL;
    if (!connectionString) throw new Error('Set ONEUSE_DATABASE or DATABASE_URL.');
    const client = new Client({ connectionString, connectionTimeoutMillis: 5000 });
    const batchSize = 1000;
    let scanned = 0;
    let cleared = 0;
    let moved = 0;
    console.log('Connecting to PostgreSQL for the destination cleanup...');
    try {
        await client.connect();
        await client.query("SET lock_timeout = '5s'");
        await client.query('ALTER TABLE mainline ALTER COLUMN destination DROP DEFAULT');
        console.log('Removed the default destination. Scanning existing stock...');
        const { rows: [bounds] } = await client.query('SELECT min(id) AS first_id, max(id) AS last_id, count(*) AS total FROM mainline');
        let afterId = bounds.first_id === null ? 0 : Number(bounds.first_id) - 1;
        while (afterId < bounds.last_id) {
            await client.query('BEGIN');
            const { rows: locked } = await client.query(`
                SELECT id FROM mainline WHERE id > $1 AND id <= $2
                ORDER BY id LIMIT $3 FOR NO KEY UPDATE
            `, [afterId, bounds.last_id, batchSize]);
            if (!locked.length) {
                await client.query('COMMIT');
                break;
            }
            const ids = locked.map(row => row.id);
            const destinationUpdate = await client.query(`
                WITH customer_destinations AS MATERIALIZED (
                    SELECT lower(btrim(code)) AS label FROM customercode
                    UNION
                    SELECT lower(btrim(decode)) FROM customercode
                )
                UPDATE mainline AS m SET destination = NULL
                    WHERE m.id = ANY($1::integer[])
                      AND (btrim(m.destination) IN ('', 'แคราย') OR btrim(m.destination) = btrim(m.inventory::text))
                      AND NOT EXISTS (
                          SELECT 1 FROM cargo_test.delivery_rolls AS r
                          WHERE r.mainline_id = m.id AND r.released_at IS NULL
                      )
                      AND NOT EXISTS (
                          SELECT 1 FROM customer_destinations AS c
                          WHERE c.label = lower(btrim(m.destination))
                      )
            `, [ids]);
            const classified = await classifyStockInventory(client, ids);
            await client.query('COMMIT');
            moved += classified;
            afterId = ids.at(-1);
            scanned += ids.length;
            cleared += destinationUpdate.rowCount;
            console.log(`Scanned ${scanned}/${bounds.total} rows. Cleared ${cleared} destinations. Moved ${moved} rolls to ชลบุรี.`);
        }
        return { scanned, cleared, moved };
    } finally {
        await client.end();
    }
}

if (require.main === module) {
    const cleanup = process.argv.includes('--clear-unassigned-destinations');
    const run = cleanup ? cleanUpExistingStock() : runStockImport();
    run.then(result => console.log(cleanup ? 'Stock cleanup complete' : 'Stock import', result)).catch(error => {
        console.error(error.message, error.cause?.code || error.cause?.name || '');
        process.exitCode = 1;
    });
}

module.exports = { runManualStockImport, startStockSchedule, StockImportError, storeStockRows };

