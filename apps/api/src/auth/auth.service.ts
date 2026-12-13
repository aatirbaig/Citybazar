import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config';
import { Db, DbService } from '../db/db.service';
import { AppError, forbidden } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from './context';
import { randomToken, sha256, verifyPassword } from './crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalidLogin = () => new AppError(401, 'INVALID_CREDENTIALS', 'Invalid organisation, username or password');

export async function loadGrants(db: Db, userId: string): Promise<Map<string, Set<string>>> {
  const r = await db.query(
    `SELECT rp.permission_code, ur.location_id
       FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
      WHERE ur.user_id = $1`, [userId]);
  const grants = new Map<string, Set<string>>();
  for (const row of r.rows) {
    const set = grants.get(row.permission_code) ?? new Set<string>();
    set.add(row.location_id ?? '*');
    grants.set(row.permission_code, set);
  }
  return grants;
}

@Injectable()
export class AuthService {
  constructor(private readonly db: DbService, private readonly audit: AuditService, @Inject(APP_CONFIG) private readonly cfg: AppConfig) {}

  async login(orgCode: string, username: string, password: string, meta: { ip?: string; userAgent?: string }) {
    const org = await this.db.pool.query('SELECT id FROM organisations WHERE code = $1', [orgCode]);
    if (!org.rowCount) throw invalidLogin();
    const orgId: string = org.rows[0].id;
    // A failed attempt must persist its counter, so the check runs in its own transaction
    const outcome = await this.db.tx(orgId, async (db) => {
      const u = await db.query('SELECT * FROM users WHERE username = $1 FOR UPDATE', [username.toLowerCase()]);
      const user = u.rows[0];
      if (!user || !user.is_active) return { ok: false as const };
      if (user.locked_until && new Date(user.locked_until) > new Date()) {
        return { ok: false as const, locked: true };
      }
      if (!(await verifyPassword(password, user.password_hash))) {
        const failures = user.failed_logins + 1;
        const lock = failures >= this.cfg.loginMaxFailures;
        await db.query(
          `UPDATE users SET failed_logins = $2, locked_until = CASE WHEN $3 THEN now() + make_interval(mins => $4) ELSE locked_until END WHERE id = $1`,
          [user.id, lock ? 0 : failures, lock, this.cfg.loginLockMinutes]);
        await this.audit.record(db, { orgId, actorId: user.id, action: lock ? 'auth.locked' : 'auth.login_failed', entityType: 'user', entityId: user.id, ip: meta.ip });
        return { ok: false as const };
      }
      const token = randomToken();
      const s = await db.query(
        `INSERT INTO sessions (org_id, user_id, token_hash, ip, user_agent, expires_at)
         VALUES ($1,$2,$3,$4,$5, now() + make_interval(hours => $6)) RETURNING id, expires_at`,
        [orgId, user.id, sha256(token), meta.ip ?? null, meta.userAgent ?? null, this.cfg.sessionTtlHours]);
      await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);
      await this.audit.record(db, { orgId, actorId: user.id, action: 'auth.login', entityType: 'session', entityId: s.rows[0].id, ip: meta.ip });
      return { ok: true as const, token: `${orgId}.${token}`, expiresAt: s.rows[0].expires_at, user: { id: user.id, username: user.username, fullName: user.full_name } };
    });
    if (!outcome.ok) {
      if ('locked' in outcome && outcome.locked) throw new AppError(423, 'ACCOUNT_LOCKED', 'Too many failed attempts; account temporarily locked');
      throw invalidLogin();
    }
    return outcome;
  }

  /** Resolves a bearer token "<orgId>.<secret>" into an AuthContext. */
  async authenticate(bearer: string, ip?: string): Promise<AuthContext> {
    const dot = bearer.indexOf('.');
    const orgId = bearer.slice(0, dot);
    const secret = bearer.slice(dot + 1);
    if (dot < 0 || !UUID_RE.test(orgId) || !secret) throw new AppError(401, 'UNAUTHENTICATED', 'Invalid session');
    return this.db.tx(orgId, async (db) => {
      const s = await db.query(
        `SELECT s.id, s.user_id, u.username FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.is_active`, [sha256(secret)]);
      if (!s.rowCount) throw new AppError(401, 'UNAUTHENTICATED', 'Session expired or revoked');
      const grants = await loadGrants(db, s.rows[0].user_id);
      return new AuthContext(orgId, s.rows[0].user_id, s.rows[0].username, grants, s.rows[0].id, ip);
    });
  }

  async logout(ctx: AuthContext) {
    await this.db.tx(ctx.orgId, async (db) => {
      await db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [ctx.sessionId]);
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'auth.logout', entityType: 'session', entityId: ctx.sessionId });
    });
  }

  /**
   * Manager override: a second person authorises a sensitive POS action with their own
   * credentials at the counter. The approver must differ from the acting user.
   */
  async verifyOverride(db: Db, ctx: AuthContext, override: { username: string; password: string } | undefined, permission: string, locationId: string): Promise<string> {
    if (!override) throw new AppError(403, 'APPROVAL_REQUIRED', `This action requires approval (${permission})`);
    const u = await db.query('SELECT id, password_hash, is_active FROM users WHERE username = $1', [override.username.toLowerCase()]);
    const user = u.rows[0];
    if (!user || !user.is_active || !(await verifyPassword(override.password, user.password_hash))) {
      throw new AppError(403, 'APPROVAL_INVALID', 'Approver credentials are invalid');
    }
    if (user.id === ctx.userId) throw forbidden('You cannot approve your own action');
    const grants = await loadGrants(db, user.id);
    const g = grants.get(permission);
    if (!g || !(g.has('*') || g.has(locationId))) throw new AppError(403, 'APPROVAL_INVALID', 'Approver lacks the required permission');
    return user.id;
  }
}
