import { Controller, Get, Query } from '@nestjs/common';
import { Ctx } from '../auth/auth.guard';
import { AuthContext } from '../auth/context';
import { DbService } from '../db/db.service';

/** Owner command-centre numbers. Every figure is a direct query over posted records. */
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly db: DbService) {}

  @Get('summary')
  summary(@Ctx() ctx: AuthContext, @Query('date') date?: string) {
    if (!ctx.hasAnywhere('reports.read')) ctx.require('reports.read');
    const locs = ctx.locationsFor('reports.read');
    const day = date ?? new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10); // business day in IST
    return this.db.tx(ctx.orgId, async (db) => {
      const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
      const sales = await q(
        `SELECT l.code AS location, si.channel, count(*)::int AS bills, sum(si.grand_total) AS revenue, sum(si.taxable_value) AS taxable,
                sum((SELECT coalesce(sum(cost_amount),0) FROM sales_invoice_items WHERE invoice_id = si.id)) AS cost
           FROM sales_invoices si JOIN locations l ON l.id = si.location_id
          WHERE si.status = 'POSTED' AND (si.billed_at AT TIME ZONE 'Asia/Kolkata')::date = $1 AND ($2::uuid[] IS NULL OR si.location_id = ANY($2))
          GROUP BY l.code, si.channel ORDER BY l.code, si.channel`, [day, locs]);
      const payments = await q(
        `SELECT p.method, p.status, sum(p.amount) AS amount FROM payments p JOIN sales_invoices si ON si.id = p.invoice_id
          WHERE (si.billed_at AT TIME ZONE 'Asia/Kolkata')::date = $1 AND ($2::uuid[] IS NULL OR si.location_id = ANY($2)) GROUP BY p.method, p.status`, [day, locs]);
      const stock = await q(
        `SELECT l.code AS location, l.type, sb.status, round(sum(sb.quantity * b.unit_cost), 2) AS value
           FROM stock_balances sb JOIN batches b ON b.id = sb.batch_id JOIN locations l ON l.id = sb.location_id
          WHERE sb.quantity > 0 GROUP BY l.code, l.type, sb.status ORDER BY l.code`);
      const discrepancies = (await q(
        `SELECT count(*)::int AS open, coalesce(sum(value) FILTER (WHERE kind = 'TRANSFER_SHORTAGE'),0) AS shortage_value FROM discrepancies WHERE status <> 'RESOLVED'`))[0];
      const transfers = await q(`SELECT status, count(*)::int AS n FROM transfer_orders WHERE status NOT IN ('CLOSED','CANCELLED') GROUP BY status`);
      const expiring = await q(
        `SELECT p.name, b.batch_no, b.expiry_date::text, l.code AS location, sum(sb.quantity) AS quantity, round(sum(sb.quantity * b.unit_cost),2) AS value
           FROM stock_balances sb JOIN batches b ON b.id = sb.batch_id JOIN products p ON p.id = sb.product_id JOIN locations l ON l.id = sb.location_id
          WHERE sb.status = 'AVAILABLE' AND sb.quantity > 0 AND b.expiry_date <= $1::date + 30
          GROUP BY p.name, b.batch_no, b.expiry_date, l.code ORDER BY b.expiry_date LIMIT 20`, [day]);
      const approvals = (await q(`SELECT count(*)::int AS n FROM approval_requests WHERE status = 'PENDING'`))[0].n;
      const pendingElectronic = (await q(`SELECT coalesce(sum(amount),0) AS v, count(*)::int AS n FROM payments WHERE status = 'PENDING' AND method IN ('UPI','CARD')`))[0];
      return { businessDate: day, timezone: 'Asia/Kolkata', sales, payments, stockValueAtCost: stock, openDiscrepancies: discrepancies, activeTransfers: transfers,
        expiringWithin30Days: expiring, pendingApprovals: approvals, unconfirmedElectronicPayments: pendingElectronic,
        methodology: 'Revenue = posted invoice grand totals; cost = FEFO batch cost of goods sold; stock value = quantity x verified batch unit cost.' };
    });
  }
}
