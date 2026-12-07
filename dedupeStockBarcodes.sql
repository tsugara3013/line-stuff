BEGIN;

-- Wait for the stock importer before taking the table lock.
SELECT pg_advisory_xact_lock(3601723);
LOCK TABLE mainline IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE IF NOT EXISTS mainline_barcode_duplicate_archive (
    removed_id integer PRIMARY KEY,
    kept_id integer NOT NULL,
    removed_row jsonb NOT NULL,
    archived_at timestamptz NOT NULL DEFAULT now()
);

WITH ranked AS (
    SELECT id, min(id) OVER (PARTITION BY btrim(barcode)) AS kept_id
    FROM mainline
), removed AS (
    DELETE FROM mainline AS stock
    USING ranked
    WHERE stock.id = ranked.id AND ranked.id <> ranked.kept_id
    RETURNING stock.id AS removed_id, ranked.kept_id, to_jsonb(stock) AS removed_row
)
INSERT INTO mainline_barcode_duplicate_archive (removed_id, kept_id, removed_row)
SELECT removed_id, kept_id, removed_row FROM removed;

CREATE UNIQUE INDEX IF NOT EXISTS mainline_barcode_trimmed_unique
    ON mainline (btrim(barcode));

COMMIT;
