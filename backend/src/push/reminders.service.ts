import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PushAlertService } from './push-alert.service';

const SNOOZE_MS = 60 * 60 * 1000;

function toDto(row: {
  id: string;
  note: string;
  remindAt: Date;
  dismissedAt: Date | null;
  snoozedUntil: Date | null;
}) {
  return {
    id: row.id,
    note: row.note,
    remindAt: row.remindAt.toISOString(),
    dismissedAt: row.dismissedAt?.toISOString() ?? null,
    snoozedUntil: row.snoozedUntil?.toISOString() ?? null,
  };
}

@Injectable()
export class RemindersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pushAlerts: PushAlertService,
  ) {}

  async list(userId: string) {
    const rows = await this.prisma.reminder.findMany({
      where: { userId, dismissedAt: null },
      orderBy: { remindAt: 'asc' },
    });
    return { reminders: rows.map(toDto) };
  }

  async due(userId: string) {
    const now = new Date();
    const rows = await this.prisma.reminder.findMany({
      where: {
        userId,
        dismissedAt: null,
        remindAt: { lte: now },
        OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }],
      },
      orderBy: { remindAt: 'asc' },
    });
    return { reminders: rows.map(toDto) };
  }

  async create(userId: string, input: { note?: string; remindAt?: string }) {
    const note = String(input.note ?? '').trim();
    if (!note) throw new BadRequestException('Add a note');
    const remindAt = new Date(String(input.remindAt ?? ''));
    if (Number.isNaN(remindAt.getTime())) {
      throw new BadRequestException('Pick a date and time');
    }
    const row = await this.prisma.reminder.create({
      data: { userId, note: note.slice(0, 500), remindAt },
    });
    await this.schedulePush(userId, note, remindAt);
    return toDto(row);
  }

  async dismiss(userId: string, id: string) {
    const row = await this.prisma.reminder.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException('Reminder not found');
    const updated = await this.prisma.reminder.update({
      where: { id },
      data: { dismissedAt: new Date() },
    });
    return toDto(updated);
  }

  async snooze(userId: string, id: string) {
    const row = await this.prisma.reminder.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException('Reminder not found');
    const until = new Date(Date.now() + SNOOZE_MS);
    const updated = await this.prisma.reminder.update({
      where: { id },
      data: { snoozedUntil: until },
    });
    await this.schedulePush(userId, row.note, until);
    return toDto(updated);
  }

  private async schedulePush(userId: string, note: string, fireAt: Date) {
    if (fireAt.getTime() - Date.now() < 35_000) return;
    try {
      await this.pushAlerts.createAlert(userId, {
        fireAt,
        title: 'Reminder',
        body: note.slice(0, 180),
        url: 'https://www.sellerbunker.com/dashboard',
      });
    } catch {
      /* Reminder still shows in the app if push is off or the time is too soon. */
    }
  }
}
