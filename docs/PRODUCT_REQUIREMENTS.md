# Product requirements (summary)

Product: **City Bazar OS** by Caelion. First customer: City Bazar, Chiplun (supermarket, warehouse with retail counter, FMCG/beverage distribution). Goal: fully replace Vasy.ai with zero runtime dependency, then offer the platform as multi-tenant SaaS.

Strategic order: **prevent financial leakage → optimise operations → grow sales.** Build order: reliability → intelligence → scale.

## Owner problems and how the product addresses them
| Problem | Requirement | Status |
|---|---|---|
| A. Warehouse accountability | Every movement on an append-only ledger with source, destination, quantity, unit, user, time and reference | Tested |
| B. Transport losses (40 sent / 38 received) | Custody chain with transit stock, blind receiving, automatic reconciliation, valued discrepancies, investigation, no silent closure | Tested |
| C. Freezer/storage search | Freezer/rack IDs, QR payloads, configurable allocations, product finder with FEFO pick order, capacity | Tested (QR printing not built) |
| D. Excess inventory for sensitive goods | `max_cover_days` per product (e.g. 7–10 days), expiry tracking and sweep; forecasting later | Data model implemented; recommendations Not started |
| E. Warehouse retail counter separate | `WAREHOUSE_COUNTER` channel on warehouse terminals, separate from store sales and transfers | Tested |
| F. Supplier schemes and returns | Free-stock schemes lower effective GRN cost; purchase returns, rebates and scheme tracking pending confirmation of supplier workflows | Partly implemented |
| G. Security and leakage | RBAC, location scope, separation of duties, manager overrides, duplicate-print audit, hash-chained audit log; CCTV later | Implemented/Tested; CCTV Not started |

## Modules (27 in the brief)
Phase 1–2 core (this PR): POS, product information, inventory, warehouse, rack/freezer mapping, procurement (PO/GRN), stock transfers, logistics accountability, security & audit (partial), accounting (posting only), multi-branch data model.

Later phases: supplier management depth, B2B/wholesale, CRM, loyalty, GST reporting, employee/expense, AI BI and agents, AI marketing and sales growth, CCTV loss prevention, online store, WhatsApp commerce, delivery, owner mobile app, SaaS administration. See DEVELOPMENT_STATUS.md for current state of each.

## Open questions for the owner (Phase 0 discovery)
1. Export formats available from Vasy (CSV/Excel?), SKU and barcode count.
2. Billing hardware: scanners, thermal printers (model), weighing scale (model/protocol), cash drawers, number of counters.
3. Exact supplier scheme and return workflows (free goods, rebates, credit notes).
4. Accounting requirements and the accountant who will validate GST treatment and rounding.
5. Freezer list and current flavour allocation; whether IoT temperature sensors exist.
6. Who loads, drives and receives today; who should approve transfers and resolve discrepancies.
