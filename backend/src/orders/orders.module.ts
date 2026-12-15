import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { UsersModule } from '../users/users.module';
import { OrdersApiKeyController } from './orders-api-key.controller';
import { OrdersExportService } from './orders-export.service';

@Module({
  imports: [PrismaModule, UsersModule],
  controllers: [OrdersApiKeyController],
  providers: [OrdersExportService],
})
export class OrdersModule {}
