import { Body, Controller, Get, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ClerkAuthGuard } from '../auth/clerk-auth.guard';
import { StockAlertsService, type NotificationPrefs } from './stock-alerts.service';

@Controller('stock-alerts')
export class StockAlertsController {
  constructor(private readonly alerts: StockAlertsService) {}

  @UseGuards(ClerkAuthGuard)
  @Get('summary')
  summary(@Req() req: { user: { orgId: string } }) {
    return this.alerts.dashboardSummary(req.user.orgId);
  }

  @UseGuards(ClerkAuthGuard)
  @Post('unfulfillable/snooze')
  snoozeUnfulfillable(@Req() req: { user: { orgId: string } }) {
    return this.alerts.snoozeUnfulfillableBanner(req.user.orgId);
  }

  @UseGuards(ClerkAuthGuard)
  @Get('preferences')
  preferences(@Req() req: { user: { orgId: string } }) {
    return this.alerts.getPreferences(req.user.orgId);
  }

  @UseGuards(ClerkAuthGuard)
  @Patch('preferences')
  updatePreferences(
    @Req() req: { user: { orgId: string } },
    @Body() body: Partial<NotificationPrefs>,
  ) {
    const allowed: Partial<NotificationPrefs> = {};
    for (const key of [
      'unfulfillableStock',
      'researchingStock',
      'inboundShipment',
      'strandedListing',
      'unsellableReturn',
      'expiringStock',
      'agedInventory',
      'lostDamagedReimbursement',
      'amazonHealth',
    ] as const) {
      if (typeof body?.[key] === 'boolean') allowed[key] = body[key];
    }
    return this.alerts.updatePreferences(req.user.orgId, allowed);
  }
}
