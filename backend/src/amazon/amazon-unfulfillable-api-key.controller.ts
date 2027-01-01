import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { AmazonService } from './amazon.service';

/**
 * Server-to-server, READ-ONLY unfulfillable diagnosis (no Clerk JWT).
 * Auth: `x-api-key: ${SELLERBUNKER_API_KEY}`; org is fixed by SELLERBUNKER_API_ORG_ID.
 */
@Controller('amazon')
@UseGuards(ApiKeyGuard)
export class AmazonUnfulfillableApiKeyController {
  constructor(private readonly amazonService: AmazonService) {}

  /**
   * GET /api/amazon/unfulfillable-detail-api-key?sku=WG-FSVU-P85J
   * Live UK FBA inventory breakdown, 90-day ledger events, and inbound shipment lines.
   */
  @Get('unfulfillable-detail-api-key')
  getUnfulfillableDetailApiKey(@Query('sku') sku?: string) {
    const orgId = (process.env.SELLERBUNKER_API_ORG_ID ?? '').trim();
    if (!orgId) {
      throw new BadRequestException('SELLERBUNKER_API_ORG_ID is required');
    }
    return this.amazonService.getUnfulfillableDetailForOrg(orgId, sku ?? '');
  }
}
