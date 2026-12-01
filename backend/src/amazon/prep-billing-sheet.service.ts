import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { GoogleSheetsClient } from './google-sheets.client';

const SPREADSHEET_ID = '1LOELZ22INpHa0_4eLLEbNxtseBovRJ-YVP_osTFsVfU';
const CACHE_KEY = 'prep-billing:last-3-months:v2';
/** Prep centre bills are ex VAT. User is not VAT registered, so the cost is the gross amount. */
const PREP_BILLING_VAT_RATE = 0.2;
const CACHE_TTL_SEC = 12 * 60 * 60;

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export type PrepBillingMonth = {
  month: string;
  year: number;
  cost: number | null;
  unitsSent: number | null;
  costPerUnit: number | null;
};

export type PrepBillingResponse = {
  enabled: boolean;
  currency: 'GBP';
  vatInclusive: true;
  vatRatePct: number;
  updatedAt: string | null;
  months: PrepBillingMonth[];
};

export function parsePrepBillingMoney(raw: unknown): number | null {
  const t = String(raw ?? '')
    .replace(/£/g, '')
    .replace(/,/g, '')
    .trim();
  if (!t || t === '-') return null;
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export function prepBillingIncVat(exVat: number | null): number | null {
  if (exVat == null) return null;
  return Math.round(exVat * (1 + PREP_BILLING_VAT_RATE) * 100) / 100;
}

export function parsePrepBillingQty(raw: unknown): number | null {
  const t = String(raw ?? '').replace(/,/g, '').trim();
  if (!t || t === '-') return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

/** Current month and the two before it, oldest first. */
export function lastThreePrepBillingMonths(now = new Date()): { year: number; name: string }[] {
  const out: { year: number; name: string }[] = [];
  for (let back = 2; back >= 0; back -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    out.push({ year: d.getUTCFullYear(), name: MONTH_NAMES[d.getUTCMonth()] });
  }
  return out;
}

@Injectable()
export class PrepBillingSheetService {
  private readonly logger = new Logger(PrepBillingSheetService.name);

  constructor(
    private readonly sheets: GoogleSheetsClient,
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
  ) {}

  async getLastThreeMonths(orgId: string, email?: string | null): Promise<PrepBillingResponse> {
    const empty: PrepBillingResponse = {
      enabled: false,
      currency: 'GBP',
      vatInclusive: true,
      vatRatePct: PREP_BILLING_VAT_RATE * 100,
      updatedAt: null,
      months: [],
    };
    const allowed = await this.isAllowed(orgId, email);
    if (!allowed) {
      this.logger.warn(`prep billing hidden org=${orgId} email=${email ?? ''}`);
      return empty;
    }
    if (!this.sheets.isAuthConfigured()) {
      this.logger.warn('prep billing hidden: Google Sheets credentials missing');
      return empty;
    }

    try {
      const cached = await this.redis.get(CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as PrepBillingResponse;
        if (parsed && Array.isArray(parsed.months)) return { ...parsed, enabled: true };
      }
    } catch {
      /* refresh */
    }

    const months = await this.readMonths();
    const body: PrepBillingResponse = {
      enabled: true,
      currency: 'GBP',
      vatInclusive: true,
      vatRatePct: PREP_BILLING_VAT_RATE * 100,
      updatedAt: new Date().toISOString(),
      months,
    };
    try {
      await this.redis.set(CACHE_KEY, JSON.stringify(body), CACHE_TTL_SEC);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`prep billing cache write failed: ${msg}`);
    }
    return body;
  }

  private async isAllowed(orgId: string, email?: string | null): Promise<boolean> {
    const mail = String(email ?? '').trim().toLowerCase();
    if (
      mail === 'rugby.4.lif3@hotmail.com' ||
      mail.endsWith('@zefaproductservices.com') ||
      mail === 'zachcalnan@hotmail.co.uk'
    ) {
      return true;
    }
    return this.isZachOrg(orgId);
  }

  private async isZachOrg(orgId: string): Promise<boolean> {
    if (!orgId) return false;
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { name: true },
    });
    return /^zach/i.test(String(org?.name ?? '').trim());
  }

  private async readMonths(): Promise<PrepBillingMonth[]> {
    const targets = lastThreePrepBillingMonths();
    const months: PrepBillingMonth[] = [];
    for (const target of targets) {
      months.push(await this.readMonth(target.name, target.year));
    }
    return months;
  }

  private async readMonth(name: string, year: number): Promise<PrepBillingMonth> {
    const blank: PrepBillingMonth = {
      month: name,
      year,
      cost: null,
      unitsSent: null,
      costPerUnit: null,
    };
    try {
      const [unitsRow, billCell] = await Promise.all([
        this.sheets.getValues(`'${name}'!BS5:BT5`, SPREADSHEET_ID),
        this.sheets.getValues(`'${name}'!FX3`, SPREADSHEET_ID),
      ]);
      const unitsSent = parsePrepBillingQty(unitsRow?.[0]?.[1]);
      let cost = parsePrepBillingMoney(billCell?.[0]?.[0]);
      if (cost == null) {
        const fallback = await this.sheets.getValues(`'${name}'!FX5`, SPREADSHEET_ID);
        cost = parsePrepBillingMoney(fallback?.[0]?.[0]);
      }
      cost = prepBillingIncVat(cost);
      const costPerUnit =
        cost != null && unitsSent != null && unitsSent > 0
          ? Math.round((cost / unitsSent) * 100) / 100
          : null;
      return { month: name, year, cost, unitsSent, costPerUnit };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`prep billing read ${name} failed: ${msg}`);
      return blank;
    }
  }
}
