import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { APP_CONFIG, AppConfig, loadConfig } from './config';
import { DbService } from './db/db.service';
import { AllExceptionsFilter } from './common/errors';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { AuthController } from './auth/auth.controller';
import { AuditService } from './audit/audit.service';
import { LedgerService } from './inventory/ledger.service';
import { InventoryService } from './inventory/inventory.service';
import { InventoryController } from './inventory/inventory.controller';
import { MastersService } from './masters/masters.service';
import { MastersController } from './masters/masters.controller';
import { ProvisioningService } from './masters/provisioning.service';
import { PostingService } from './accounting/posting.service';
import { PurchasingService } from './purchasing/purchasing.service';
import { NotificationsService } from './approvals/notifications.service';
import { ApprovalsService } from './approvals/approvals.service';
import { TransfersService } from './transfers/transfers.service';
import { TransfersController } from './transfers/transfers.controller';
import { PosService } from './pos/pos.service';
import { PosController } from './pos/pos.controller';
import { DashboardController } from './dashboard/dashboard.controller';
import { HealthController } from './health.controller';

export function buildModule(config?: AppConfig) {
  @Module({
    controllers: [HealthController, AuthController, MastersController, InventoryController, TransfersController, PosController, DashboardController],
    providers: [
      { provide: APP_CONFIG, useValue: config ?? loadConfig() },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
      DbService, AuthService, AuditService, LedgerService, InventoryService, MastersService, ProvisioningService, PostingService,
      PurchasingService, NotificationsService, ApprovalsService, TransfersService, PosService,
    ],
  })
  class AppModule {}
  return AppModule;
}
