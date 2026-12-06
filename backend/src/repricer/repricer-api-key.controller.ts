import {
  BadRequestException,
  Controller,
  Get,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { RepricerService } from './repricer.service';
import {
  parseBoolQuery,
  parseRepricerExportCursor,
  parseRepricerExportTake,
} from './repricer-export.util';

/**
 * Server-to-server, READ-ONLY repricer endpoints (no Clerk JWT).
 * Auth: `x-api-key: ${SELLERBUNKER_API_KEY}`; org is fixed by SELLERBUNKER_API_ORG_ID
 * (callers cannot choose an org). Kept separate from RepricerController, which is
 * Clerk-guarded at class level.
 */
@Controller('repricer')
@UseGuards(ApiKeyGuard)
export class RepricerApiKeyController {
  constructor(private readonly repricer: RepricerService) {}

  /**
   * GET /api/repricer/export-api-key?take=100&cursor=<selectedSkuId>&enabledOnly=false
   * Per-SKU repricer config, computed floor/ceiling, fee model, stock, COGS, latest log,
   * plus the org's rule library and VAT setting. No SP-API calls, no DB writes.
   */
  @Get('export-api-key')
  async exportApiKey(
    @Query('take') take?: string,
    @Query('cursor') cursor?: string,
    @Query('enabledOnly') enabledOnly?: string,
  ) {
    const orgId = (process.env.SELLERBUNKER_API_ORG_ID ?? '').trim();
    if (!orgId) {
      throw new BadRequestException('SELLERBUNKER_API_ORG_ID is required');
    }
    const parsedCursor = parseRepricerExportCursor(cursor);
    if (cursor != null && cursor !== '' && parsedCursor == null) {
      throw new BadRequestException('cursor is invalid');
    }
    return this.repricer.exportForApiKey(orgId, {
      take: parseRepricerExportTake(take),
      cursor: parsedCursor,
      enabledOnly: parseBoolQuery(enabledOnly, false),
    });
  }
}
