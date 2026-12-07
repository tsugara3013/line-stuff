-- Optional development fixtures. Use a test database after applying schema.sql.

BEGIN;

INSERT INTO cargo_test.deliveries
    (service_date, delivery_code, status, origin, driver, round_number, customer_count)
VALUES
    (DATE '2026-12-01', 'prototype-delivery-1', 'plan', 'CH', 'N', 1, 2),
    (DATE '2026-12-01', 'prototype-delivery-2', 'departs', 'CH', 'F', 1, 3),
    (DATE '2026-12-02', 'prototype-delivery-1', 'plan', 'CH', 'N', 1, 2),
    (DATE '2026-12-02', 'prototype-delivery-2', 'departs', 'CH', 'F', 1, 3),
    (DATE '2026-12-02', 'prototype-delivery-3', 'arrived', 'CH', 'N', 2, 1)
ON CONFLICT (service_date, delivery_code) DO NOTHING;

-- Fill each prototype delivery to six distinct inventory rolls when stock is available.
WITH counts AS (
    SELECT d.service_date, d.delivery_code, greatest(6 - count(r.mainline_id), 0) AS needed
    FROM cargo_test.deliveries AS d
    LEFT JOIN cargo_test.delivery_rolls AS r USING (service_date, delivery_code)
    WHERE (d.service_date, d.delivery_code) IN (
      (DATE '2026-12-01', 'prototype-delivery-1'), (DATE '2026-12-01', 'prototype-delivery-2'),
      (DATE '2026-12-02', 'prototype-delivery-1'), (DATE '2026-12-02', 'prototype-delivery-2'),
      (DATE '2026-12-02', 'prototype-delivery-3')
    )
    GROUP BY d.service_date, d.delivery_code
), pending AS (
    SELECT *, sum(needed) OVER (ORDER BY service_date, delivery_code) AS end_position
    FROM counts
), inventory AS (
    SELECT DISTINCT ON (btrim(m.barcode)) m.id
    FROM mainline AS m
    WHERE m.stock_on_hand AND btrim(m.barcode) <> ''
      AND NOT EXISTS (SELECT 1 FROM cargo_test.delivery_rolls WHERE mainline_id = m.id)
    ORDER BY btrim(m.barcode), m.id
), sampled AS (
    SELECT id, row_number() OVER (ORDER BY random()) AS position
    FROM inventory
    ORDER BY position
    LIMIT (SELECT coalesce(sum(needed), 0) FROM counts)
)
INSERT INTO cargo_test.delivery_rolls (service_date, delivery_code, mainline_id)
SELECT p.service_date, p.delivery_code, s.id
FROM pending AS p
JOIN sampled AS s ON s.position > p.end_position - p.needed AND s.position <= p.end_position
ON CONFLICT DO NOTHING;

-- Group the sample rolls while preserving group IDs already assigned.
WITH ranked AS (
    SELECT service_date, delivery_code, mainline_id,
           row_number() OVER (PARTITION BY service_date, delivery_code ORDER BY mainline_id) AS position
    FROM cargo_test.delivery_rolls
    WHERE (service_date, delivery_code) IN (
      (DATE '2026-12-01', 'prototype-delivery-1'), (DATE '2026-12-01', 'prototype-delivery-2'),
      (DATE '2026-12-02', 'prototype-delivery-1'), (DATE '2026-12-02', 'prototype-delivery-2'),
      (DATE '2026-12-02', 'prototype-delivery-3')
    )
)
UPDATE cargo_test.delivery_rolls AS r
SET item_group_id = 'Group ' || (1 + ((ranked.position - 1) % 3))::text
FROM ranked
WHERE r.service_date = ranked.service_date
  AND r.delivery_code = ranked.delivery_code
  AND r.mainline_id = ranked.mainline_id
  AND r.item_group_id IS NULL;

-- Spread existing sample groups across the prototype customer stops.
WITH sample_groups AS (
    SELECT r.service_date, r.delivery_code, r.mainline_id, d.customer_count,
           dense_rank() OVER (PARTITION BY r.service_date, r.delivery_code ORDER BY r.item_group_id) AS position
    FROM cargo_test.delivery_rolls AS r
    JOIN cargo_test.deliveries AS d USING (service_date, delivery_code)
    WHERE (r.service_date, r.delivery_code) IN (
      (DATE '2026-12-01', 'prototype-delivery-1'), (DATE '2026-12-01', 'prototype-delivery-2'),
      (DATE '2026-12-02', 'prototype-delivery-1'), (DATE '2026-12-02', 'prototype-delivery-2'),
      (DATE '2026-12-02', 'prototype-delivery-3')
    )
)
UPDATE cargo_test.delivery_rolls AS r
SET stop_number = 1 + ((s.position - 1) % greatest(s.customer_count, 1))::integer
FROM sample_groups AS s
WHERE (r.service_date, r.delivery_code, r.mainline_id) = (s.service_date, s.delivery_code, s.mainline_id)
  AND r.stop_number IS NULL;

-- Add December 2 samples with three customers and two item groups per customer.
INSERT INTO cargo_test.deliveries
    (service_date, delivery_code, status, origin, driver, round_number, customer_count)
VALUES
    (DATE '2026-12-02', 'prototype-delivery-4', 'plan', 'CH', 'N', 3, 3),
    (DATE '2026-12-02', 'prototype-delivery-5', 'departs', 'CH', 'F', 2, 3),
    (DATE '2026-12-02', 'prototype-delivery-6', 'arrived', 'CH', 'N', 4, 3),
    (DATE '2026-12-02', 'prototype-delivery-7', 'return', 'CH', 'F', 3, 3)
ON CONFLICT (service_date, delivery_code) DO NOTHING;

INSERT INTO cargo_test.delivery_customers
    (service_date, delivery_code, stop_number, customer_name)
SELECT d.service_date, d.delivery_code, stop_number, 'Sample Customer ' || stop_number
FROM cargo_test.deliveries AS d
CROSS JOIN generate_series(1, 3) AS stops(stop_number)
WHERE d.service_date = DATE '2026-12-02'
  AND d.delivery_code IN ('prototype-delivery-4', 'prototype-delivery-5', 'prototype-delivery-6', 'prototype-delivery-7')
ON CONFLICT (service_date, delivery_code, stop_number) DO NOTHING;

WITH groups AS (
    SELECT c.service_date, c.delivery_code, c.stop_number, 'Group ' || group_number AS item_group_id
    FROM cargo_test.delivery_customers AS c
    CROSS JOIN generate_series(1, 2) AS group_numbers(group_number)
    WHERE c.service_date = DATE '2026-12-02'
      AND c.delivery_code IN ('prototype-delivery-4', 'prototype-delivery-5', 'prototype-delivery-6', 'prototype-delivery-7')
      AND c.stop_number BETWEEN 1 AND 3
), pending AS (
    SELECT g.*, row_number() OVER (
        ORDER BY g.delivery_code, g.stop_number, g.item_group_id, slot
    ) AS position
    FROM groups AS g
    CROSS JOIN LATERAL generate_series(1, 2 - (
        SELECT count(*)::integer FROM cargo_test.delivery_rolls AS r
        WHERE (r.service_date, r.delivery_code, r.stop_number, r.item_group_id) =
              (g.service_date, g.delivery_code, g.stop_number, g.item_group_id)
    )) AS slots(slot)
), available AS (
    SELECT DISTINCT ON (btrim(m.barcode)) m.id
    FROM mainline AS m
    WHERE m.stock_on_hand AND btrim(m.barcode) <> ''
      AND NOT EXISTS (SELECT 1 FROM cargo_test.delivery_rolls AS r WHERE r.mainline_id = m.id)
    ORDER BY btrim(m.barcode), m.id
), sampled AS (
    SELECT id, row_number() OVER (ORDER BY random()) AS position
    FROM available
    ORDER BY position
    LIMIT (SELECT count(*) FROM pending)
)
INSERT INTO cargo_test.delivery_rolls (service_date, delivery_code, mainline_id, stop_number, item_group_id)
SELECT p.service_date, p.delivery_code, s.id, p.stop_number, p.item_group_id
FROM pending AS p
JOIN sampled AS s USING (position)
ON CONFLICT DO NOTHING;

INSERT INTO cargo_test.deliveries
    (service_date, delivery_code, status, origin, driver, round_number, customer_count, vehicle_type, trip_type)
VALUES (DATE '2026-12-05', 'prototype-one-way', 'plan', 'Bangkok Warehouse', 'Sample Driver', 1, 0, 'Pickup', 'one-way')
ON CONFLICT (service_date, delivery_code) DO NOTHING;

INSERT INTO cargo_test.delivery_customers (service_date, delivery_code, stop_number, customer_name)
SELECT service_date, delivery_code, 1, 'Sample Receiving Dock' FROM cargo_test.deliveries
WHERE service_date = DATE '2026-12-05' AND delivery_code = 'prototype-one-way' AND trip_type = 'one-way'
ON CONFLICT (service_date, delivery_code, stop_number) DO NOTHING;

DO $seed$
DECLARE
    expected_rolls integer;
    updated_rolls integer;
BEGIN
    WITH days AS (
        SELECT DATE '2026-12-03' + day_offset AS service_date
        FROM generate_series(0, 17) AS offsets(day_offset)
    ), samples AS (
        SELECT days.service_date, sample.*
        FROM days
        CROSS JOIN (VALUES
            ('dec-2026-sample-admin', 'plan', 'admin', 1),
            ('dec-2026-sample-second', 'departs', 'N', 2)
        ) AS sample(code, status, driver, round_number)
        UNION ALL
        SELECT service_date,
               'dec-2026-sample-extra-' || row_number() OVER (PARTITION BY service_date ORDER BY random()),
               status,
               (ARRAY['L','T','F','S','N','J','B'])[1 + floor(random() * 7)::integer],
               row_number() OVER (PARTITION BY service_date ORDER BY status)::integer + 2
        FROM days
        CROSS JOIN (VALUES ('plan'), ('departs'), ('arrived'), ('return'), ('finish')) AS stages(status)
    ), added_deliveries AS (
        INSERT INTO cargo_test.deliveries
            (service_date, delivery_code, status, origin, driver, round_number, customer_count, vehicle_type)
        SELECT service_date, code, status, '0', driver, round_number, 2, 'Truck'
        FROM samples
        ON CONFLICT (service_date, delivery_code) DO NOTHING
        RETURNING service_date, delivery_code
    ), added_stops AS (
        INSERT INTO cargo_test.delivery_customers
            (service_date, delivery_code, stop_number, customer_name)
        SELECT d.service_date, d.delivery_code, s.stop_number, 'Sample Customer ' || s.stop_number
        FROM added_deliveries AS d
        CROSS JOIN generate_series(1, 2) AS s(stop_number)
        RETURNING service_date, delivery_code, stop_number, customer_name
    ), added_groups AS (
        INSERT INTO cargo_test.delivery_item_groups
            (service_date, delivery_code, stop_number, item_group_id)
        SELECT c.service_date, c.delivery_code, c.stop_number, 'Group ' || g.group_number
        FROM added_stops AS c
        CROSS JOIN generate_series(1, 2) AS g(group_number)
        RETURNING service_date, delivery_code, stop_number, item_group_id
    ), slots AS (
        SELECT g.*, c.customer_name, row_number() OVER (
            ORDER BY g.service_date, g.delivery_code, g.stop_number, g.item_group_id
        ) AS position
        FROM added_groups AS g
        JOIN added_stops AS c USING (service_date, delivery_code, stop_number)
    ), available AS MATERIALIZED (
        SELECT m.id
        FROM mainline AS m
        WHERE m.stock_on_hand AND nullif(btrim(m.barcode), '') IS NOT NULL
          AND (
              NULLIF(btrim(m.destination), '') IS NULL
              OR m.destination::text IS NOT DISTINCT FROM m.inventory::text
              OR (m.destination::text = 'แคราย' AND m.inventory::text = 'กรุงเทพมหานคร')
          )
          AND NOT EXISTS (
              SELECT 1 FROM cargo_test.delivery_rolls AS r WHERE r.mainline_id = m.id
          )
        ORDER BY md5(m.id::text)
        LIMIT (SELECT count(*) FROM slots)
        FOR UPDATE OF m SKIP LOCKED
    ), picked AS (
        SELECT id, row_number() OVER (ORDER BY md5(id::text)) AS position
        FROM available
    ), assigned AS (
        INSERT INTO cargo_test.delivery_rolls
            (service_date, delivery_code, mainline_id, stop_number, item_group_id)
        SELECT s.service_date, s.delivery_code, p.id, s.stop_number, s.item_group_id
        FROM slots AS s
        JOIN picked AS p USING (position)
        RETURNING service_date, delivery_code, mainline_id, stop_number
    ), updated AS (
        UPDATE mainline AS m
        SET destination = c.customer_name, whodid = 'admin'
        FROM assigned AS a
        JOIN added_stops AS c USING (service_date, delivery_code, stop_number)
        WHERE m.id = a.mainline_id
        RETURNING m.id
    )
    SELECT (SELECT count(*) FROM slots), (SELECT count(*) FROM updated)
    INTO expected_rolls, updated_rolls;

    IF updated_rolls <> expected_rolls THEN
        RAISE EXCEPTION 'December sample seed needed % eligible rolls, found %', expected_rolls, updated_rolls;
    END IF;
END
$seed$;

COMMIT;
