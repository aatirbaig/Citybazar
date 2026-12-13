# Vasy.ai migration plan

**Status: Not started.** No Vasy data has been accessed. Nothing will be imported without the owner's approval, and the existing POS keeps running until acceptance.

| Stage | Action | Output / check |
|---|---|---|
| 1 | Confirm authorised export options from Vasy (CSV/Excel) | List of exports and fields |
| 2 | Export product catalogue | SKU, name, HSN, MRP, prices, tax, units |
| 3 | Import and validate barcodes | Duplicate/invalid barcode report |
| 4 | Import opening stock | Posted as `OPENING` ledger movements per batch/location, never as overwritten balances |
| 5 | Import suppliers and customers | Dedup on phone/GSTIN |
| 6 | Opening balances | Journals approved by accountant |
| 7 | Receivables and payables | Per-party opening entries |
| 8 | Map taxes, units, categories | Mapping sheet signed off |
| 9 | Validate history where available | Sample reconciliation |
| 10 | Physical stock count | Counted vs imported variance report |
| 11 | Parallel billing | Same bills in both systems for a fixed period |
| 12 | Reconcile sales, tax, payments, stock | Daily comparison report |
| 13 | Staff training | Cashiers, warehouse, managers |
| 14 | Owner and accountant approval | Written sign-off |
| 15 | Controlled cutover | Rollback plan; Vasy kept read-only for reference |

Tooling to build: CSV import endpoints with dry-run validation reports, an `OPENING` movement importer, and reconciliation reports.
