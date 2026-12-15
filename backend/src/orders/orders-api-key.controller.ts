import {
  BadRequestException,
  Controller,
  Get,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { OrdersExportService } from './orders-export.service';
import {
  parseFilter,
  parseOrdersExportCursor,
  parseOrdersExportTake,
  resolveWindow,
} from './orders-export.util';

/**
 * Server-to-server, READ-ONLY orders endpoint (no Clerk JWT).
 * Auth: `x-api-key: ${SELLERBUNKER_API_KEY}`; org is fixed by SELLERBUNKER_API_ORG_ID
 * (callers cannot choose an org). Buyer PII is never returned.
 */
@Controller('orders')
@UseGuards(ApiKeyGuard)
export class OrdersApiKeyController {
  constructor(private readonly orders: OrdersExportService) {}

  /**
   * GET /api/orders/export-api-key?since=<ISO>&until=<ISO>&take=100&cursor=<orderItemId>&sku=&asin=
   */
  @Get('export-api-key')
  async exportApiKey(
    @Query('since') since?: string,
    @Query('until') until?: string,
    @Query('take') take?: string,
    @Query('cursor') cursor?: string,
    @Query('sku') sku?: string,
    @Query('asin') asin?: string,
  ) {
    const orgId = (process.env.SELLERBUNKER_API_ORG_ID ?? '').trim();
    if (!orgId) {
      throw new BadRequestException('SELLERBUNKER_API_ORG_ID is required');
    }
    const parsedCursor = parseOrdersExportCursor(cursor);
    if (cursor != null && cursor !== '' && parsedCursor == null) {
      throw new BadRequestException('cursor is invalid');
    }
    try {
      const window = resolveWindow(since, until);
      return await this.orders.exportForApiKey(orgId, {
        ...window,
        take: parseOrdersExportTake(take),
        cursor: parsedCursor,
        sku: parseFilter(sku, 'sku'),
        asin: parseFilter(asin, 'asin'),
      });
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(
        e instanceof Error ? e.message : 'invalid query',
      );
    }
  }
}
