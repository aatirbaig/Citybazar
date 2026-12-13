import { ProductUnit } from '@cbos/domain';
import { Db } from '../db/db.service';
import { AppError, notFound } from './errors';

export interface LocationRow { id: string; code: string; name: string; type: string; state_code: string | null }

export async function getLocation(db: Db, id: string): Promise<LocationRow> {
  const r = await db.query('SELECT id, code, name, type, state_code FROM locations WHERE id = $1 AND is_active', [id]);
  if (!r.rowCount) throw notFound('Location');
  return r.rows[0];
}

export async function getSystemLocation(db: Db, type: 'TRANSIT' | 'LOSS'): Promise<{ id: string; storageId: string }> {
  const r = await db.query(
    `SELECT l.id, sl.id AS storage_id FROM locations l JOIN storage_locations sl ON sl.location_id = l.id AND sl.kind = 'DEFAULT'
      WHERE l.type = $1 ORDER BY l.created_at LIMIT 1`, [type]);
  if (!r.rowCount) throw new AppError(500, 'MISCONFIGURED', `Organisation has no ${type} location`);
  return { id: r.rows[0].id, storageId: r.rows[0].storage_id };
}

export async function getDefaultStorage(db: Db, locationId: string): Promise<string> {
  const r = await db.query(`SELECT id FROM storage_locations WHERE location_id = $1 AND kind = 'DEFAULT'`, [locationId]);
  if (!r.rowCount) throw new AppError(500, 'MISCONFIGURED', 'Location has no default storage');
  return r.rows[0].id;
}

export async function assertStorageInLocation(db: Db, storageLocationId: string, locationId: string): Promise<void> {
  const r = await db.query('SELECT 1 FROM storage_locations WHERE id = $1 AND location_id = $2 AND is_active', [storageLocationId, locationId]);
  if (!r.rowCount) throw new AppError(400, 'INVALID_STORAGE_LOCATION', 'Storage location does not belong to this location');
}

export interface ProductRow {
  id: string; sku: string; name: string; base_uom: string; hsn_code: string | null; mrp: string | null;
  retail_price: string; wholesale_price: string | null; price_includes_tax: boolean; is_batch_tracked: boolean;
  is_perishable: boolean; gst_rate: string; cess_rate: string; units: ProductUnit[];
}

export async function getProduct(db: Db, id: string, asOf = new Date().toISOString().slice(0, 10)): Promise<ProductRow> {
  const r = await db.query(
    `SELECT p.*, t.gst_rate, t.cess_rate FROM products p JOIN tax_rates t ON t.id = p.tax_rate_id
      WHERE p.id = $1 AND p.is_active`, [id]);
  if (!r.rowCount) throw notFound('Product');
  const u = await db.query(
    `SELECT pu.uom_code AS code, pu.factor_to_base, u.allows_fraction FROM product_units pu JOIN uoms u ON u.code = pu.uom_code WHERE pu.product_id = $1`, [id]);
  void asOf;
  return { ...r.rows[0], units: u.rows.map((x) => ({ code: x.code, factorToBase: x.factor_to_base, allowsFraction: x.allows_fraction })) };
}

export const today = () => new Date().toISOString().slice(0, 10);
