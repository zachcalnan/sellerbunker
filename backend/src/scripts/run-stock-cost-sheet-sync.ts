/**
 * One-off: force CURRENT ORDERS sheet stage sync for the sheet-owner org.
 * - To Amazon → sent from FBA shipment evidence (SHIPPED+)
 * - Restore mistaken Home/Prep="sent" → HOME|PREP CENTER + migrate to To Amazon
 * - Sales-balance catch-up for old Delivered=Yes gaps (sold ≫ sheet sent)
 * - Final → Complete from fulfilled sales (ASIN FIFO on To Amazon=sent rows)
 *
 * Usage (from `backend/` or inside the API container):
 *   npx ts-node -r dotenv/config -r tsconfig-paths/register src/scripts/run-stock-cost-sheet-sync.ts
 *
 * Optional env:
 *   SYNC_SHEET_ORG_ID=<uuid>
 *   SYNC_SHEET_USER_ID=<uuid>
 *   PURCHASE_SHEET_STAGE_SYNC_EMAIL=<email> (default: rugby allowlist)
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { AmazonService } from '../amazon/amazon.service';
import { AMAZON_EXTENDED_ORDER_HISTORY_EMAIL } from '../amazon/amazon-extended-sync.constants';
import { PrismaService } from '../prisma/prisma.service';

async function main() {
  const orgId = process.env.SYNC_SHEET_ORG_ID?.trim();
  const userId = process.env.SYNC_SHEET_USER_ID?.trim();
  const email =
    process.env.PURCHASE_SHEET_STAGE_SYNC_EMAIL?.trim() ||
    AMAZON_EXTENDED_ORDER_HISTORY_EMAIL;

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
      const user = await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { id: true, activeOrgId: true },
      });
      if (user?.activeOrgId) {
        targetOrgId = user.activeOrgId;
      } else if (user) {
        const m = await prisma.organizationMembership.findFirst({
          where: { userId: user.id },
          select: { orgId: true },
        });
        targetOrgId = m?.orgId ?? null;
      }
    }

    if (!targetOrgId) {
      console.error(
        `No org resolved — set SYNC_SHEET_ORG_ID or ensure ${email} exists`,
      );
      process.exitCode = 1;
      return;
    }

    console.log(
      `Forcing CURRENT ORDERS stage sync for org ${targetOrgId} (shipment→sent, sales-balance, sales→Complete)…`,
    );
    const sync = await amazon.syncPurchaseSheetStagesForOrg(targetOrgId);
    console.log(
      JSON.stringify(
        {
          orgId: targetOrgId,
          deliveredUpdated: sync.deliveredUpdated,
          toAmazonSentUpdated: sync.sentUpdated,
          balanceSentUpdated: sync.balanceSentUpdated,
          homePrepRestored: sync.homePrepRestored,
          completeUpdated: sync.completeUpdated,
          returnedUpdated: sync.returnedUpdated,
          formatsUpdated: sync.formatsUpdated,
          sentFormatsUpdated: sync.sentFormatsUpdated,
          sentNormalized: sync.sentNormalized,
          homePrepFormatsCleared: sync.homePrepFormatsCleared,
          septemberSentUpdated: sync.septemberSentUpdated,
          oldSentUpdated: sync.oldSentUpdated,
          septemberCompleteUpdated: sync.septemberCompleteUpdated,
          oldCompleteUpdated: sync.oldCompleteUpdated,
          shippedAsinCount: sync.shippedAsinCount,
          soldAsinCount: sync.soldAsinCount,
          errors: sync.errors,
        },
        null,
        2,
      ),
    );
    console.log(
      `Flipped: ToAmazonSent=${sync.sentUpdated} (balance=${sync.balanceSentUpdated}) HomePrepRestored=${sync.homePrepRestored} Complete=${sync.completeUpdated} Returned=${sync.returnedUpdated} Delivered=${sync.deliveredUpdated} sentGreen=${sync.sentFormatsUpdated} sentNorm=${sync.sentNormalized} homePrepCleared=${sync.homePrepFormatsCleared}`,
    );
    console.log(
      `Old/Sep: sent old=${sync.oldSentUpdated} Sep=${sync.septemberSentUpdated}; Complete old=${sync.oldCompleteUpdated} Sep=${sync.septemberCompleteUpdated}`,
    );
  } finally {
    await app.close();
  }
}

void main();
