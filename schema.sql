-- MetaCargo schema changes for the existing stock, customer and users database.

BEGIN;

-- Inventory and account settings.

ALTER TABLE mainline ADD COLUMN IF NOT EXISTS stock_on_hand boolean NOT NULL DEFAULT true;

ALTER TABLE users ALTER COLUMN lineconnection DROP NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE users ALTER COLUMN created_at SET DEFAULT now();

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute WHERE attrelid = 'users'::regclass
          AND attname = 'can_assign_any_driver' AND NOT attisdropped
    ) THEN
        ALTER TABLE users ADD COLUMN can_assign_any_driver boolean NOT NULL DEFAULT false;
        UPDATE users SET can_assign_any_driver = true WHERE userid IN ('admin', 'kritsada');
    END IF;
END;
$$;

ALTER TABLE users
    ALTER COLUMN inventory DROP DEFAULT,
    ALTER COLUMN inventory TYPE text USING inventory::text;

ALTER TABLE users ALTER COLUMN inventory SET DEFAULT 'กรุงเทพมหานคร';
UPDATE users SET inventory = DEFAULT WHERE inventory IS NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute WHERE attrelid = 'users'::regclass AND attname = 'vehicle' AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute WHERE attrelid = 'users'::regclass AND attname = 'cargo' AND NOT attisdropped
        ) THEN
            ALTER TABLE users RENAME COLUMN cargo TO vehicle;
        ELSE
            ALTER TABLE users ADD COLUMN vehicle text;
        END IF;
    END IF;
END;
$$;

ALTER TABLE users ALTER COLUMN vehicle DROP DEFAULT;

-- Delivery plans and item assignments.

CREATE SCHEMA IF NOT EXISTS cargo_test;

CREATE TABLE IF NOT EXISTS cargo_test.deliveries (
    service_date date NOT NULL,
    delivery_code text NOT NULL,
    status text NOT NULL CHECK (status IN ('plan', 'departs', 'arrived', 'repair', 'return', 'finish', 'cancel')),
    origin text NOT NULL,
    driver text NOT NULL,
    round_number integer NOT NULL CHECK (round_number > 0),
    customer_count integer NOT NULL CHECK (customer_count >= 0),
    PRIMARY KEY (service_date, delivery_code)
);

ALTER TABLE cargo_test.deliveries
    ADD COLUMN IF NOT EXISTS vehicle_type text,
    ADD COLUMN IF NOT EXISTS trip_type text NOT NULL DEFAULT 'customer',
    ADD COLUMN IF NOT EXISTS edit_token text,
    ADD COLUMN IF NOT EXISTS edit_by text,
    ADD COLUMN IF NOT EXISTS edit_expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS cancelled_by text,
    ADD COLUMN IF NOT EXISTS group_edit_locks jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS departed_at timestamptz,
    ADD COLUMN IF NOT EXISTS planned_departure time(0) without time zone,
    ADD COLUMN IF NOT EXISTS current_stop integer CHECK (current_stop > 0),
    ADD COLUMN IF NOT EXISTS stage_started_at timestamptz,
    ADD COLUMN IF NOT EXISTS completed_stops integer[],
    ADD COLUMN IF NOT EXISTS return_inventory text,
    ADD COLUMN IF NOT EXISTS skipped_stops integer[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS skipped_stop_notes jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS breakdown_at timestamptz,
    ADD COLUMN IF NOT EXISTS breakdown_note text,
    ADD COLUMN IF NOT EXISTS detour_warehouse text,
    ADD COLUMN IF NOT EXISTS detour_arrived_at timestamptz,
    ADD COLUMN IF NOT EXISTS instruction_checks jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS trip_events jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS instructions text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS stop_instructions text[] NOT NULL DEFAULT '{}',
    DROP CONSTRAINT IF EXISTS deliveries_status_check,
    ADD CONSTRAINT deliveries_status_check CHECK (status IN ('plan', 'departs', 'arrived', 'repair', 'return', 'finish', 'cancel')),
    ADD COLUMN IF NOT EXISTS repair_resume_status text,
    ADD COLUMN IF NOT EXISTS repair_prior_started_at timestamptz,
    ADD COLUMN IF NOT EXISTS repair_log jsonb NOT NULL DEFAULT '[]'::jsonb,
    ALTER COLUMN driver DROP NOT NULL,
    DROP CONSTRAINT IF EXISTS deliveries_trip_type_check,
    ADD CONSTRAINT deliveries_trip_type_check CHECK (trip_type IN ('customer', 'one-way', 'pickup')),
    DROP CONSTRAINT IF EXISTS deliveries_pickup_driver_check,
    ADD CONSTRAINT deliveries_pickup_driver_check CHECK ((trip_type = 'pickup') = (driver IS NULL));

CREATE TABLE IF NOT EXISTS cargo_test.delivery_customers (
    service_date date NOT NULL,
    delivery_code text NOT NULL,
    stop_number integer NOT NULL CHECK (stop_number > 0),
    customer_name text NOT NULL,
    PRIMARY KEY (service_date, delivery_code, stop_number),
    FOREIGN KEY (service_date, delivery_code)
        REFERENCES cargo_test.deliveries (service_date, delivery_code) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS cargo_test.delivery_rolls (
    service_date date NOT NULL,
    delivery_code text NOT NULL,
    mainline_id integer NOT NULL REFERENCES mainline (id) ON DELETE RESTRICT,
    PRIMARY KEY (service_date, delivery_code, mainline_id),
    FOREIGN KEY (service_date, delivery_code)
        REFERENCES cargo_test.deliveries (service_date, delivery_code) ON DELETE CASCADE
);
ALTER TABLE cargo_test.delivery_rolls
    ADD COLUMN IF NOT EXISTS item_group_id text,
    ADD COLUMN IF NOT EXISTS stop_number integer CHECK (stop_number > 0),
    ADD COLUMN IF NOT EXISTS released_at timestamptz,
    ADD COLUMN IF NOT EXISTS transfer_origin text,
    ADD COLUMN IF NOT EXISTS transferred_at timestamptz;

CREATE INDEX IF NOT EXISTS delivery_rolls_mainline_id_idx
    ON cargo_test.delivery_rolls (mainline_id);

CREATE TABLE IF NOT EXISTS cargo_test.delivery_item_groups (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    service_date date NOT NULL,
    delivery_code text NOT NULL,
    stop_number integer NOT NULL CHECK (stop_number > 0),
    item_group_id text NOT NULL CHECK (btrim(item_group_id) <> ''),
    UNIQUE (service_date, delivery_code, stop_number, item_group_id),
    FOREIGN KEY (service_date, delivery_code)
        REFERENCES cargo_test.deliveries (service_date, delivery_code) ON DELETE CASCADE
);


CREATE TABLE IF NOT EXISTS cargo_test.plan_workbook_uploads (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    filename text NOT NULL,
    uploaded_by text NOT NULL,
    uploaded_at timestamptz NOT NULL DEFAULT now(),
    workbook bytea NOT NULL CHECK (octet_length(workbook) BETWEEN 1 AND 10485760)
);

-- Returns and customer remarks.

CREATE TABLE IF NOT EXISTS cargo_test.return_tags (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    service_date date NOT NULL,
    delivery_code text NOT NULL,
    stop_number integer NOT NULL CHECK (stop_number > 0),
    kind text NOT NULL CHECK (kind IN ('group', 'partial', 'prior', 'packaging')),
    group_id text,
    expected integer CHECK (expected > 0),
    note text NOT NULL DEFAULT '',
    reported_by text NOT NULL,
    reported_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (service_date, delivery_code) REFERENCES cargo_test.deliveries ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS cargo_test.return_receipts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tag_id bigint NOT NULL REFERENCES cargo_test.return_tags ON DELETE CASCADE,
    mainline_id integer REFERENCES mainline (id),
    quantity integer NOT NULL CHECK (quantity > 0),
    inventory text NOT NULL,
    received_by text NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tag_id, mainline_id)
);

ALTER TABLE cargo_test.return_receipts ADD COLUMN IF NOT EXISTS external_identifier text;

ALTER TABLE public.customercode ADD COLUMN IF NOT EXISTS usual_remark text NOT NULL DEFAULT '';

DO $migration$
BEGIN
    IF to_regclass('public.customer_remarks') IS NULL THEN
        CREATE TABLE public.customer_remarks (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            customer_id integer NOT NULL REFERENCES public.customercode(id) ON DELETE CASCADE,
            remark text NOT NULL CHECK (char_length(remark) BETWEEN 1 AND 1000),
            added_by text,
            added_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX customer_remarks_customer_idx ON public.customer_remarks (customer_id, id DESC);

        INSERT INTO public.customer_remarks (customer_id, remark)
        SELECT id, usual_remark FROM public.customercode WHERE btrim(usual_remark) <> '';
    END IF;
END
$migration$;

ALTER TABLE cargo_test.delivery_customers
    ADD COLUMN IF NOT EXISTS special_remarks jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS directory_customer_id integer REFERENCES public.customercode(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS usual_remarks jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
