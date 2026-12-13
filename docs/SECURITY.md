# Security

## Implemented and tested
- **Tenant isolation**: PostgreSQL row-level security (FORCE) on every tenant table; API connects as a non-owner role without BYPASSRLS. Tested via API and raw SQL.
- **Authentication**: scrypt password hashing; 32-byte random session tokens stored only as SHA-256; expiry and revocation; account lockout after 5 failures (15 min); login rate limit.
- **Authorisation**: permission-based RBAC with per-location scope; every service call checks permission and location.
- **Separation of duties**: requester ≠ approver (transfers, POs, adjustments, approval requests in DB), loader/dispatcher ≠ receiver, custody-chain members cannot resolve discrepancies, manager overrides must be a different person with `pos.approve` at that location.
- **Tamper evidence**: append-only ledger, journals, prints, temperature readings and audit log (triggers + revoked privileges); hash-chained audit with verification endpoint (tamper detection tested).
- **Input validation**: zod schemas on every endpoint; decimals parsed as strings; parameterised SQL only.
- **Payments**: UPI/card cannot be CONFIRMED without a reference (code + DB constraint).
- **HTTP**: CORS allow-list, `x-powered-by` off; web adds X-Frame-Options DENY, nosniff, same-origin referrer.

## Not yet implemented (required before production)
- MFA (TOTP) for owner/manager accounts.
- POS device authentication with registered device keys (keys are issued and hashed; not enforced on `/pos/sync`).
- httpOnly cookie sessions via a backend-for-frontend (web currently uses `sessionStorage`).
- Distributed rate limiting (Redis), WAF/reverse proxy, TLS termination config.
- Encrypted backups, restore drills, PITR; secrets manager; key rotation.
- Secure file upload pipeline (invoices for OCR, evidence clips).
- Data retention and customer privacy tooling (consent field exists).
- Security audit / penetration test.

## Principles for upcoming modules
- CCTV feeds stay on the store LAN; never exposed publicly. No facial recognition by default. Suspicious events go to human review; the system never labels a person a thief.
- AI services get permission-scoped, read-only tool endpoints with minimal data; no unrestricted DB access; no unnecessary sensitive data sent to external providers.
