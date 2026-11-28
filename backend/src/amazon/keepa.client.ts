import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type KeepaCategoryNode = {
  catId?: number;
  name?: string;
};

export type KeepaProductPayload = {
  asin?: string;
  title?: string;
  csv?: unknown;
  stats?: unknown;
  monthlySold?: number | null;
  domainId?: number;
  salesRankReference?: number;
  categoryTree?: KeepaCategoryNode[];
};

export type KeepaProductResponse = {
  products?: KeepaProductPayload[];
  tokensLeft?: number;
  tokensConsumed?: number;
  refillIn?: number;
  refillRate?: number;
  error?: unknown;
};

@Injectable()
export class KeepaClient {
  private readonly logger = new Logger(KeepaClient.name);

  constructor(private readonly config: ConfigService) {}

  getApiKey(): string | null {
    const key = (this.config.get<string>('KEEPA_API_KEY') ?? process.env.KEEPA_API_KEY ?? '')
      .trim();
    return key || null;
  }

  isConfigured(): boolean {
    return this.getApiKey() != null;
  }

  /**
   * Cheap product history pull: 1 token/ASIN (no offers).
   * Uses marketplace NEW history; NEW_FBA only present if Keepa already has it cached.
   */
  async fetchProduct(opts: {
    asin: string;
    domainId: number;
    /** Limit history window (days). */
    days?: number;
    statsDays?: number;
  }): Promise<KeepaProductResponse> {
    return this.fetchProducts({
      asins: [opts.asin],
      domainId: opts.domainId,
      days: opts.days,
      statsDays: opts.statsDays,
    });
  }

  /**
   * Same product request as {@link fetchProduct}, one HTTP call for up to 10 ASINs
   * (Keepa bills 1 token per ASIN; `update=24` stays on cached history).
   */
  async fetchProducts(opts: {
    asins: string[];
    domainId: number;
    days?: number;
    statsDays?: number;
  }): Promise<KeepaProductResponse> {
    const key = this.getApiKey();
    if (!key) {
      throw new ServiceUnavailableException(
        'Keepa is not configured. Set KEEPA_API_KEY in deploy/.env.personal',
      );
    }
    const asins = [
      ...new Set(
        opts.asins
          .map((a) => a.trim().toUpperCase())
          .filter((a) => a.length > 0),
      ),
    ];
    if (asins.length === 0) {
      throw new ServiceUnavailableException('Keepa request had no ASINs');
    }
    const days = Math.max(30, Math.min(365, opts.days ?? 180));
    const stats = Math.max(30, Math.min(365, opts.statsDays ?? days));
    const url = new URL('https://api.keepa.com/product');
    url.searchParams.set('key', key);
    url.searchParams.set('domain', String(opts.domainId));
    url.searchParams.set('asin', asins.join(','));
    url.searchParams.set('stats', String(stats));
    url.searchParams.set('history', '1');
    url.searchParams.set('days', String(days));
    // Prefer cached history — avoid forced refresh tokens.
    url.searchParams.set('update', '24');

    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const text = await res.text();
    let body: KeepaProductResponse;
    try {
      body = JSON.parse(text) as KeepaProductResponse;
    } catch {
      this.logger.warn(`Keepa non-JSON response status=${res.status}`);
      throw new ServiceUnavailableException('Keepa returned an invalid response');
    }
    const tokenError = keepaTokenExhausted(body, res.status);
    if (tokenError) {
      this.logger.warn(
        `Keepa tokens exhausted tokensLeft=${tokenError.tokensLeft ?? 'unknown'}`,
      );
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Keepa tokens exhausted',
          tokensLeft: tokenError.tokensLeft,
          refillIn: tokenError.refillIn,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (!res.ok) {
      this.logger.warn(`Keepa HTTP ${res.status}: ${text.slice(0, 200)}`);
      throw new ServiceUnavailableException(
        `Keepa request failed (${res.status})`,
      );
    }
    if (body.error != null) {
      this.logger.warn(`Keepa error: ${JSON.stringify(body.error).slice(0, 200)}`);
      throw new ServiceUnavailableException('Keepa API error');
    }
    return body;
  }
}

function keepaTokenExhausted(
  body: KeepaProductResponse,
  httpStatus: number,
): { tokensLeft: number | null; refillIn: number | null } | null {
  const err = body.error;
  const type =
    err != null && typeof err === 'object' && 'type' in err
      ? String((err as { type?: unknown }).type ?? '')
      : '';
  const message =
    typeof err === 'string'
      ? err
      : err != null && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : '';
  const tokenProblem =
    httpStatus === 429 ||
    /notEnoughToken/i.test(type) ||
    /token/i.test(type) ||
    /not enough token/i.test(message);
  if (!tokenProblem) return null;
  const tokensLeft = Number(body.tokensLeft);
  const refillIn = Number(body.refillIn);
  return {
    tokensLeft: Number.isFinite(tokensLeft) ? tokensLeft : null,
    refillIn: Number.isFinite(refillIn) ? refillIn : null,
  };
}
