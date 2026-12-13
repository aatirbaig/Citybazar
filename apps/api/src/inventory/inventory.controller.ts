import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { Ctx } from '../auth/auth.guard';
import { AuthContext } from '../auth/context';
import { parse, z } from '../common/validation';
import * as I from './inventory.service';
import { ApprovalsService, DecideBody } from '../approvals/approvals.service';
import { PurchasingService, PoBody, GrnBody } from '../purchasing/purchasing.service';
import { AuditService } from '../audit/audit.service';
import { DbService } from '../db/db.service';

@Controller()
export class InventoryController {
  constructor(private readonly s: I.InventoryService, private readonly approvals: ApprovalsService, private readonly purchasing: PurchasingService,
    private readonly audit: AuditService, private readonly db: DbService) {}

  @Get('inventory/balances') balances(@Ctx() c: AuthContext, @Query() q: Record<string, string>) { return this.s.balances(c, q); }
  @Get('inventory/products/:id/summary') summary(@Ctx() c: AuthContext, @Param('id') id: string) { return this.s.summary(c, id); }
  @Get('inventory/ledger') ledger(@Ctx() c: AuthContext, @Query() q: Record<string, string>) { return this.s.ledgerEntries(c, { ...q, limit: q.limit ? Number(q.limit) : undefined }); }
  @Get('inventory/locate') locate(@Ctx() c: AuthContext, @Query('q') q: string, @Query('locationId') l?: string) { return this.s.locate(c, q, l); }
  @Get('storage-locations/:id/contents') contents(@Ctx() c: AuthContext, @Param('id') id: string) { return this.s.storageContents(c, id); }
  @Post('storage-locations/:id/temperature-readings') temp(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.s.recordTemperature(c, id, parse(I.TemperatureBody, b)); }
  @Post('inventory/relocations') relocate(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.relocate(c, parse(I.RelocateBody, b)); }
  @Post('inventory/adjustments') adjust(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.requestAdjustment(c, parse(I.AdjustmentBody, b)); }
  @Post('inventory/expiry-sweep') sweep(@Ctx() c: AuthContext, @Body() b: unknown) {
    const p = parse(z.object({ locationId: z.string().uuid(), asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), b);
    return this.s.quarantineExpired(c, p.locationId, p.asOf);
  }

  @Get('approvals') pending(@Ctx() c: AuthContext) { return this.approvals.pending(c); }
  @Post('approvals/:id/decision') decide(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.approvals.decide(c, id, parse(DecideBody, b)); }
  @Get('notifications') notifications(@Ctx() c: AuthContext) { return this.approvals.notifications(c); }

  @Post('purchase-orders') po(@Ctx() c: AuthContext, @Body() b: unknown) { return this.purchasing.createPo(c, parse(PoBody, b)); }
  @Post('purchase-orders/:id/approve') approvePo(@Ctx() c: AuthContext, @Param('id') id: string) { return this.purchasing.approvePo(c, id); }
  @Post('goods-receipts') grn(@Ctx() c: AuthContext, @Body() b: unknown) { return this.purchasing.postGrn(c, parse(GrnBody, b)); }

  @Get('audit/verify') verify(@Ctx() c: AuthContext) {
    c.require('audit.read');
    return this.db.tx(c.orgId, (db) => this.audit.verify(db, c.orgId));
  }
}
