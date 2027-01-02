import {
  evaluateAmazonHealth,
  healthPushBody,
  isExpectedInboundTransportDenied,
  ORDERS_STALE_MS,
  PRICE_PUSH_FAIL_MS,
  sanitizeSpApiErrorMessage,
} from './stock-alert-health.util';

describe('evaluateAmazonHealth', () => {
  const now = new Date('2027-01-01T12:00:00Z');

  const healthy = {
    amazonLinked: true,
    lastSpApiErrorStatus: null,
    lastSpApiErrorAt: null,
    lastSuccessfulSpApiAt: new Date('2027-01-01T11:50:00Z'),
    lastSpApiError: null,
    pricePushFailingSince: null,
    ordersLastSyncedAt: new Date('2027-01-01T11:00:00Z'),
  };

  it('is healthy when Amazon is linked, orders are fresh, and pushes are fine', () => {
    expect(evaluateAmazonHealth(healthy, now).unhealthy).toBe(false);
  });

  it('flags 401/403 until a later successful call', () => {
    const failed = evaluateAmazonHealth(
      {
        ...healthy,
        lastSpApiErrorStatus: 403,
        lastSpApiErrorAt: new Date('2027-01-01T11:55:00Z'),
        lastSuccessfulSpApiAt: new Date('2027-01-01T11:00:00Z'),
        lastSpApiError: 'The LWA secret token you provided has expired.',
      },
      now,
    );
    expect(failed.unhealthy).toBe(true);
    expect(failed.bannerReason).toMatch(/Prices and orders aren't updating/);
    expect(failed.bannerReason).toMatch(/LWA secret token/);

    const recovered = evaluateAmazonHealth(
      {
        ...healthy,
        lastSpApiErrorStatus: 403,
        lastSpApiErrorAt: new Date('2027-01-01T11:00:00Z'),
        lastSuccessfulSpApiAt: new Date('2027-01-01T11:55:00Z'),
        lastSpApiError: 'The LWA secret token you provided has expired.',
      },
      now,
    );
    expect(recovered.unhealthy).toBe(false);
  });

  it('flags price-push failures only after 30 minutes', () => {
    const recent = evaluateAmazonHealth(
      {
        ...healthy,
        pricePushFailingSince: new Date(now.getTime() - PRICE_PUSH_FAIL_MS + 60_000),
      },
      now,
    );
    expect(recent.unhealthy).toBe(false);

    const stale = evaluateAmazonHealth(
      {
        ...healthy,
        pricePushFailingSince: new Date(now.getTime() - PRICE_PUSH_FAIL_MS),
      },
      now,
    );
    expect(stale.unhealthy).toBe(true);
    expect(stale.reasons.join(' ')).toMatch(/30 minutes/);
  });

  it('flags orders that have not synced for more than 6 hours', () => {
    const stale = evaluateAmazonHealth(
      {
        ...healthy,
        ordersLastSyncedAt: new Date(now.getTime() - ORDERS_STALE_MS),
      },
      now,
    );
    expect(stale.unhealthy).toBe(true);
    expect(stale.reasons.join(' ')).toMatch(/6 hours/);
  });

  it('does not treat an inbound transport 403 as a broken Amazon connection', () => {
    const noisy = evaluateAmazonHealth(
      {
        ...healthy,
        lastSpApiErrorStatus: 403,
        lastSpApiErrorAt: new Date('2027-01-01T11:55:00Z'),
        lastSuccessfulSpApiAt: new Date('2027-01-01T11:00:00Z'),
        lastSpApiError:
          'SP-API request failed: GET /fba/inbound/v0/shipments/FBA15K3WR3TL/transportDetails (403)',
      },
      now,
    );
    expect(noisy.unhealthy).toBe(false);
  });

  it('does not flag orgs with no Amazon account', () => {
    expect(
      evaluateAmazonHealth({ ...healthy, amazonLinked: false, ordersLastSyncedAt: null }, now)
        .unhealthy,
    ).toBe(false);
  });
});

describe('isExpectedInboundTransportDenied', () => {
  it('ignores inbound transport 403s that do not mean the Amazon connection is down', () => {
    expect(
      isExpectedInboundTransportDenied(
        403,
        'SP-API request failed: GET /fba/inbound/v0/shipments/FBA15K3WR3TL/transportDetails (403)',
      ),
    ).toBe(true);
    expect(
      isExpectedInboundTransportDenied(
        403,
        'SP-API request failed: GET /orders/v0/orders (403)',
      ),
    ).toBe(false);
  });
});

describe('healthPushBody', () => {
  it('keeps the health reason and drops the raw Amazon error payload', () => {
    const body = healthPushBody({
      unhealthy: true,
      reasons: [
        'Amazon connection failed (403): SP-API request failed: GET /orders/v0/orders (403) { "errors": [] }',
      ],
      bannerReason: 'Prices and orders aren\'t updating.',
    });
    expect(body).toBe('Amazon connection failed (403)');
    expect(body).not.toMatch(/SP-API/);
  });
});

describe('sanitizeSpApiErrorMessage', () => {
  it('strips tokens and secrets from stored health errors', () => {
    const clean = sanitizeSpApiErrorMessage(
      'SP-API 403 refresh_token=Atzr|abc123 client_secret=amzn1.oa2-cs.v1.secret AKIAIOSFODNN7EXAMPLE',
    );
    expect(clean).not.toMatch(/Atzr\|/);
    expect(clean).not.toMatch(/amzn1\./);
    expect(clean).not.toMatch(/AKIA/);
    expect(clean).toMatch(/\[redacted\]/);
  });
});
