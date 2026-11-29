/**
 * One-off: force CURRENT ORDERS sheet stage sync.
 * - Home/Prep / To Amazon → sent from FBA shipment evidence (SHIPPED+)
 * - Final → Complete from fulfilled sales (ASIN FIFO on sent rows)
 * - Delivered / Returned / sold⇒sent backfill / Final colors
 *
 * Usage (from `backend/` or inside the API container):
 *   npx ts-node -r dotenv/config -r tsconfig-paths/register src/scripts/run-stock-cost-sheet-sync.ts
 *
 * Optional env:
 *   SYNC_SHEET_ORG_ID=<uuid>
 *   SYNC_SHEET_USER_ID=<uuid>
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { AmazonService } from '../amazon/amazon.service';
import { PrismaService } from '../prisma/prisma.service';

async function main() {
  const orgId = process.env.SYNC_SHEET_ORG_ID?.trim();
  const userId = process.env.SYNC_SHEET_USER_ID?.trim();

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  try {
    const prisma = app.get(PrismaService);
    const amazon = app.get(AmazonService);

    let targetOrgId = orgId ?? null;
    if (!targetOrgId && userId) {
      const m = await prisma.organizationMembership.findFirst({
        where: { userId },
        select: { orgId: true },
      });
      targetOrgId = m?.orgId ?? null;
    }
    if (!targetOrgId) {
      const acct = await prisma.sellerAccount.findFirst({
        where: { marketplace: 'amazon', isActive: true },
        select: { userId: true },
      });
      if (acct) {
        const m = await prisma.organizationMembership.findFirst({
          where: { userId: acct.userId },
          select: { orgId: true },
        });
        targetOrgId = m?.orgId ?? null;
      }
    }

    if (!targetOrgId) {
      console.error('No org resolved — set SYNC_SHEET_ORG_ID or SYNC_SHEET_USER_ID');
      process.exitCode = 1;
      return;
    }

    console.log(
      `Forcing CURRENT ORDERS stage sync for org ${targetOrgId} (shipment→sent, sales→Complete)…`,
    );
    const sync = await amazon.syncPurchaseSheetStagesForOrg(targetOrgId);
    console.log(
      JSON.stringify(
        {
          orgId: targetOrgId,
          deliveredUpdated: sync.deliveredUpdated,
          homePrepSentUpdated: sync.sentUpdated,
          completeUpdated: sync.completeUpdated,
          returnedUpdated: sync.returnedUpdated,
          formatsUpdated: sync.formatsUpdated,
          shippedAsinCount: sync.shippedAsinCount,
          soldAsinCount: sync.soldAsinCount,
          errors: sync.errors,
        },
        null,
        2,
      ),
    );
    console.log(
      `Flipped: sent=${sync.sentUpdated} Complete=${sync.completeUpdated} Returned=${sync.returnedUpdated} Delivered=${sync.deliveredUpdated}`,
    );
  } finally {
    await app.close();
  }
}

void main();
