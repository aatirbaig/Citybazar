-- City Bazar OS core schema (Phase 1-2 foundation)
-- Conventions:
--   * every tenant table carries org_id and is protected by row-level security
--   * money NUMERIC(14,2), quantities NUMERIC(18,3) in the product base unit
--   * stock is changed only through inventory_ledger + stock_balances in one transaction
--   * ledger, audit log and posted journals are append-only (enforced by triggers)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- tenancy
CREATE TABLE organisations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code         text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9-]{2,40}$'),
  name         text NOT NULL,
  legal_name   text,
  gstin        text,
  state_code   text NOT NULL,                  -- GST state code, e.g. '27' Maharashtra
  settings     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE locations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id),
  code         text NOT NULL,
  name         text NOT NULL,
  -- STORE / WAREHOUSE are physical. TRANSIT holds stock in custody of transport.
  -- LOSS holds written-off stock so that quantities never silently disappear.
  type         text NOT NULL CHECK (type IN ('STORE','WAREHOUSE','TRANSIT','LOSS')),
  state_code   text,
  address      text,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, code),
  UNIQUE (org_id, id)
);

CREATE TABLE storage_locations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organisations(id),
  location_id     uuid NOT NULL,
  code            text NOT NULL,                 -- e.g. FZ-01, R-A-03-2
  name            text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('DEFAULT','AISLE','RACK','SHELF','BIN','FREEZER','CHILLER','FLOOR','COUNTER','QUARANTINE')),
  parent_id       uuid REFERENCES storage_locations(id),
  capacity_units  numeric(18,3) CHECK (capacity_units IS NULL OR capacity_units > 0),
  temp_min_c      numeric(5,2),
  temp_max_c      numeric(5,2),
  allocation_note text,                          -- configurable, e.g. 'Vanilla products'
  qr_payload      text NOT NULL,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, location_id) REFERENCES locations(org_id, id),
  UNIQUE (org_id, location_id, code),
  UNIQUE (org_id, id)
);

-- ---------------------------------------------------------------- identity & access
CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES organisations(id),
  username       text NOT NULL CHECK (username ~ '^[a-z0-9._-]{3,40}$'),
  full_name      text NOT NULL,
  phone          text,
  password_hash  text NOT NULL,
  is_active      boolean NOT NULL DEFAULT true,
  mfa_enabled    boolean NOT NULL DEFAULT false,
  failed_logins  int NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, username),
  UNIQUE (org_id, id)
);

CREATE TABLE permissions (
  code         text PRIMARY KEY,
  description  text NOT NULL
);

CREATE TABLE roles (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organisations(id),
  code       text NOT NULL,
  name       text NOT NULL,
  UNIQUE (org_id, code),
  UNIQUE (org_id, id)
);

CREATE TABLE role_permissions (
  org_id           uuid NOT NULL REFERENCES organisations(id),
  role_id          uuid NOT NULL,
  permission_code  text NOT NULL REFERENCES permissions(code),
  PRIMARY KEY (role_id, permission_code),
  FOREIGN KEY (org_id, role_id) REFERENCES roles(org_id, id) ON DELETE CASCADE
);

-- location_id NULL = role applies to all locations of the organisation
CREATE TABLE user_roles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id),
  user_id      uuid NOT NULL,
  role_id      uuid NOT NULL,
  location_id  uuid,
  FOREIGN KEY (org_id, user_id) REFERENCES users(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, role_id) REFERENCES roles(org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations(org_id, id)
);
CREATE UNIQUE INDEX user_roles_uniq ON user_roles (user_id, role_id, coalesce(location_id, '00000000-0000-0000-0000-000000000000'));

CREATE TABLE devices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES organisations(id),
  location_id    uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('POS_TERMINAL','HANDHELD','OWNER_MOBILE','SENSOR_GATEWAY')),
  code           text NOT NULL,             -- e.g. C1, C2 (used as invoice number prefix)
  name           text NOT NULL,
  api_key_hash   text,
  registered_by  uuid,
  is_active      boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, location_id) REFERENCES locations(org_id, id),
  UNIQUE (org_id, location_id, code),
  UNIQUE (org_id, id)
);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id),
  user_id      uuid NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  device_id    uuid,
  ip           text,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  FOREIGN KEY (org_id, user_id) REFERENCES users(org_id, id)
);

-- ---------------------------------------------------------------- catalogue
CREATE TABLE uoms (
  code            text PRIMARY KEY,           -- PCS, PKT, KG, G, L, ML, BOX, CASE, CTN
  name            text NOT NULL,
  allows_fraction boolean NOT NULL
);

CREATE TABLE tax_rates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organisations(id),
  code            text NOT NULL,              -- e.g. GST5, GST18, EXEMPT
  gst_rate        numeric(5,2) NOT NULL CHECK (gst_rate >= 0 AND gst_rate <= 100),
  cess_rate       numeric(6,2) NOT NULL DEFAULT 0 CHECK (cess_rate >= 0),
  effective_from  date NOT NULL,
  effective_to    date,
  UNIQUE (org_id, code, effective_from),
  UNIQUE (org_id, id)
);

CREATE TABLE categories (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organisations(id),
  name       text NOT NULL,
  parent_id  uuid REFERENCES categories(id),
  UNIQUE (org_id, name),
  UNIQUE (org_id, id)
);

CREATE TABLE products (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES organisations(id),
  sku                text NOT NULL,
  name               text NOT NULL,
  parent_product_id  uuid,                    -- variants point at their parent (flavour, size)
  variant_attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  category_id        uuid,
  brand              text,
  hsn_code           text,
  base_uom           text NOT NULL REFERENCES uoms(code),
  tax_rate_id        uuid NOT NULL,
  mrp                numeric(14,2) CHECK (mrp IS NULL OR mrp >= 0),
  retail_price       numeric(14,2) NOT NULL CHECK (retail_price >= 0),
  wholesale_price    numeric(14,2) CHECK (wholesale_price IS NULL OR wholesale_price >= 0),
  price_includes_tax boolean NOT NULL DEFAULT true,
  is_batch_tracked   boolean NOT NULL DEFAULT true,
  is_weighed         boolean NOT NULL DEFAULT false,
  is_perishable      boolean NOT NULL DEFAULT false,
  max_cover_days     int CHECK (max_cover_days IS NULL OR max_cover_days > 0),  -- e.g. 7-10 day rule
  is_active          boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, tax_rate_id) REFERENCES tax_rates(org_id, id),
  FOREIGN KEY (org_id, category_id) REFERENCES categories(org_id, id),
  FOREIGN KEY (org_id, parent_product_id) REFERENCES products(org_id, id),
  UNIQUE (org_id, sku),
  UNIQUE (org_id, id)
);
CREATE INDEX products_name_trgm ON products (org_id, lower(name));

CREATE TABLE product_units (
  org_id         uuid NOT NULL REFERENCES organisations(id),
  product_id     uuid NOT NULL,
  uom_code       text NOT NULL REFERENCES uoms(code),
  factor_to_base numeric(18,6) NOT NULL CHECK (factor_to_base > 0),
  PRIMARY KEY (product_id, uom_code),
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE
);

CREATE TABLE product_barcodes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id),
  product_id  uuid NOT NULL,
  barcode     text NOT NULL,
  uom_code    text NOT NULL REFERENCES uoms(code),  -- scanning a case barcode sells a CASE
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE,
  UNIQUE (org_id, barcode)
);

-- ---------------------------------------------------------------- parties
CREATE TABLE suppliers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES organisations(id),
  code               text NOT NULL,
  name               text NOT NULL,
  gstin              text,
  state_code         text,
  phone              text,
  payment_terms_days int NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  is_active          boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, code),
  UNIQUE (org_id, id)
);

CREATE TABLE customers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES organisations(id),
  phone              text NOT NULL,
  name               text,
  gstin              text,
  state_code         text,
  is_business        boolean NOT NULL DEFAULT false,
  credit_limit       numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  marketing_consent  boolean NOT NULL DEFAULT false,
  consent_updated_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, phone),
  UNIQUE (org_id, id)
);

-- ---------------------------------------------------------------- batches & stock ledger
CREATE TABLE batches (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id),
  product_id   uuid NOT NULL,
  batch_no     text NOT NULL,
  mfg_date     date,
  expiry_date  date,
  unit_cost    numeric(14,4) NOT NULL CHECK (unit_cost >= 0),   -- verified landed cost per base unit
  mrp          numeric(14,2),
  supplier_id  uuid,
  received_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers(org_id, id),
  UNIQUE (org_id, product_id, batch_no),
  UNIQUE (org_id, id)
);
CREATE INDEX batches_expiry ON batches (org_id, product_id, expiry_date);

CREATE TABLE stock_balances (
  org_id               uuid NOT NULL REFERENCES organisations(id),
  location_id          uuid NOT NULL,
  storage_location_id  uuid NOT NULL,
  product_id           uuid NOT NULL,
  batch_id             uuid NOT NULL,
  status               text NOT NULL CHECK (status IN ('AVAILABLE','QUARANTINE','DAMAGED','EXPIRED','IN_TRANSIT','LOST')),
  quantity             numeric(18,3) NOT NULL CHECK (quantity >= 0),   -- negative stock is impossible
  reserved             numeric(18,3) NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reserved_within_quantity CHECK (reserved <= quantity),
  PRIMARY KEY (location_id, storage_location_id, batch_id, status),
  FOREIGN KEY (org_id, location_id) REFERENCES locations(org_id, id),
  FOREIGN KEY (org_id, storage_location_id) REFERENCES storage_locations(org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
  FOREIGN KEY (org_id, batch_id) REFERENCES batches(org_id, id)
);
CREATE INDEX stock_balances_product ON stock_balances (org_id, product_id, location_id);

CREATE TABLE inventory_ledger (
  id                   bigserial PRIMARY KEY,
  org_id               uuid NOT NULL REFERENCES organisations(id),
  movement_id          uuid NOT NULL,           -- groups the legs of one movement
  movement_type        text NOT NULL CHECK (movement_type IN (
                         'OPENING','GRN_RECEIPT','PUTAWAY','RELOCATE','SALE','SALE_RETURN',
                         'TRANSFER_DISPATCH','TRANSFER_RECEIPT','TRANSIT_SHORTAGE','DISCREPANCY_RESOLUTION',
                         'ADJUSTMENT','STATUS_CHANGE','PURCHASE_RETURN','SYNC_SHORTFALL')),
  product_id           uuid NOT NULL,
  batch_id             uuid NOT NULL,
  location_id          uuid NOT NULL,
  storage_location_id  uuid NOT NULL,
  status               text NOT NULL,
  qty_delta            numeric(18,3) NOT NULL CHECK (qty_delta <> 0),
  balance_after        numeric(18,3) NOT NULL CHECK (balance_after >= 0),
  unit_cost            numeric(14,4) NOT NULL,
  counterpart_location_id uuid,                 -- source/destination of the other leg
  ref_type             text NOT NULL,           -- GRN, SALES_INVOICE, TRANSFER, ADJUSTMENT ...
  ref_id               uuid NOT NULL,
  ref_line_id          uuid,
  user_id              uuid NOT NULL,           -- responsible user (never anonymous)
  reason               text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
  FOREIGN KEY (org_id, batch_id) REFERENCES batches(org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations(org_id, id),
  FOREIGN KEY (org_id, storage_location_id) REFERENCES storage_locations(org_id, id),
  FOREIGN KEY (org_id, user_id) REFERENCES users(org_id, id)
);
CREATE INDEX inventory_ledger_product ON inventory_ledger (org_id, product_id, created_at);
CREATE INDEX inventory_ledger_ref ON inventory_ledger (org_id, ref_type, ref_id);

CREATE TABLE stock_reservations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL REFERENCES organisations(id),
  location_id          uuid NOT NULL,
  storage_location_id  uuid NOT NULL,
  batch_id             uuid NOT NULL,
  quantity             numeric(18,3) NOT NULL CHECK (quantity > 0),
  ref_type             text NOT NULL,
  ref_id               uuid NOT NULL,
  ref_line_id          uuid,
  state                text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','CONSUMED','RELEASED')),
  created_by           uuid NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, batch_id) REFERENCES batches(org_id, id)
);
CREATE INDEX stock_reservations_ref ON stock_reservations (org_id, ref_type, ref_id);

CREATE TABLE temperature_readings (
  id                   bigserial PRIMARY KEY,
  org_id               uuid NOT NULL REFERENCES organisations(id),
  storage_location_id  uuid NOT NULL,
  reading_c            numeric(5,2) NOT NULL CHECK (reading_c BETWEEN -60 AND 60),
  source               text NOT NULL CHECK (source IN ('SENSOR','MANUAL')),
  sensor_device_id     uuid,
  recorded_by          uuid,
  recorded_at          timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  -- readings must be traceable: a sensor reading names its device, a manual one names the person
  CONSTRAINT reading_provenance CHECK ((source = 'SENSOR' AND sensor_device_id IS NOT NULL) OR (source = 'MANUAL' AND recorded_by IS NOT NULL)),
  FOREIGN KEY (org_id, storage_location_id) REFERENCES storage_locations(org_id, id)
);

-- ---------------------------------------------------------------- procurement
CREATE TABLE purchase_orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organisations(id),
  po_no         text NOT NULL,
  supplier_id   uuid NOT NULL,
  location_id   uuid NOT NULL,
  status        text NOT NULL CHECK (status IN ('DRAFT','APPROVED','PARTIALLY_RECEIVED','RECEIVED','CANCELLED')),
  expected_date date,
  notes         text,
  created_by    uuid NOT NULL,
  approved_by   uuid,
  approved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers(org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations(org_id, id),
  UNIQUE (org_id, po_no),
  UNIQUE (org_id, id)
);

CREATE TABLE purchase_order_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES organisations(id),
  po_id             uuid NOT NULL,
  product_id        uuid NOT NULL,
  uom_code          text NOT NULL REFERENCES uoms(code),
  quantity          numeric(18,3) NOT NULL CHECK (quantity > 0),
  qty_base          numeric(18,3) NOT NULL CHECK (qty_base > 0),
  free_qty_base     numeric(18,3) NOT NULL DEFAULT 0 CHECK (free_qty_base >= 0),
  rate              numeric(14,4) NOT NULL CHECK (rate >= 0),     -- per uom_code
  discount_percent  numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  received_qty_base numeric(18,3) NOT NULL DEFAULT 0 CHECK (received_qty_base >= 0),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
  UNIQUE (org_id, id)
);

CREATE TABLE goods_receipts (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                uuid NOT NULL REFERENCES organisations(id),
  grn_no                text NOT NULL,
  po_id                 uuid,
  supplier_id           uuid NOT NULL,
  location_id           uuid NOT NULL,
  supplier_invoice_no   text,
  supplier_invoice_date date,
  status                text NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED')),
  received_by           uuid NOT NULL,
  verified_by           uuid,
  notes                 text,
  client_txn_id         text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders(org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers(org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations(org_id, id),
  UNIQUE (org_id, grn_no),
  UNIQUE (org_id, client_txn_id),
  UNIQUE (org_id, id)
);

CREATE TABLE goods_receipt_items (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL REFERENCES organisations(id),
  grn_id               uuid NOT NULL,
  po_item_id           uuid,
  product_id           uuid NOT NULL,
  batch_id             uuid NOT NULL,
  uom_code             text NOT NULL REFERENCES uoms(code),
  received_qty         numeric(18,3) NOT NULL CHECK (received_qty >= 0),   -- in uom_code
  accepted_qty_base    numeric(18,3) NOT NULL CHECK (accepted_qty_base >= 0),
  rejected_qty_base    numeric(18,3) NOT NULL DEFAULT 0 CHECK (rejected_qty_base >= 0),
  free_qty_base        numeric(18,3) NOT NULL DEFAULT 0 CHECK (free_qty_base >= 0),
  rate                 numeric(14,4) NOT NULL CHECK (rate >= 0),         -- invoice rate per uom_code
  unit_cost_base       numeric(14,4) NOT NULL CHECK (unit_cost_base >= 0), -- effective cost incl. free stock
  storage_location_id  uuid NOT NULL,
  rejection_reason     text,
  FOREIGN KEY (org_id, grn_id) REFERENCES goods_receipts(org_id, id),
  FOREIGN KEY (org_id, batch_id) REFERENCES batches(org_id, id),
  FOREIGN KEY (org_id, storage_location_id) REFERENCES storage_locations(org_id, id)
);

-- ---------------------------------------------------------------- logistics & transfers
CREATE TABLE vehicles (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organisations(id),
  registration_no  text NOT NULL,
  description      text,
  is_active        boolean NOT NULL DEFAULT true,
  UNIQUE (org_id, registration_no),
  UNIQUE (org_id, id)
);

CREATE TABLE drivers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id),
  name        text NOT NULL,
  phone       text,
  licence_no  text,
  user_id     uuid,
  is_active   boolean NOT NULL DEFAULT true,
  UNIQUE (org_id, id)
);

CREATE TABLE transfer_orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES organisations(id),
  transfer_no       text NOT NULL,
  from_location_id  uuid NOT NULL,
  to_location_id    uuid NOT NULL,
  status            text NOT NULL CHECK (status IN ('REQUESTED','APPROVED','PICKED','DISPATCHED','RECEIVED','DISCREPANCY','CLOSED','CANCELLED')),
  notes             text,
  requested_by      uuid NOT NULL,
  requested_at      timestamptz NOT NULL DEFAULT now(),
  approved_by       uuid,
  approved_at       timestamptz,
  picked_by         uuid,
  picked_at         timestamptz,
  closed_by         uuid,
  closed_at         timestamptz,
  version           int NOT NULL DEFAULT 1,
  CHECK (from_location_id <> to_location_id),
  FOREIGN KEY (org_id, from_location_id) REFERENCES locations(org_id, id),
  FOREIGN KEY (org_id, to_location_id) REFERENCES locations(org_id, id),
  UNIQUE (org_id, transfer_no),
  UNIQUE (org_id, id)
);

CREATE TABLE transfer_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES organisations(id),
  transfer_id         uuid NOT NULL,
  product_id          uuid NOT NULL,
  uom_code            text NOT NULL REFERENCES uoms(code),
  requested_qty       numeric(18,3) NOT NULL CHECK (requested_qty > 0),   -- in uom_code (e.g. 40 BOX)
  requested_qty_base  numeric(18,3) NOT NULL CHECK (requested_qty_base > 0),
  FOREIGN KEY (org_id, transfer_id) REFERENCES transfer_orders(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
  UNIQUE (org_id, id)
);

-- one row per batch picked for a transfer item; carries the full custody trail
CREATE TABLE transfer_lines (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                      uuid NOT NULL REFERENCES organisations(id),
  transfer_id                 uuid NOT NULL,
  transfer_item_id            uuid NOT NULL,
  product_id                  uuid NOT NULL,
  batch_id                    uuid NOT NULL,
  from_storage_location_id    uuid NOT NULL,
  unit_cost                   numeric(14,4) NOT NULL,
  picked_qty_base             numeric(18,3) NOT NULL CHECK (picked_qty_base > 0),
  dispatched_qty_base         numeric(18,3) CHECK (dispatched_qty_base >= 0),
  received_good_qty_base      numeric(18,3) CHECK (received_good_qty_base >= 0),
  received_damaged_qty_base   numeric(18,3) CHECK (received_damaged_qty_base >= 0),
  to_storage_location_id      uuid,
  FOREIGN KEY (org_id, transfer_id) REFERENCES transfer_orders(org_id, id),
  FOREIGN KEY (org_id, transfer_item_id) REFERENCES transfer_items(org_id, id),
  FOREIGN KEY (org_id, batch_id) REFERENCES batches(org_id, id),
  UNIQUE (org_id, id)
);

CREATE TABLE transfer_dispatches (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES organisations(id),
  transfer_id       uuid NOT NULL UNIQUE,
  trip_no           text NOT NULL,
  vehicle_id        uuid NOT NULL,
  driver_id         uuid NOT NULL,
  loaded_by         uuid NOT NULL,      -- warehouse staff who loaded
  dispatched_by     uuid NOT NULL,      -- user who verified & released (logged-in)
  driver_ack_name   text NOT NULL,      -- driver acknowledgement of loaded quantity
  seal_no           text,
  package_count     int NOT NULL CHECK (package_count >= 0),
  dispatched_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, transfer_id) REFERENCES transfer_orders(org_id, id),
  FOREIGN KEY (org_id, vehicle_id) REFERENCES vehicles(org_id, id),
  FOREIGN KEY (org_id, driver_id) REFERENCES drivers(org_id, id),
  UNIQUE (org_id, trip_no)
);

CREATE TABLE transfer_receipts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organisations(id),
  transfer_id      uuid NOT NULL UNIQUE,
  received_by      uuid NOT NULL,
  package_count    int NOT NULL CHECK (package_count >= 0),
  seal_intact      boolean,
  driver_ack_name  text NOT NULL,
  notes            text,
  received_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, transfer_id) REFERENCES transfer_orders(org_id, id)
);

-- ---------------------------------------------------------------- discrepancies, tasks, approvals, notifications
CREATE TABLE discrepancies (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organisations(id),
  discrepancy_no   text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('TRANSFER_SHORTAGE','TRANSFER_EXCESS','TRANSFER_DAMAGE','SYNC_STOCK_SHORTFALL','CYCLE_COUNT')),
  ref_type         text NOT NULL,
  ref_id           uuid NOT NULL,
  ref_line_id      uuid,
  product_id       uuid NOT NULL,
  batch_id         uuid,
  quantity         numeric(18,3) NOT NULL CHECK (quantity > 0),
  value            numeric(14,2) NOT NULL CHECK (value >= 0),
  status           text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','INVESTIGATING','RESOLVED')),
  resolution       text CHECK (resolution IN ('FOUND_AT_DESTINATION','RETURNED_TO_SOURCE','WRITTEN_OFF','RECOVERED_FROM_RESPONSIBLE','ACCEPTED')),
  resolution_notes text,
  evidence         jsonb NOT NULL DEFAULT '[]'::jsonb,       -- e.g. CCTV clip references
  resolved_by      uuid,
  resolved_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'RESOLVED') = (resolution IS NOT NULL AND resolved_by IS NOT NULL)),
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
  UNIQUE (org_id, discrepancy_no)
);
CREATE INDEX discrepancies_ref ON discrepancies (org_id, ref_type, ref_id);

CREATE TABLE tasks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id),
  kind         text NOT NULL,             -- INVESTIGATION, CYCLE_COUNT ...
  title        text NOT NULL,
  ref_type     text,
  ref_id       uuid,
  assigned_role text,
  assigned_to  uuid,
  status       text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','DONE','CANCELLED')),
  due_at       timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE approval_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organisations(id),
  kind          text NOT NULL,            -- STOCK_ADJUSTMENT, DISCREPANCY_WRITE_OFF, POS_DISCOUNT ...
  ref_type      text NOT NULL,
  ref_id        uuid,
  location_id   uuid,
  payload       jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','EXECUTED')),
  requested_by  uuid NOT NULL,
  decided_by    uuid,
  decided_at    timestamptz,
  decision_note text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (decided_by IS NULL OR decided_by <> requested_by)   -- no self-approval
);

CREATE TABLE notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id),
  audience_permission text,              -- delivered to users holding this permission
  user_id      uuid,
  severity     text NOT NULL CHECK (severity IN ('INFO','WARNING','CRITICAL')),
  title        text NOT NULL,
  body         text NOT NULL,
  ref_type     text,
  ref_id       uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  read_at      timestamptz
);

-- ---------------------------------------------------------------- POS & sales
CREATE TABLE document_sequences (
  org_id      uuid NOT NULL REFERENCES organisations(id),
  scope       text NOT NULL,              -- e.g. 'INV:<terminal>', 'TRF', 'GRN'
  next_value  bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, scope)
);

CREATE TABLE cashier_shifts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES organisations(id),
  location_id    uuid NOT NULL,
  terminal_id    uuid NOT NULL,
  cashier_id     uuid NOT NULL,
  status         text NOT NULL CHECK (status IN ('OPEN','CLOSED')),
  opening_cash   numeric(14,2) NOT NULL CHECK (opening_cash >= 0),
  opened_at      timestamptz NOT NULL DEFAULT now(),
  cash_paid_in   numeric(14,2) NOT NULL DEFAULT 0,
  cash_paid_out  numeric(14,2) NOT NULL DEFAULT 0,
  expected_cash  numeric(14,2),
  counted_cash   numeric(14,2),
  variance       numeric(14,2),
  closed_at      timestamptz,
  closed_by      uuid,
  FOREIGN KEY (org_id, terminal_id) REFERENCES devices(org_id, id),
  UNIQUE (org_id, id)
);
-- only one open shift per terminal
CREATE UNIQUE INDEX one_open_shift_per_terminal ON cashier_shifts (terminal_id) WHERE status = 'OPEN';

CREATE TABLE sales_invoices (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL REFERENCES organisations(id),
  invoice_no           text NOT NULL,
  client_txn_id        text NOT NULL,            -- idempotency key generated by the POS
  location_id          uuid NOT NULL,
  terminal_id          uuid NOT NULL,
  shift_id             uuid,
  cashier_id           uuid NOT NULL,
  customer_id          uuid,
  channel              text NOT NULL CHECK (channel IN ('RETAIL','WAREHOUSE_COUNTER','B2B')),
  origin               text NOT NULL CHECK (origin IN ('ONLINE','OFFLINE_SYNC')),
  status               text NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOIDED')),
  place_of_supply      text NOT NULL,
  is_interstate        boolean NOT NULL,
  price_includes_tax   boolean NOT NULL,
  gross_amount         numeric(14,2) NOT NULL,
  discount_amount      numeric(14,2) NOT NULL,
  taxable_value        numeric(14,2) NOT NULL,
  cgst                 numeric(14,2) NOT NULL,
  sgst                 numeric(14,2) NOT NULL,
  igst                 numeric(14,2) NOT NULL,
  cess                 numeric(14,2) NOT NULL,
  round_off            numeric(14,2) NOT NULL,
  grand_total          numeric(14,2) NOT NULL CHECK (grand_total >= 0),
  amount_paid          numeric(14,2) NOT NULL DEFAULT 0,
  payment_status       text NOT NULL CHECK (payment_status IN ('PAID','PARTIALLY_PAID','UNPAID','AWAITING_CONFIRMATION')),
  approved_by          uuid,                     -- manager who approved discount/credit
  billed_at            timestamptz NOT NULL,     -- time on the POS (may be earlier than created_at for offline)
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (taxable_value + cgst + sgst + igst + cess + round_off = grand_total),
  FOREIGN KEY (org_id, location_id) REFERENCES locations(org_id, id),
  FOREIGN KEY (org_id, terminal_id) REFERENCES devices(org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, id),
  UNIQUE (org_id, invoice_no),
  UNIQUE (org_id, client_txn_id),
  UNIQUE (org_id, id)
);
CREATE INDEX sales_invoices_day ON sales_invoices (org_id, location_id, billed_at);

CREATE TABLE sales_invoice_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organisations(id),
  invoice_id       uuid NOT NULL,
  line_no          int NOT NULL,
  product_id       uuid NOT NULL,
  description      text NOT NULL,
  hsn_code         text,
  uom_code         text NOT NULL REFERENCES uoms(code),
  quantity         numeric(18,3) NOT NULL CHECK (quantity > 0),
  qty_base         numeric(18,3) NOT NULL CHECK (qty_base > 0),
  unit_price       numeric(14,2) NOT NULL,
  mrp              numeric(14,2),
  gross_amount     numeric(14,2) NOT NULL,
  scheme_discount  numeric(14,2) NOT NULL,
  manual_discount  numeric(14,2) NOT NULL,
  taxable_value    numeric(14,2) NOT NULL,
  gst_rate         numeric(5,2) NOT NULL,
  cgst             numeric(14,2) NOT NULL,
  sgst             numeric(14,2) NOT NULL,
  igst             numeric(14,2) NOT NULL,
  cess             numeric(14,2) NOT NULL,
  line_total       numeric(14,2) NOT NULL,
  cost_amount      numeric(14,2) NOT NULL DEFAULT 0,   -- COGS from consumed batches
  returned_qty     numeric(18,3) NOT NULL DEFAULT 0 CHECK (returned_qty >= 0 AND returned_qty <= quantity),
  FOREIGN KEY (org_id, invoice_id) REFERENCES sales_invoices(org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
  UNIQUE (invoice_id, line_no),
  UNIQUE (org_id, id)
);

CREATE TABLE sales_invoice_item_batches (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL REFERENCES organisations(id),
  invoice_item_id      uuid NOT NULL,
  batch_id             uuid NOT NULL,
  storage_location_id  uuid NOT NULL,
  qty_base             numeric(18,3) NOT NULL CHECK (qty_base > 0),
  unit_cost            numeric(14,4) NOT NULL,
  returned_qty_base    numeric(18,3) NOT NULL DEFAULT 0 CHECK (returned_qty_base >= 0 AND returned_qty_base <= qty_base),
  FOREIGN KEY (org_id, invoice_item_id) REFERENCES sales_invoice_items(org_id, id),
  FOREIGN KEY (org_id, batch_id) REFERENCES batches(org_id, id)
);

CREATE TABLE payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organisations(id),
  invoice_id    uuid NOT NULL,
  method        text NOT NULL CHECK (method IN ('CASH','UPI','CARD','CREDIT','STORE_CREDIT')),
  amount        numeric(14,2) NOT NULL CHECK (amount > 0),
  status        text NOT NULL CHECK (status IN ('CONFIRMED','PENDING','FAILED')),
  reference     text,
  tendered      numeric(14,2),
  shift_id      uuid,
  received_by   uuid NOT NULL,
  confirmed_by  uuid,
  confirmed_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'CONFIRMED' OR method IN ('CASH','STORE_CREDIT') OR reference IS NOT NULL),
  FOREIGN KEY (org_id, invoice_id) REFERENCES sales_invoices(org_id, id)
);

CREATE TABLE invoice_prints (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organisations(id),
  invoice_id  uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('ORIGINAL','DUPLICATE')),
  format      text NOT NULL CHECK (format IN ('THERMAL','A4')),
  printed_by  uuid NOT NULL,
  reason      text,
  printed_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'ORIGINAL' OR reason IS NOT NULL),
  FOREIGN KEY (org_id, invoice_id) REFERENCES sales_invoices(org_id, id)
);

CREATE TABLE sales_returns (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organisations(id),
  credit_note_no   text NOT NULL,
  client_txn_id    text NOT NULL,
  invoice_id       uuid NOT NULL,
  location_id      uuid NOT NULL,
  reason           text NOT NULL,
  refund_method    text NOT NULL CHECK (refund_method IN ('CASH','UPI','CARD','STORE_CREDIT','NONE')),
  refund_amount    numeric(14,2) NOT NULL CHECK (refund_amount >= 0),
  taxable_value    numeric(14,2) NOT NULL,
  tax_amount       numeric(14,2) NOT NULL,
  shift_id         uuid,
  processed_by     uuid NOT NULL,
  approved_by      uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, invoice_id) REFERENCES sales_invoices(org_id, id),
  UNIQUE (org_id, credit_note_no),
  UNIQUE (org_id, client_txn_id),
  UNIQUE (org_id, id)
);

CREATE TABLE sales_return_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organisations(id),
  return_id        uuid NOT NULL,
  invoice_item_id  uuid NOT NULL,
  quantity         numeric(18,3) NOT NULL CHECK (quantity > 0),
  qty_base         numeric(18,3) NOT NULL CHECK (qty_base > 0),
  restock_status   text NOT NULL CHECK (restock_status IN ('AVAILABLE','DAMAGED')),
  refund_amount    numeric(14,2) NOT NULL,
  FOREIGN KEY (org_id, return_id) REFERENCES sales_returns(org_id, id),
  FOREIGN KEY (org_id, invoice_item_id) REFERENCES sales_invoice_items(org_id, id)
);

-- ---------------------------------------------------------------- accounting (double entry)
CREATE TABLE accounts (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id   uuid NOT NULL REFERENCES organisations(id),
  code     text NOT NULL,
  name     text NOT NULL,
  type     text NOT NULL CHECK (type IN ('ASSET','LIABILITY','EQUITY','INCOME','EXPENSE')),
  UNIQUE (org_id, code),
  UNIQUE (org_id, id)
);

CREATE TABLE journals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organisations(id),
  journal_no    text NOT NULL,
  journal_date  date NOT NULL,
  ref_type      text NOT NULL,
  ref_id        uuid NOT NULL,
  narration     text NOT NULL,
  location_id   uuid,
  reversal_of   uuid REFERENCES journals(id),
  posted_by     uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, journal_no),
  UNIQUE (org_id, id)
);

CREATE TABLE journal_lines (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organisations(id),
  journal_id  uuid NOT NULL,
  account_id  uuid NOT NULL,
  debit       numeric(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit      numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  CHECK ((debit > 0) <> (credit > 0)),
  FOREIGN KEY (org_id, journal_id) REFERENCES journals(org_id, id),
  FOREIGN KEY (org_id, account_id) REFERENCES accounts(org_id, id)
);

-- journals must balance at commit time
CREATE FUNCTION check_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dr numeric; cr numeric; jid uuid;
BEGIN
  jid := COALESCE(NEW.journal_id, OLD.journal_id);
  SELECT COALESCE(sum(debit),0), COALESCE(sum(credit),0) INTO dr, cr FROM journal_lines WHERE journal_id = jid;
  IF dr <> cr OR dr = 0 THEN
    RAISE EXCEPTION 'journal % is not balanced (debit %, credit %)', jid, dr, cr USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_balanced AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();

-- ---------------------------------------------------------------- audit & idempotency
CREATE TABLE audit_logs (
  id           bigserial PRIMARY KEY,
  org_id       uuid NOT NULL REFERENCES organisations(id),
  actor_id     uuid,
  action       text NOT NULL,
  entity_type  text NOT NULL,
  entity_id    text,
  data         jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip           text,
  prev_hash    text NOT NULL,
  hash         text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX audit_logs_entity ON audit_logs (org_id, entity_type, entity_id);

CREATE TABLE sync_events (
  org_id        uuid NOT NULL REFERENCES organisations(id),
  device_id     uuid NOT NULL,
  client_txn_id text NOT NULL,
  kind          text NOT NULL,
  result        text NOT NULL CHECK (result IN ('APPLIED','DUPLICATE','REJECTED')),
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, device_id, client_txn_id, received_at)
);

-- ---------------------------------------------------------------- append-only guards
CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; post a reversing entry instead', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER inventory_ledger_append_only BEFORE UPDATE OR DELETE ON inventory_ledger FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER journal_lines_append_only BEFORE UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER journals_append_only BEFORE UPDATE OR DELETE ON journals FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER temperature_append_only BEFORE UPDATE OR DELETE ON temperature_readings FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER invoice_prints_append_only BEFORE UPDATE OR DELETE ON invoice_prints FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------- row-level security (tenant isolation)
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT table_name FROM information_schema.columns
           WHERE table_schema = 'public' AND column_name = 'org_id'
             AND table_name NOT IN ('organisations')
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
      WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
