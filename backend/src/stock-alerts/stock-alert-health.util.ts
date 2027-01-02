/** Amazon connection / sync health thresholds. */

export const ORDERS_STALE_MS = 6 * 60 * 60 * 1000;
export const PRICE_PUSH_FAIL_MS = 30 * 60 * 1000;
export const HEALTH_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export type AmazonHealthSnapshot = {
  amazonLinked: boolean;
  lastSpApiErrorStatus: number | null;
  lastSpApiErrorAt: Date | string | null;
  lastSuccessfulSpApiAt: Date | string | null;
  lastSpApiError: string | null;
  pricePushFailingSince: Date | string | null;
  ordersLastSyncedAt: Date | string | null;
};

export type AmazonHealthEvaluation = {
  unhealthy: boolean;
  reasons: string[];
  bannerReason: string | null;
};

function asTime(v: Date | string | null | undefined): number | null {
  if (v == null) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

export function isAuthFailureStatus(status: number | null | undefined): boolean {
  return status === 401 || status === 403;
}

/** Inbound v0 transport details often 403s on old shipments even while orders still sync. */
export function isExpectedInboundTransportDenied(
  status: number | null | undefined,
  message: string | null | undefined,
): boolean {
  if (!isAuthFailureStatus(status)) return false;
  return /\/transportDetails\b/i.test(String(message ?? ''));
}

export function healthPushBody(evaln: AmazonHealthEvaluation): string {
  const reasons = evaln.reasons.map((reason) =>
    reason
      .replace(/:\s*SP-API request failed:.*$/i, '')
      .replace(/:\s*LWA token request failed:.*$/i, ': Amazon login failed'),
  );
  if (reasons.length === 0) return 'Prices and orders are not updating.';
  return reasons.join('. ');
}

export function sanitizeSpApiErrorMessage(raw: string): string {
  return String(raw ?? '')
    .replace(/Atza\|[A-Za-z0-9._\-/=+]+/g, '[redacted]')
    .replace(/Atzr\|[A-Za-z0-9._\-/=+]+/g, '[redacted]')
    .replace(/amzn1\.[A-Za-z0-9._\-]+/g, '[redacted]')
    .replace(/AKIA[0-9A-Z]{16}/g, '[redacted]')
    .replace(/(refresh_token|client_secret|access_token|aws_secret_access_key)=([^&\s]+)/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

export function evaluateAmazonHealth(
  snap: AmazonHealthSnapshot,
  now: Date = new Date(),
): AmazonHealthEvaluation {
  if (!snap.amazonLinked) {
    return { unhealthy: false, reasons: [], bannerReason: null };
  }

  const reasons: string[] = [];
  const nowMs = now.getTime();
  const errAt = asTime(snap.lastSpApiErrorAt);
  const okAt = asTime(snap.lastSuccessfulSpApiAt);
  const authFail =
    isAuthFailureStatus(snap.lastSpApiErrorStatus) &&
    !isExpectedInboundTransportDenied(snap.lastSpApiErrorStatus, snap.lastSpApiError) &&
    errAt != null &&
    (okAt == null || errAt > okAt);
  if (authFail) {
    const detail = sanitizeSpApiErrorMessage(snap.lastSpApiError ?? 'Amazon denied the request');
    reasons.push(`Amazon connection failed (${snap.lastSpApiErrorStatus}): ${detail}`);
  }

  const failingSince = asTime(snap.pricePushFailingSince);
  if (failingSince != null && nowMs - failingSince >= PRICE_PUSH_FAIL_MS) {
    reasons.push('Repricer price pushes have been failing for more than 30 minutes');
  }

  const ordersAt = asTime(snap.ordersLastSyncedAt);
  if (ordersAt == null || nowMs - ordersAt >= ORDERS_STALE_MS) {
    reasons.push('Orders have not synced for more than 6 hours');
  }

  if (reasons.length === 0) {
    return { unhealthy: false, reasons: [], bannerReason: null };
  }
  return {
    unhealthy: true,
    reasons,
    bannerReason: `Prices and orders aren't updating. ${reasons.join('. ')}.`,
  };
}
