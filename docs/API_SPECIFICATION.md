# API specification (v1)

Base path `/api/v1`. JSON. Auth: `Authorization: Bearer <token>` from `POST /auth/login`. Decimals are sent as strings. Errors: `{ "error": { "code", "message", "details" } }` with 400 validation, 401 unauthenticated, 403 forbidden/approval, 404, 409 conflict/insufficient stock/duplicate state, 422 business rule, 423 locked, 429 rate limited.

## Auth
| Method | Path | Notes |
|---|---|---|
| POST | /auth/login | `{orgCode, username, password}` → `{token, expiresAt, user}`; lockout after 5 failures |
| POST | /auth/logout | revokes session |
| GET | /auth/me | permissions and location scopes |

## Master data
POST/GET `/locations`, `/storage-locations?locationId=`, `/tax-rates`, `/products?q=`, `/suppliers`, `/vehicles`, `/drivers`, `/customers`; GET `/products/barcode/:code`; POST `/users` (with role + location), POST `/devices` (returns device key once).

## Inventory
| GET | /inventory/balances?locationId&productId&status | batch-level balances |
|---|---|---|
| GET | /inventory/products/:id/summary | on hand, reserved, in transit, blocked, lost per location |
| GET | /inventory/ledger?productId&locationId&refId&limit | movements with user and references |
| GET | /inventory/locate?q= | rack/freezer + batch + FEFO pick sequence |
| GET | /storage-locations/:id/contents | contents, capacity, recorded temperatures |
| POST | /storage-locations/:id/temperature-readings | manual reading; excursion → alert |
| POST | /inventory/relocations | move between racks/freezers (capacity checked) |
| POST | /inventory/adjustments | creates approval request |
| POST | /inventory/expiry-sweep | moves expired stock to EXPIRED |
| GET/POST | /approvals, /approvals/:id/decision | decide (not your own) |
| GET | /notifications | alerts for your permissions |

## Purchasing
POST `/purchase-orders`, POST `/purchase-orders/:id/approve`, POST `/goods-receipts` (idempotent with `clientTxnId`).

## Transfers
POST `/transfers` · GET `/transfers?status=` · GET `/transfers/:id` · POST `/transfers/:id/approve` · `/pick` · `/dispatch` `{vehicleId, driverId, driverAckName, sealNo, packageCount, lines[{lineId, dispatchedQty}]}` · `/receive` `{packageCount, sealIntact, driverAckName, lines[{lineId, receivedGoodQty, receivedDamagedQty, storageLocationId}]}` → includes `reconciliation` · `/close` (409 `DISCREPANCY_OPEN` while unresolved) · `/cancel`.
GET `/discrepancies?status=` · POST `/discrepancies/:id/resolve` `{resolution, notes, storageLocationId?, evidence[]}`.

## POS
| POST | /pos/shifts | open with opening cash |
|---|---|---|
| POST | /pos/shifts/:id/close | counted cash → expected, variance |
| GET | /pos/terminals | terminals you may bill on + open shift |
| GET | /pos/catalog?terminalId | snapshot for offline POS |
| POST | /pos/invoices | `{clientTxnId, terminalId, shiftId, channel, customerId?, lines[{barcode or productId, uomCode?, quantity, discount?}], payments[], managerOverride?}`; idempotent |
| GET | /pos/invoices/:id | invoice with GST breakdown |
| POST | /pos/invoices/:id/print | ORIGINAL first, DUPLICATE needs reason; returns thermal text |
| POST | /pos/payments/:id/confirm | confirm pending UPI/card with reference |
| POST | /pos/returns | quantity-capped; credit note; idempotent |
| POST | /pos/sync | `{deviceId, invoices[]}` → per invoice APPLIED / DUPLICATE / REJECTED |

## Reporting & audit
GET `/dashboard/summary?date=` (sales, payments, stock value, discrepancies, expiring stock, approvals, with methodology) · GET `/audit/verify` · GET `/health` (public).
