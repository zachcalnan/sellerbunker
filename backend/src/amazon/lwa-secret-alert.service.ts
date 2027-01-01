import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import { RedisService } from '../redis/redis.service';

export const LWA_SECRET_EXPIRED_NOTE =
  'Amazon app secret has expired. Rotate it in Seller Central under Develop Apps.';

const PUSH_LOCK_KEY = 'lwa-secret-expired:push';
const PUSH_LOCK_SEC = 12 * 60 * 60;
const OWNER_SELLER_ID = 'A342AN7PFPFELQ';
const OWNER_EMAILS = ['zachcalnan@hotmail.co.uk', 'rugby.4.lif3@hotmail.com'];

export function isLwaSecretExpiredMessage(raw: string): boolean {
  const text = String(raw ?? '').toLowerCase();
  return (
    text.includes('lwa secret token you provided has expired') ||
    (text.includes('lwa token request failed') && text.includes('invalid_client'))
  );
}

@Injectable()
export class LwaSecretAlertService {
  private readonly logger = new Logger(LwaSecretAlertService.name);
  private healthy = true;

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
    private readonly redis: RedisService,
  ) {}

  noteFailure(raw: string): void {
    if (!isLwaSecretExpiredMessage(raw)) return;
    this.healthy = false;
    void this.raise().catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`LWA expiry alert failed: ${msg}`);
    });
  }

  noteSuccess(): void {
    if (this.healthy) return;
    this.healthy = true;
    void this.clear().catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`LWA expiry alert clear failed: ${msg}`);
    });
  }

  private async ownerUserIds(): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: {
        OR: [
          { email: { equals: OWNER_EMAILS[0], mode: 'insensitive' } },
          { email: { equals: OWNER_EMAILS[1], mode: 'insensitive' } },
          { sellerAccounts: { some: { sellerId: OWNER_SELLER_ID } } },
        ],
      },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }

  private async raise(): Promise<void> {
    const userIds = await this.ownerUserIds();
    if (userIds.length === 0) return;

    for (const userId of userIds) {
      const open = await this.prisma.reminder.findFirst({
        where: { userId, note: LWA_SECRET_EXPIRED_NOTE, dismissedAt: null },
        select: { id: true },
      });
      if (!open) {
        await this.prisma.reminder.create({
          data: {
            userId,
            note: LWA_SECRET_EXPIRED_NOTE,
            remindAt: new Date(),
          },
        });
      }
    }

    const first = await this.redis.setIfNotExistsWithExpiry(
      PUSH_LOCK_KEY,
      '1',
      PUSH_LOCK_SEC,
    );
    if (!first) return;

    for (const userId of userIds) {
      const { sent } = await this.push.notifyUser(userId, {
        title: 'Amazon secret expired',
        body: LWA_SECRET_EXPIRED_NOTE,
        url: 'https://www.sellerbunker.com/dashboard',
        tag: 'lwa-secret-expired',
        icon: 'https://www.sellerbunker.com/icon-192.png',
        badge: 'https://www.sellerbunker.com/favicon-48x48.png',
      });
      this.logger.warn(`LWA secret expired alert user=${userId} pushSent=${sent}`);
    }
  }

  private async clear(): Promise<void> {
    const userIds = await this.ownerUserIds();
    if (userIds.length > 0) {
      await this.prisma.reminder.updateMany({
        where: {
          userId: { in: userIds },
          note: LWA_SECRET_EXPIRED_NOTE,
          dismissedAt: null,
        },
        data: { dismissedAt: new Date() },
      });
    }
    await this.redis.del(PUSH_LOCK_KEY);
    this.logger.log('LWA secret working again; expiry reminder cleared');
  }
}
