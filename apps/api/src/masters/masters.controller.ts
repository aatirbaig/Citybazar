import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { Ctx } from '../auth/auth.guard';
import { AuthContext } from '../auth/context';
import { parse } from '../common/validation';
import * as M from './masters.service';

@Controller()
export class MastersController {
  constructor(private readonly s: M.MastersService) {}
  @Post('locations') createLocation(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createLocation(c, parse(M.LocationBody, b)); }
  @Get('locations') locations(@Ctx() c: AuthContext) { return this.s.listLocations(c); }
  @Post('storage-locations') createStorage(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createStorage(c, parse(M.StorageBody, b)); }
  @Get('storage-locations') storage(@Ctx() c: AuthContext, @Query('locationId') l?: string) { return this.s.listStorage(c, l); }
  @Post('tax-rates') createTax(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createTaxRate(c, parse(M.TaxRateBody, b)); }
  @Get('tax-rates') taxes(@Ctx() c: AuthContext) { return this.s.listTaxRates(c); }
  @Post('products') createProduct(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createProduct(c, parse(M.ProductBody, b)); }
  @Get('products') products(@Ctx() c: AuthContext, @Query('q') q?: string) { return this.s.searchProducts(c, q); }
  @Get('products/barcode/:code') barcode(@Ctx() c: AuthContext, @Param('code') code: string) { return this.s.byBarcode(c, code); }
  @Post('suppliers') supplier(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createSupplier(c, parse(M.SupplierBody, b)); }
  @Get('suppliers') suppliers(@Ctx() c: AuthContext) { return this.s.list(c, 'suppliers'); }
  @Post('vehicles') vehicle(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createVehicle(c, parse(M.VehicleBody, b)); }
  @Get('vehicles') vehicles(@Ctx() c: AuthContext) { return this.s.list(c, 'vehicles'); }
  @Post('drivers') driver(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createDriver(c, parse(M.DriverBody, b)); }
  @Get('drivers') drivers(@Ctx() c: AuthContext) { return this.s.list(c, 'drivers'); }
  @Post('customers') customer(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createCustomer(c, parse(M.CustomerBody, b)); }
  @Get('customers') customers(@Ctx() c: AuthContext) { return this.s.list(c, 'customers'); }
  @Post('users') user(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.createUser(c, parse(M.UserBody, b)); }
  @Post('devices') device(@Ctx() c: AuthContext, @Body() b: unknown) { return this.s.registerDevice(c, parse(M.DeviceBody, b)); }
}
