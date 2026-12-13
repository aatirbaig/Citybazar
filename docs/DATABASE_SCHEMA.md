# Database schema

Source of truth: `apps/api/migrations/*.sql`. PostgreSQL 16. Every tenant table has `org_id` and an RLS policy `org_id = current_setting('app.org_id')`. Money `NUMERIC(14,2)`, quantities `NUMERIC(18,3)` in product base units, costs `NUMERIC(14,4)`.

## Implemented tables
**Tenancy & access:** organisations · locations (STORE, WAREHOUSE, TRANSIT, LOSS) · storage_locations (RACK, SHELF, BIN, FREEZER, CHILLER, … with capacity, temperature range, allocation note, QR payload) · users · roles · permissions · role_permissions · user_roles (optional location scope) · devices (POS terminals etc.) · sessions

**Catalogue:** uoms · tax_rates (effective-dated) · categories · products (variants via parent_product_id + variant_attributes, MRP, retail/wholesale price, perishability, max cover days) · product_units (factor to base) · product_barcodes (multiple per product, per unit)

**Parties:** suppliers · customers (credit limit, marketing consent)

**Inventory:** batches (expiry, verified unit cost) · stock_balances (`CHECK quantity >= 0`, `reserved <= quantity`) · inventory_ledger (append-only) · stock_reservations · temperature_readings (append-only; SENSOR needs device, MANUAL needs person)

**Procurement:** purchase_orders · purchase_order_items · goods_receipts (idempotent client_txn_id) · goods_receipt_items (accepted, rejected, free qty, effective cost)

**Logistics:** vehicles · drivers · transfer_orders · transfer_items · transfer_lines (per batch: picked, dispatched, received good, received damaged) · transfer_dispatches (trip, vehicle, driver, loader, dispatcher, seal, packages) · transfer_receipts

**Control:** discrepancies (kind, value at cost, resolution, evidence; resolved ⇔ resolver set) · tasks · approval_requests (no self-approval constraint) · notifications

**POS & sales:** document_sequences · cashier_shifts (one open per terminal) · sales_invoices (unique invoice_no and client_txn_id; totals must balance) · sales_invoice_items · sales_invoice_item_batches (COGS, returned qty) · payments (CONFIRMED electronic payments need a reference) · invoice_prints (append-only; duplicates need a reason) · sales_returns · sales_return_items

**Accounting:** accounts · journals (append-only) · journal_lines (append-only, one-sided lines, deferred balance trigger)

**Audit & sync:** audit_logs (hash chain, append-only) · sync_events

## Planned tables (not yet created)
loyalty_accounts, loyalty_transactions, promotions, campaigns, expenses, cctv_cameras, security_events, evidence_clips, ai_recommendations, price_lists, supplier_schemes, stock_counts, bank_statements. They will be added by new migrations when their modules are built, so that no table exists without code and tests behind it.

## Integrity rules enforced in the database
- Negative stock impossible (CHECK), reserved never above on-hand.
- Ledger, audit, journals, prints, temperature readings: UPDATE/DELETE blocked by trigger and revoked from the app role.
- Journals must balance at commit.
- Invoice totals: taxable + taxes + round-off = grand total.
- Approver ≠ requester on approval requests.
- One open shift per terminal; unique invoice numbers and idempotency keys per tenant.
