import { Module, forwardRef } from '@nestjs/common';
import { AmazonModule } from '../amazon/amazon.module';
import { ClerkModule } from '../clerk/clerk.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PushModule } from '../push/push.module';
import { UsersModule } from '../users/users.module';
import { ClerkAuthGuard } from '../auth/clerk-auth.guard';
import { StockAlertsController } from './stock-alerts.controller';
import { StockAlertsScheduler } from './stock-alerts.scheduler';
import { StockAlertsService } from './stock-alerts.service';

@Module({
  imports: [
    PrismaModule,
    UsersModule,
    PushModule,
    ClerkModule,
    forwardRef(() => AmazonModule),
  ],
  controllers: [StockAlertsController],
  providers: [StockAlertsService, StockAlertsScheduler, ClerkAuthGuard],
  exports: [StockAlertsService],
})
export class StockAlertsModule {}
