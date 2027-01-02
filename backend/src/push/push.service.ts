import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as webpush from 'web-push';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

export type PushPayload = {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  /** Absolute HTTPS URL — used as notification icon (and large image where supported). */
  icon?: string;
  image?: string;
  badge?: string;
  /** Android notification accent (#RRGGBB). Ignored on iOS. */
  color?: string;
  /** In-app toast uses this for emerald profit styling. */
  profitLabel?: string;
};

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private configured = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {
    const publicKey = (this.config.get<string>('VAPID_PUBLIC_KEY') ?? '').trim();
    const privateKey = (this.config.get<string>('VAPID_PRIVATE_KEY') ?? '').trim();
    const subject = (
      this.config.get<string>('VAPID_SUBJECT') ?? 'mailto:support@sellerbunker.com'
    ).trim();
    if (publicKey && privateKey) {
      webpush.setVapidDetails(subject, publicKey, privateKey);
      this.configured = true;
    } else {
      this.logger.warn(
        'VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set — web push disabled until configured',
      );
    }
  }

  isConfigured(): boolean {
    return this.configured;
  }

  getPublicKey(): string | null {
    const k = (this.config.get<string>('VAPID_PUBLIC_KEY') ?? '').trim();
    return k || null;
  }

  async upsertSubscription(args: {
    userId: string;
    orgId?: string | null;
    endpoint: string;
    p256dh: string;
    auth: string;
    userAgent?: string | null;
  }) {
    return this.prisma.pushSubscription.upsert({
      where: {
        userId_endpoint: {
          userId: args.userId,
          endpoint: args.endpoint,
        },
      },
      create: {
        userId: args.userId,
        orgId: args.orgId ?? null,
        endpoint: args.endpoint,
        p256dh: args.p256dh,
        auth: args.auth,
        userAgent: args.userAgent ?? null,
      },
      update: {
        orgId: args.orgId ?? null,
        p256dh: args.p256dh,
        auth: args.auth,
        userAgent: args.userAgent ?? null,
      },
    });
  }

  async removeSubscription(userId: string, endpoint: string) {
    await this.prisma.pushSubscription.deleteMany({
      where: { userId, endpoint },
    });
  }

  async countSubscriptions(userId: string): Promise<number> {
    return this.prisma.pushSubscription.count({ where: { userId } });
  }

  async wasDedupeHit(dedupeKey: string): Promise<boolean> {
    try {
      return (await this.redis.get(`push:dedupe:${dedupeKey}`)) === '1';
    } catch {
      return false;
    }
  }

  async markDedupe(dedupeKey: string, ttlSec: number): Promise<void> {
    try {
      await this.redis.set(`push:dedupe:${dedupeKey}`, '1', ttlSec);
    } catch {
      // ignore
    }
  }

  /** Notify all org members who have a browser subscription. */
  async notifyOrg(
    orgId: string,
    payload: PushPayload,
    opts?: {
      dedupeKey?: string;
      dedupeTtlSec?: number;
      /** Always include these user ids (e.g. the seller) even if org lookup is empty. */
      alsoUserIds?: string[];
      /**
       * Sale alerts: remember the key only after a device accepted the push,
       * so a failed send can retry on the next sync instead of going silent for 48h.
       */
      dedupeAfterSuccess?: boolean;
    },
  ): Promise<{ sent: number; skipped: boolean }> {
    if (!this.configured) return { sent: 0, skipped: true };
    const dedupeKey = opts?.dedupeKey;
    const dedupeTtl = opts?.dedupeTtlSec ?? 60 * 60 * 24;
    const dedupeAfterSuccess = opts?.dedupeAfterSuccess === true;
    const lockKey = dedupeKey ? `push:dedupe-lock:${dedupeKey}` : null;

    if (dedupeKey) {
      try {
        if (dedupeAfterSuccess) {
          if (await this.wasDedupeHit(dedupeKey)) {
            return { sent: 0, skipped: true };
          }
          if (lockKey) {
            const locked = await this.redis.setIfNotExistsWithExpiry(
              lockKey,
              '1',
              45,
            );
            if (!locked) return { sent: 0, skipped: true };
          }
        } else {
          const ok = await this.redis.setIfNotExistsWithExpiry(
            `push:dedupe:${dedupeKey}`,
            '1',
            dedupeTtl,
          );
          if (!ok) return { sent: 0, skipped: true };
        }
      } catch {
        // If Redis is down, still attempt send (may duplicate).
      }
    }

    try {
      const members = await this.prisma.organizationMembership.findMany({
        where: { orgId },
        select: { userId: true },
      });
      const userIds = Array.from(
        new Set([
          ...members.map((m) => m.userId),
          ...(opts?.alsoUserIds ?? []).filter(Boolean),
        ]),
      );

      const subs = await this.prisma.pushSubscription.findMany({
        where: {
          OR: [
            ...(userIds.length > 0 ? [{ userId: { in: userIds } }] : []),
            { orgId },
          ],
        },
      });
      const uniqueSubs = Array.from(
        new Map(subs.map((s) => [s.endpoint, s])).values(),
      );
      if (uniqueSubs.length === 0) {
        this.logger.warn(
          `Push skipped (no subscriptions) orgId=${orgId} tag=${payload.tag ?? ''}`,
        );
        return { sent: 0, skipped: false };
      }
      let sent = 0;
      let attempted = 0;
      const tagTtlSec = 30 * 60;
      for (const sub of uniqueSubs) {
        const tag = payload.tag?.trim();
        const userTagKey = tag ? `user-tag:${sub.userId}:${tag}` : null;
        const userTagLock = userTagKey ? `push:dedupe-lock:${userTagKey}` : null;
        if (userTagKey && (await this.wasDedupeHit(userTagKey))) {
          continue;
        }
        if (userTagLock) {
          try {
            const locked = await this.redis.setIfNotExistsWithExpiry(userTagLock, '1', 45);
            if (!locked) continue;
          } catch {
            // If Redis is down, still attempt send.
          }
        }
        try {
          if (userTagKey && (await this.wasDedupeHit(userTagKey))) {
            continue;
          }
          attempted += 1;
          const ok = await this.sendToSubscription(sub, payload);
          if (ok) {
            sent += 1;
            if (userTagKey) await this.markDedupe(userTagKey, tagTtlSec);
          }
        } finally {
          if (userTagLock) await this.redis.del(userTagLock).catch(() => undefined);
        }
      }
      if (sent === 0 && attempted > 0) {
        this.logger.warn(
          `Push sent=0 for orgId=${orgId} tag=${payload.tag ?? ''} subs=${uniqueSubs.length}`,
        );
      } else if (sent > 0) {
        this.logger.log(
          `Push sent=${sent} orgId=${orgId} tag=${payload.tag ?? ''}`,
        );
        if (dedupeKey && dedupeAfterSuccess) {
          await this.markDedupe(dedupeKey, dedupeTtl);
        }
      }
      return { sent, skipped: false };
    } finally {
      if (lockKey && dedupeAfterSuccess) {
        await this.redis.del(lockKey).catch(() => undefined);
      }
    }
  }

  /** Send a test notification to every subscription for this user. */
  async notifyUser(
    userId: string,
    payload: PushPayload,
  ): Promise<{ sent: number }> {
    if (!this.configured) return { sent: 0 };
    const subs = await this.prisma.pushSubscription.findMany({
      where: { userId },
    });
    let sent = 0;
    for (const sub of subs) {
      const ok = await this.sendToSubscription(sub, payload);
      if (ok) sent += 1;
    }
    return { sent };
  }

  private async sendToSubscription(
    sub: {
      id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
    },
    payload: PushPayload,
  ): Promise<boolean> {
    const wire = JSON.stringify(payload);
    this.logger.log(
      `Push wire title=${JSON.stringify(payload.title)} body=${JSON.stringify(payload.body)} hasTick=${wire.includes('\u2705')} endpoint=${sub.endpoint.slice(0, 40)}…`,
    );

    const attempts = 3;
    for (let i = 0; i < attempts; i++) {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          wire,
          {
            urgency: 'high',
            TTL: 60 * 60 * 24,
            headers: {
              Urgency: 'high',
            },
          },
        );
        return true;
      } catch (e: unknown) {
        const statusCode =
          e && typeof e === 'object' && 'statusCode' in e
            ? Number((e as { statusCode?: number }).statusCode)
            : 0;
        if (statusCode === 404 || statusCode === 410) {
          await this.prisma.pushSubscription
            .delete({ where: { id: sub.id } })
            .catch(() => {});
          return false;
        }
        const retryable =
          statusCode === 0 ||
          statusCode === 429 ||
          statusCode >= 500 ||
          statusCode === 408;
        this.logger.warn(
          `Push failed for ${sub.endpoint.slice(0, 48)}… attempt=${i + 1}/${attempts} status=${statusCode}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
        if (!retryable || i === attempts - 1) return false;
        await new Promise((r) => setTimeout(r, 350 * (i + 1)));
      }
    }
    return false;
  }
}
