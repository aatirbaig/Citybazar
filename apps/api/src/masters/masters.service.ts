import { Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../auth/context';
import { ProvisioningService } from './provisioning.service';
import { badRequest, notFound } from '../common/errors';
import { randomToken, sha256 } from '../auth/crypto';
import { z, uuid, positiveDecimal, nonNegDecimal } from '../common/validation';

export const LocationBody = z.object({ code: z.string().regex(/^[A-Z0-9-]{2,20}$/), name: z.string().min(2), type: z.enum(['STORE', 'WAREHOUSE']), stateCode: z.string().optional(), address: z.string().optional() });
export const StorageBody = z.object({
  locationId: uuid, code: z.string().regex(/^[A-Z0-9-]{2,30}$/), name: z.string().min(1),
  kind: z.enum(['AISLE', 'RACK', 'SHELF', 'BIN', 'FREEZER', 'CHILLER', 'FLOOR', 'COUNTER', 'QUARANTINE']),
  parentId: uuid.optional(), capacityUnits: positiveDecimal.optional(), tempMinC: z.number().optional(), tempMaxC: z.number().optional(),
  allocationNote: z.string().optional(),
});
export const TaxRateBody = z.object({ code: z.string().min(2), gstRate: nonNegDecimal, cessRate: nonNegDecimal.optional(), effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
export const ProductBody = z.object({
  sku: z.string().min(1), name: z.string().min(2), brand: z.string().optional(), hsnCode: z.string().optional(),
  baseUom: z.string(), taxRateId: uuid, mrp: nonNegDecimal.optional(), retailPrice: nonNegDecimal, wholesalePrice: nonNegDecimal.optional(),
  priceIncludesTax: z.boolean().default(true), isBatchTracked: z.boolean().default(true), isWeighed: z.boolean().default(false),
  isPerishable: z.boolean().default(false), maxCoverDays: z.number().int().positive().optional(), parentProductId: uuid.optional(),
  variantAttributes: z.record(z.string()).default({}),
  units: z.array(z.object({ uomCode: z.string(), factorToBase: positiveDecimal })).default([]),
  barcodes: z.array(z.object({ barcode: z.string().min(4), uomCode: z.string() })).default([]),
});
export const SupplierBody = z.object({ code: z.string().min(2), name: z.string().min(2), gstin: z.string().optional(), stateCode: z.string().optional(), phone: z.string().optional(), paymentTermsDays: z.number().int().min(0).default(0) });
export const VehicleBody = z.object({ registrationNo: z.string().min(4), description: z.string().optional() });
export const DriverBody = z.object({ name: z.string().min(2), phone: z.string().optional(), licenceNo: z.string().optional() });
export const CustomerBody = z.object({ phone: z.string().regex(/^\+?\d{10,13}$/), name: z.string().optional(), gstin: z.string().optional(), stateCode: z.string().optional(), isBusiness: z.boolean().default(false), creditLimit: nonNegDecimal.default('0'), marketingConsent: z.boolean().default(false) });
export const UserBody = z.object({ username: z.string().min(3), fullName: z.string().min(2), password: z.string().min(8), phone: z.string().optional(), roles: z.array(z.object({ roleCode: z.string(), locationId: uuid.nullable().default(null) })).min(1) });
export const DeviceBody = z.object({ locationId: uuid, kind: z.enum(['POS_TERMINAL', 'HANDHELD', 'OWNER_MOBILE', 'SENSOR_GATEWAY']), code: z.string().regex(/^[A-Z0-9]{1,8}$/), name: z.string().min(2) });

@Injectable()
export class MastersService {
  constructor(private readonly db: DbService, private readonly audit: AuditService, private readonly prov: ProvisioningService) {}

  private log(db: any, ctx: AuthContext, action: string, type: string, id: string, data: Record<string, unknown>) {
    return this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action, entityType: type, entityId: id, data, ip: ctx.ip });
  }

  createLocation(ctx: AuthContext, b: z.infer<typeof LocationBody>) {
    ctx.require('locations.write');
    return this.db.tx(ctx.orgId, async (db) => {
      const id = await this.prov.createLocation(db, ctx.orgId, b);
      await this.log(db, ctx, 'location.create', 'location', id, b);
      return { id };
    });
  }

  listLocations(ctx: AuthContext) {
    return this.db.tx(ctx.orgId, async (db) => (await db.query('SELECT id, code, name, type, state_code, is_active FROM locations ORDER BY type, code')).rows);
  }

  createStorage(ctx: AuthContext, b: z.infer<typeof StorageBody>) {
    ctx.require('locations.write', b.locationId);
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(
        `INSERT INTO storage_locations (org_id, location_id, code, name, kind, parent_id, capacity_units, temp_min_c, temp_max_c, allocation_note, qr_payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending') RETURNING id`,
        [ctx.orgId, b.locationId, b.code, b.name, b.kind, b.parentId ?? null, b.capacityUnits ?? null, b.tempMinC ?? null, b.tempMaxC ?? null, b.allocationNote ?? null]);
      const id = r.rows[0].id;
      const qr = `cbos://storage/${id}/${b.code}`;
      await db.query('UPDATE storage_locations SET qr_payload = $2 WHERE id = $1', [id, qr]);
      await this.log(db, ctx, 'storage.create', 'storage_location', id, b);
      return { id, qrPayload: qr };
    });
  }

  listStorage(ctx: AuthContext, locationId?: string) {
    return this.db.tx(ctx.orgId, async (db) => (await db.query(
      `SELECT sl.id, sl.location_id, sl.code, sl.name, sl.kind, sl.capacity_units, sl.temp_min_c, sl.temp_max_c, sl.allocation_note, sl.qr_payload,
              COALESCE(sum(sb.quantity), 0) AS units_stored
         FROM storage_locations sl LEFT JOIN stock_balances sb ON sb.storage_location_id = sl.id
        WHERE ($1::uuid IS NULL OR sl.location_id = $1) AND sl.is_active
        GROUP BY sl.id ORDER BY sl.code`, [locationId ?? null])).rows);
  }

  createTaxRate(ctx: AuthContext, b: z.infer<typeof TaxRateBody>) {
    ctx.require('catalog.write');
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query('INSERT INTO tax_rates (org_id, code, gst_rate, cess_rate, effective_from) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [ctx.orgId, b.code, b.gstRate, b.cessRate ?? '0', b.effectiveFrom]);
      await this.log(db, ctx, 'tax_rate.create', 'tax_rate', r.rows[0].id, b);
      return { id: r.rows[0].id };
    });
  }

  listTaxRates(ctx: AuthContext) {
    return this.db.tx(ctx.orgId, async (db) => (await db.query('SELECT * FROM tax_rates ORDER BY gst_rate')).rows);
  }

  createProduct(ctx: AuthContext, b: z.infer<typeof ProductBody>) {
    ctx.require('catalog.write');
    if (b.mrp && b.priceIncludesTax && Number(b.retailPrice) > Number(b.mrp)) throw badRequest('PRICE_ABOVE_MRP', 'Retail price cannot exceed MRP');
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(
        `INSERT INTO products (org_id, sku, name, brand, hsn_code, base_uom, tax_rate_id, mrp, retail_price, wholesale_price, price_includes_tax,
           is_batch_tracked, is_weighed, is_perishable, max_cover_days, parent_product_id, variant_attributes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
        [ctx.orgId, b.sku, b.name, b.brand ?? null, b.hsnCode ?? null, b.baseUom, b.taxRateId, b.mrp ?? null, b.retailPrice, b.wholesalePrice ?? null,
          b.priceIncludesTax, b.isBatchTracked, b.isWeighed, b.isPerishable, b.maxCoverDays ?? null, b.parentProductId ?? null, b.variantAttributes]);
      const id = r.rows[0].id;
      const units = new Map<string, string>([[b.baseUom, '1']]);
      for (const u of b.units) units.set(u.uomCode, u.factorToBase);
      for (const [code, f] of units) {
        await db.query('INSERT INTO product_units (org_id, product_id, uom_code, factor_to_base) VALUES ($1,$2,$3,$4)', [ctx.orgId, id, code, f]);
      }
      for (const bc of b.barcodes) {
        if (!units.has(bc.uomCode)) throw badRequest('UNIT_NOT_CONFIGURED', `Barcode unit ${bc.uomCode} is not a unit of this product`);
        await db.query('INSERT INTO product_barcodes (org_id, product_id, barcode, uom_code) VALUES ($1,$2,$3,$4)', [ctx.orgId, id, bc.barcode, bc.uomCode]);
      }
      await this.log(db, ctx, 'product.create', 'product', id, { sku: b.sku, name: b.name, retailPrice: b.retailPrice, mrp: b.mrp });
      return { id };
    });
  }

  searchProducts(ctx: AuthContext, q: string | undefined, limit = 50) {
    ctx.require('catalog.read');
    return this.db.tx(ctx.orgId, async (db) => (await db.query(
      `SELECT p.id, p.sku, p.name, p.brand, p.base_uom, p.mrp, p.retail_price, p.wholesale_price, p.hsn_code, t.gst_rate,
              p.is_perishable, p.max_cover_days, p.variant_attributes,
              COALESCE((SELECT json_agg(json_build_object('barcode', barcode, 'uom', uom_code)) FROM product_barcodes WHERE product_id = p.id), '[]') AS barcodes
         FROM products p JOIN tax_rates t ON t.id = p.tax_rate_id
        WHERE p.is_active AND ($1::text IS NULL OR lower(p.name) LIKE '%' || lower($1) || '%' OR p.sku = $1
              OR EXISTS (SELECT 1 FROM product_barcodes pb WHERE pb.product_id = p.id AND pb.barcode = $1))
        ORDER BY p.name LIMIT $2`, [q || null, Math.min(limit, 200)])).rows);
  }

  async byBarcode(ctx: AuthContext, barcode: string) {
    ctx.require('catalog.read');
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(
        `SELECT p.id, p.sku, p.name, pb.uom_code, pu.factor_to_base, p.retail_price, p.mrp, t.gst_rate
           FROM product_barcodes pb JOIN products p ON p.id = pb.product_id JOIN tax_rates t ON t.id = p.tax_rate_id
           JOIN product_units pu ON pu.product_id = p.id AND pu.uom_code = pb.uom_code
          WHERE pb.barcode = $1 AND p.is_active`, [barcode]);
      if (!r.rowCount) throw notFound('Barcode');
      return r.rows[0];
    });
  }

  private simpleInsert(ctx: AuthContext, perm: string, table: string, cols: string[], vals: unknown[], type: string) {
    ctx.require(perm);
    return this.db.tx(ctx.orgId, async (db) => {
      const ph = cols.map((_, i) => `$${i + 2}`).join(',');
      const r = await db.query(`INSERT INTO ${table} (org_id, ${cols.join(',')}) VALUES ($1, ${ph}) RETURNING id`, [ctx.orgId, ...vals]);
      await this.log(db, ctx, `${type}.create`, type, r.rows[0].id, Object.fromEntries(cols.map((c, i) => [c, vals[i]])));
      return { id: r.rows[0].id as string };
    });
  }

  createSupplier(ctx: AuthContext, b: z.infer<typeof SupplierBody>) {
    return this.simpleInsert(ctx, 'purchase.order', 'suppliers', ['code', 'name', 'gstin', 'state_code', 'phone', 'payment_terms_days'], [b.code, b.name, b.gstin ?? null, b.stateCode ?? null, b.phone ?? null, b.paymentTermsDays], 'supplier');
  }
  createVehicle(ctx: AuthContext, b: z.infer<typeof VehicleBody>) {
    return this.simpleInsert(ctx, 'locations.write', 'vehicles', ['registration_no', 'description'], [b.registrationNo.toUpperCase(), b.description ?? null], 'vehicle');
  }
  createDriver(ctx: AuthContext, b: z.infer<typeof DriverBody>) {
    return this.simpleInsert(ctx, 'locations.write', 'drivers', ['name', 'phone', 'licence_no'], [b.name, b.phone ?? null, b.licenceNo ?? null], 'driver');
  }
  createCustomer(ctx: AuthContext, b: z.infer<typeof CustomerBody>) {
    if (!ctx.hasAnywhere('pos.bill')) ctx.require('pos.bill');
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(
        `INSERT INTO customers (org_id, phone, name, gstin, state_code, is_business, credit_limit, marketing_consent, consent_updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $8 THEN now() END) RETURNING id`,
        [ctx.orgId, b.phone, b.name ?? null, b.gstin ?? null, b.stateCode ?? null, b.isBusiness, b.creditLimit, b.marketingConsent]);
      await this.log(db, ctx, 'customer.create', 'customer', r.rows[0].id, { isBusiness: b.isBusiness, creditLimit: b.creditLimit });
      return { id: r.rows[0].id };
    });
  }
  list(ctx: AuthContext, kind: 'suppliers' | 'vehicles' | 'drivers' | 'customers') {
    const perm = { suppliers: 'catalog.read', vehicles: 'inventory.read', drivers: 'inventory.read', customers: 'pos.bill' }[kind];
    if (!ctx.hasAnywhere(perm)) ctx.require(perm);
    return this.db.tx(ctx.orgId, async (db) => (await db.query(`SELECT * FROM ${kind} ORDER BY 1 LIMIT 500`)).rows);
  }

  createUser(ctx: AuthContext, b: z.infer<typeof UserBody>) {
    ctx.require('admin.users');
    return this.db.tx(ctx.orgId, async (db) => {
      const id = await this.prov.createUser(db, ctx.orgId, b);
      for (const r of b.roles) {
        const role = await db.query('SELECT id FROM roles WHERE code = $1', [r.roleCode]);
        if (!role.rowCount) throw notFound(`Role ${r.roleCode}`);
        await db.query('INSERT INTO user_roles (org_id, user_id, role_id, location_id) VALUES ($1,$2,$3,$4)', [ctx.orgId, id, role.rows[0].id, r.locationId]);
      }
      await this.log(db, ctx, 'user.create', 'user', id, { username: b.username, roles: b.roles });
      return { id };
    });
  }

  registerDevice(ctx: AuthContext, b: z.infer<typeof DeviceBody>) {
    ctx.require('admin.users');
    return this.db.tx(ctx.orgId, async (db) => {
      const key = randomToken();
      const r = await db.query(
        'INSERT INTO devices (org_id, location_id, kind, code, name, api_key_hash, registered_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [ctx.orgId, b.locationId, b.kind, b.code, b.name, sha256(key), ctx.userId]);
      await this.log(db, ctx, 'device.register', 'device', r.rows[0].id, { ...b });
      // the device key is shown once; only its hash is stored
      return { id: r.rows[0].id, deviceKey: key };
    });
  }
}
