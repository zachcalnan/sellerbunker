import { Injectable } from '@nestjs/common';

type HealthHandler = (
  orgId: string | null | undefined,
  status: number,
  message: string,
) => Promise<void>;

/** Breaks the Amazon ↔ stock-alerts module cycle. Stock alerts registers the handler at boot. */
@Injectable()
export class SpApiHealthSink {
  private handler: HealthHandler | null = null;

  setHandler(handler: HealthHandler): void {
    this.handler = handler;
  }

  note(orgId: string | null | undefined, status: number, message: string): void {
    if (!this.handler) return;
    void this.handler(orgId, status, message).catch(() => undefined);
  }
}
