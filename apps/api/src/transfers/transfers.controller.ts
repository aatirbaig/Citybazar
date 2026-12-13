import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { Ctx } from '../auth/auth.guard';
import { AuthContext } from '../auth/context';
import { parse, z } from '../common/validation';
import * as T from './transfers.service';

@Controller()
export class TransfersController {
  constructor(private readonly s: T.TransfersService) {}
  @Post('transfers') create(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.create(c, parse(T.CreateTransferBody, b)); }
  @Get('transfers') list(@Ctx() c: AuthContext, @Query('status') s?: string) { return this.s.list(c, s); }
  @Get('transfers/:id') detail(@Ctx() c: AuthContext, @Param('id') id: string) { return this.s.detail(c, id); }
  @Post('transfers/:id/approve') approve(@Ctx() c: AuthContext, @Param('id') id: string) { return this.s.approve(c, id); }
  @Post('transfers/:id/pick') pick(@Ctx() c: AuthContext, @Param('id') id: string) { return this.s.pick(c, id); }
  @Post('transfers/:id/dispatch') dispatch(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.s.dispatch(c, id, parse(T.DispatchBody, b)); }
  @Post('transfers/:id/receive') receive(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.s.receive(c, id, parse(T.ReceiveBody, b)); }
  @Post('transfers/:id/close') close(@Ctx() c: AuthContext, @Param('id') id: string) { return this.s.close(c, id); }
  @Post('transfers/:id/cancel') cancel(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.s.cancel(c, id, parse(z.object({ reason: z.string().min(5) }), b).reason); }
  @Get('discrepancies') discrepancies(@Ctx() c: AuthContext, @Query('status') s?: string) { return this.s.discrepancies(c, s); }
  @Post('discrepancies/:id/resolve') resolve(@Ctx() c: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.s.resolveDiscrepancy(c, id, parse(T.ResolveBody, b)); }
}
