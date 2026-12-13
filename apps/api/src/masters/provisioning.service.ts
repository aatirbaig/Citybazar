import { Injectable } from '@nestjs/common';
import { Db } from '../db/db.service';
import { hashPassword } from '../auth/crypto';

export const ROLE_TEMPLATES: Record<string, { name: string; permissions: string[] | '*' }> = {
  OWNER: { name: 'Owner', permissions: '*' },
  STORE_MANAGER: { name: 'Store manager', permissions: ['catalog.read', 'catalog.write', 'inventory.read', 'inventory.adjust.request', 'inventory.adjust.approve', 'inventory.move', 'inventory.temperature.record', 'purchase.order', 'purchase.receive', 'transfer.request', 'transfer.approve', 'transfer.receive', 'discrepancy.read', 'discrepancy.resolve', 'pos.bill', 'pos.shift', 'pos.return', 'pos.approve', 'pos.payment.confirm', 'reports.read', 'approvals.decide'] },
  WAREHOUSE_MANAGER: { name: 'Warehouse manager', permissions: ['catalog.read', 'inventory.read', 'inventory.adjust.request', 'inventory.move', 'inventory.temperature.record', 'purchase.order', 'purchase.receive', 'transfer.request', 'transfer.approve', 'transfer.dispatch', 'transfer.receive', 'discrepancy.read', 'reports.read', 'pos.bill', 'pos.shift', 'pos.approve'] },
  WAREHOUSE_STAFF: { name: 'Warehouse staff', permissions: ['catalog.read', 'inventory.read', 'inventory.move', 'inventory.temperature.record', 'purchase.receive', 'transfer.dispatch', 'transfer.receive'] },
  RECEIVING_CLERK: { name: 'Receiving clerk', permissions: ['catalog.read', 'inventory.read', 'transfer.receive', 'purchase.receive'] },
  CASHIER: { name: 'Cashier', permissions: ['catalog.read', 'pos.bill', 'pos.shift', 'pos.return'] },
  AUDITOR: { name: 'Auditor', permissions: ['catalog.read', 'inventory.read', 'discrepancy.read', 'reports.read', 'audit.read'] },
};

export const DEFAULT_ACCOUNTS: Array<[string, string, string]> = [
  ['1000', 'Cash in hand', 'ASSET'], ['1010', 'Electronic payments clearing (UPI/Card)', 'ASSET'],
  ['1100', 'Accounts receivable', 'ASSET'], ['1200', 'Inventory', 'ASSET'], ['1300', 'Recoverable from staff / transporter', 'ASSET'],
  ['2000', 'Accounts payable', 'LIABILITY'], ['2100', 'Output CGST', 'LIABILITY'], ['2101', 'Output SGST', 'LIABILITY'],
  ['2102', 'Output IGST', 'LIABILITY'], ['2103', 'Output cess', 'LIABILITY'], ['2200', 'Customer store credit', 'LIABILITY'],
  ['4000', 'Sales', 'INCOME'], ['4900', 'Round off', 'INCOME'], ['5000', 'Cost of goods sold', 'EXPENSE'],
  ['5100', 'Inventory shrinkage and transit loss', 'EXPENSE'], ['5110', 'Damaged stock write-off', 'EXPENSE'],
];

export interface ProvisionInput {
  code: string; name: string; stateCode: string; gstin?: string;
  owner: { username: string; fullName: string; password: string };
  settings?: Record<string, unknown>;
}

/** Creates a tenant with system locations, roles, chart of accounts and an owner. */
@Injectable()
export class ProvisioningService {
  async provision(db: Db, input: ProvisionInput) {
    const settings = { separationOfDuties: true, posDiscountApprovalPercent: 10, refundApprovalAbove: 500, roundToRupee: true, ...input.settings };
    const org = await db.query(
      'INSERT INTO organisations (code, name, gstin, state_code, settings) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [input.code, input.name, input.gstin ?? null, input.stateCode, settings]);
    const orgId: string = org.rows[0].id;
    await db.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    for (const [code, name, type] of [['TRANSIT', 'Goods in transit', 'TRANSIT'], ['LOSS', 'Written-off / lost stock', 'LOSS']]) {
      await this.createLocation(db, orgId, { code, name, type });
    }
    const allPerms = (await db.query('SELECT code FROM permissions')).rows.map((r) => r.code as string);
    const roleIds: Record<string, string> = {};
    for (const [code, t] of Object.entries(ROLE_TEMPLATES)) {
      const r = await db.query('INSERT INTO roles (org_id, code, name) VALUES ($1,$2,$3) RETURNING id', [orgId, code, t.name]);
      roleIds[code] = r.rows[0].id;
      for (const p of t.permissions === '*' ? allPerms : t.permissions) {
        await db.query('INSERT INTO role_permissions (org_id, role_id, permission_code) VALUES ($1,$2,$3)', [orgId, r.rows[0].id, p]);
      }
    }
    for (const [code, name, type] of DEFAULT_ACCOUNTS) {
      await db.query('INSERT INTO accounts (org_id, code, name, type) VALUES ($1,$2,$3,$4)', [orgId, code, name, type]);
    }
    const ownerId = await this.createUser(db, orgId, input.owner);
    await db.query('INSERT INTO user_roles (org_id, user_id, role_id) VALUES ($1,$2,$3)', [orgId, ownerId, roleIds.OWNER]);
    return { orgId, ownerId, roleIds };
  }

  async createLocation(db: Db, orgId: string, l: { code: string; name: string; type: string; stateCode?: string; address?: string }) {
    const r = await db.query(
      'INSERT INTO locations (org_id, code, name, type, state_code, address) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [orgId, l.code, l.name, l.type, l.stateCode ?? null, l.address ?? null]);
    const id = r.rows[0].id;
    await db.query(
      `INSERT INTO storage_locations (org_id, location_id, code, name, kind, qr_payload) VALUES ($1,$2,'DEFAULT','Unassigned / default','DEFAULT',$3)`,
      [orgId, id, `cbos://storage/${id}/DEFAULT`]);
    return id as string;
  }

  async createUser(db: Db, orgId: string, u: { username: string; fullName: string; password: string; phone?: string }) {
    const r = await db.query(
      'INSERT INTO users (org_id, username, full_name, phone, password_hash) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [orgId, u.username.toLowerCase(), u.fullName, u.phone ?? null, await hashPassword(u.password)]);
    return r.rows[0].id as string;
  }
}
