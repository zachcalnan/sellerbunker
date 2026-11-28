import { ArrayMaxSize, ArrayMinSize, IsArray, IsOptional, IsString, Matches } from 'class-validator';

export const KEEPA_PRODUCT_API_KEY_MAX_ASINS = 10;

/**
 * Body for POST /api/amazon/keepa-product-api-key
 * (server-to-server, x-api-key). At most 10 ASINs — one Keepa token each.
 */
export class KeepaProductApiKeyDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(KEEPA_PRODUCT_API_KEY_MAX_ASINS)
  @IsString({ each: true })
  @Matches(/^[A-Za-z0-9]{10}$/, {
    each: true,
    message: 'each asin must be a 10-character ASIN',
  })
  asins: string[];

  /**
   * Amazon marketplace id (e.g. A1F83G8C2ARO7P) or short code (UK, US, DE).
   * Defaults to UK (Keepa domain 2).
   */
  @IsString()
  @IsOptional()
  marketplace?: string;
}
