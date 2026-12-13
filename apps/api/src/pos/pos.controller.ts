import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { Ctx } from '../auth/auth.guard';
import { AuthContext } from '../auth/context';
import { parse, z } from '../common/validation';
import * as P from './pos.service';

@Controller('pos')
export class PosController {
  constructor(private readonly s: P.PosService) {}
  @Post('shifts') open(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.openShift(c, parse(P.ShiftOpenBody, b)); }
  @Post('shifts/:id/close') close(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.s.closeShift(c, id, parse(P.ShiftCloseBody, b)); }
  @Post('invoices') invoice(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createInvoice(c, parse(P.InvoiceBody, b)); }
  @Get('invoices/:id') get(@Ctx() c: AuthContext, @Param('id') id: string) { return this.s.getInvoice(c, id); }
  @Post('invoices/:id/print') print(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.s.print(c, id, parse(P.PrintBody, b)); }
  @Post('payments/:id/confirm') confirm(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.s.confirmPayment(c, id, parse(z.object({ reference: z.string().min(4) }), b).reference); }
  @Post('returns') ret(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createReturn(c, parse(P.ReturnBody, b)); }
  @Get('terminals') terminals(@Ctx() c: AuthContext) { return this.s.terminals(c); }
  @Get('catalog') catalog(@Ctx() c: AuthContext, @Query('terminalId') t: string) { return this.s.catalog(c, t); }
  @Post('sync') sync(@Ctx() c: AuthContext, @Body() b: unknown) {
    const p = parse(z.object({ deviceId: z.string().uuid(), invoices: z.array(z.unknown()).max(200) }), b);
    return this.s.sync(c, p.deviceId, p.invoices.map((i) => parse(P.InvoiceBody, i)));
  }
}
