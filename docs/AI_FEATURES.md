# AI features

**Status: Not started.** Nothing AI-related is implemented or measured yet. This document records the design constraints so the core is built to support them.

## Non-negotiables
- AI never calculates bills, tax, payments, accounting balances or stock. Those stay in deterministic code (`packages/domain`, ledger).
- Answers come from permission-aware tool calls over verified records, and show date range, supporting rows, method and confidence. No invented figures.
- High-impact actions (purchases, refunds, price changes, campaigns, money movement) are drafted as approval requests for a human.
- No accusations: security findings are "review events".
- Accuracy is claimed only after measurement against real outcomes (forecast error vs actual sales; OCR field accuracy on labelled invoices; vision precision/recall on authorised labelled footage).

## Planned order
1. **Business assistant (English/Hindi/Marathi)** over read-only tools: sales by day/location, gross profit, transfers with mismatches, expiring stock, dead stock value. Built on the existing dashboard queries.
2. **Statistical forecasting baseline** (moving averages, seasonal naive, Croston for intermittent) per SKU/location before ML; respects shelf life, `max_cover_days`, capacity and lead time; outputs draft POs for approval.
3. **Supplier invoice OCR** → draft GRN with confidence per field and product matching; staff confirm before anything posts.
4. **Procurement optimiser**: effective landed cost including free-stock schemes (GRN already computes effective unit cost), freight, rebates, terms.
5. **Margin-aware offers and basket analysis**, campaign drafting with consent checks.
6. **Caelion Vision**: anonymous detection/tracking, POS correlation, human review queue (local inference; model licences validated first).

## Data the core already captures for AI
Batch cost and expiry, every movement with user and reference, invoices with COGS by batch, payment methods, discrepancies with value and resolution, temperature readings with provenance, customer consent flags.
