import type { AlertTransport, DeliveryResult } from "./ports.ts";
import { formatEvent, splitMessage } from "../connectors/telegram.ts";
import type { AgentDb } from "../db-interface.ts";
import type { Logger } from "../logger.ts";
import type { SignalEvent } from "../rules/types.ts";

export type SendAlert = AlertTransport["deliver"];

export function deliveryIntent(event: SignalEvent, send: boolean): { send: boolean; chunks?: string[] } {
  return send ? { send, chunks: splitMessage(formatEvent(event)) } : { send };
}

export interface DeliveryDeps {
  db: Pick<AgentDb, "claimDelivery" | "finishDelivery" | "recordDelivery">;
  send: SendAlert;
  logger: Logger;
}

export async function deliverQueuedAlert(
  { db, send, logger }: DeliveryDeps,
  eventId?: string,
): Promise<DeliveryResult | null> {
  const claim = await db.claimDelivery(eventId);
  if (!claim) return null;
  const key = { eventId: claim.event.event_id, token: claim.token };
  let result: DeliveryResult;
  try {
    if (claim.send) {
      result = await send(claim.event, claim.chunks);
    } else {
      const error = "Historical analysis: Telegram delivery disabled";
      await db.recordDelivery({ eventId: key.eventId, channel: "telegram", chunkIndex: 0, status: "skipped", error });
      result = { ok: false, status: "skipped", chunks: 1, sent: 0, messageIds: [], error };
    }
  } catch (error) {
    logger.warn("delivery attempt threw", { event_id: key.eventId, error: error instanceof Error ? error.name : "unknown" });
    result = { ok: false, status: "failed", chunks: 0, sent: 0, messageIds: [], error: "delivery_attempt_failed" };
  }

  const failed = result.status === "failed";
  const retryAt = failed && claim.attempts < 8
    ? new Date(Date.now() + Math.min(3_600_000, 15_000 * 2 ** (claim.attempts - 1))).toISOString()
    : undefined;
  await db.finishDelivery({ ...key, retryAt, error: failed ? "delivery_attempt_failed" : undefined });
  if (failed) {
    logger.warn("alert delivery failed", { event_id: key.eventId, attempt: claim.attempts, retry_at: retryAt });
  }
  return result;
}
