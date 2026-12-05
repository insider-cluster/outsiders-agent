/**
 * Telegram delivery: formatting, 4096 character split, per-chunk dedup.
 *
 * The message layout follows the existing telegram-channel formatter. Delivery
 * state lives in SQLite per chunk, so a crash or a retry resumes from the first
 * unsent chunk instead of reposting the whole signal. In mock mode nothing is
 * sent and the chunks are recorded as mock deliveries.
 */

import type { Connector, ConnectorStatus } from "./base.ts";
import type { AppConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import type { FetchLike } from "../http.ts";
import { truncate } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { SignalEvent } from "../rules/types.ts";
import { latestTradeDate } from "../rules/types.ts";
import { money, shortDate } from "../rules/cluster.ts";

export const MAX_LEN = 4096;
export const DISCLAIMER =
  "Information, not financial advice. " +
  "Source: Form 4 filings submitted to the SEC.";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Format a signal as Telegram HTML. User-facing copy is English; code, logs
 * and identifiers are English as well.
 */
export function formatEvent(event: SignalEvent): string {
  const title = event.title || event.issuer_name || "New signal";
  const priority = event.priority || "MEDIUM";
  const label = event.kind.startsWith("cluster") ? "BUYING CLUSTER" : "SIGNIFICANT PURCHASE";
  const total = money(event.total_value, event.currency);
  const header =
    `<b>${escapeHtml(title)}</b>\n` +
    `${escapeHtml(label)} · <b>${escapeHtml(priority)}</b> · ${event.insider_count} insider` +
    `${event.insider_count === 1 ? "" : "s"} · ${escapeHtml(total)}` +
    (event.window_days ? ` · ${event.window_days} days` : "");
  const tradeDate = latestTradeDate(event);
  const tradeLine = tradeDate ? `\nTrade date: ${escapeHtml(shortDate(tradeDate))}` : "";
  const filingLine = event.filing_date
    ? `\nFiling date: ${escapeHtml(shortDate(event.filing_date))}`
    : "";

  const parts: string[] = [header + tradeLine + filingLine, "", escapeHtml(event.summary.trim())];
  if (event.explanation) {
    parts.push("", `<i>${escapeHtml(event.explanation.trim())}</i>`);
  }
  if (event.news && event.news.length > 0) {
    const news = event.news
      .slice(0, 3)
      .map((item) => {
        const safeUrl = /^https?:\/\//i.test(item.url) ? item.url : "";
        const labelText = escapeHtml(item.title);
        return safeUrl ? `• <a href="${escapeHtml(safeUrl)}">${labelText}</a>` : `• ${labelText}`;
      })
      .join("\n");
    parts.push("", `<b>News:</b>\n${news}`);
  }
  if (event.similar && event.similar.length > 0) {
    const similar = event.similar
      .slice(0, 3)
      .map((item) => `• ${escapeHtml(item.ticker || "signal")} · score ${item.score}`)
      .join("\n");
    parts.push("", `<b>Already seen:</b>\n${similar}`);
  }
  if (event.sec_url) {
    parts.push("", `<a href="${escapeHtml(event.sec_url)}">SEC filing</a>`);
  }
  if (priority === "HIGH") {
    parts.push("<i>High-priority signal: always verify the SEC filing.</i>");
  }
  parts.push("", `<i>${escapeHtml(DISCLAIMER)}</i>`);
  return parts.join("\n").trim();
}

/** Telegram rejects messages above 4096 characters: split on line boundaries. */
export function splitMessage(text: string, limit = MAX_LEN): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const originalLine of text.split("\n")) {
    let line = originalLine;
    while (line.length > limit) {
      if (current.length > 0) {
        chunks.push(current.join("\n"));
        current = [];
        size = 0;
      }
      chunks.push(line.slice(0, limit));
      line = line.slice(limit);
    }
    const extra = line.length + (current.length > 0 ? 1 : 0);
    if (size + extra > limit) {
      chunks.push(current.join("\n"));
      current = [line];
      size = line.length;
    } else {
      current.push(line);
      size += extra;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  return chunks;
}

export interface DeliveryResult {
  ok: boolean;
  status: "sent" | "mock" | "skipped" | "failed";
  chunks: number;
  sent: number;
  messageIds: string[];
  error?: string;
}

export interface TelegramOptions {
  config: AppConfig["telegram"];
  db: AgentDb;
  mockMode: boolean;
  logger: Logger;
  fetchImpl?: FetchLike;
}

class TelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramError";
  }
}

export class TelegramChannel implements Connector {
  readonly name = "telegram";
  private readonly config: TelegramOptions["config"];
  private readonly db: AgentDb;
  private readonly mockMode: boolean;
  private readonly logger: Logger;
  private readonly fetchImpl: FetchLike;

  constructor(options: TelegramOptions) {
    this.config = options.config;
    this.db = options.db;
    this.mockMode = options.mockMode;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    const status = this.status();
    if (status.status === "ready") {
      this.logger.info("telegram delivery enabled", { mode: status.detail });
    } else {
      this.logger.info("telegram delivery inactive", { reason: status.detail });
    }
  }

  status(): ConnectorStatus {
    if (this.mockMode) return { status: "mock", detail: "mock mode: payload is printed by the demo" };
    if (this.config.chatId && this.config.gatewayUrl) {
      return { status: "ready", detail: "Sprites gateway (no bot token on the Sprite)" };
    }
    if (this.config.chatId && this.config.botToken) {
      return { status: "ready", detail: "Telegram Bot API" };
    }
    return {
      status: "disabled",
      detail: "TELEGRAM_CHAT_ID and TELEGRAM_BOT_TOKEN or TELEGRAM_GATEWAY_URL are not set",
    };
  }

  private endpoint(): string {
    if (this.config.gatewayUrl) {
      return this.config.gatewayUrl.endsWith("/sendMessage")
        ? this.config.gatewayUrl
        : `${this.config.gatewayUrl}/sendMessage`;
    }
    return `https://api.telegram.org/bot${this.config.botToken}/sendMessage`;
  }

  private async sendChunk(text: string): Promise<string> {
    const response = await this.fetchImpl(this.endpoint(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: this.config.chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const raw = await response.text();
    let body: { ok?: boolean; description?: string; result?: { message_id?: number } } = {};
    try {
      body = raw ? (JSON.parse(raw) as typeof body) : {};
    } catch {
      body = {};
    }
    if (!response.ok || body.ok !== true) {
      throw new TelegramError(
        `Telegram rejected the message (HTTP ${response.status}): ${body.description ?? truncate(raw)}`,
      );
    }
    return String(body.result?.message_id ?? "");
  }

  async deliver(event: SignalEvent): Promise<DeliveryResult> {
    const state = this.status();
    const text = formatEvent(event);
    const chunks = splitMessage(text);
    const alreadySent = new Set(await this.db.deliveredChunks(event.event_id, "telegram"));
    const messageIds: string[] = [];
    let sent = 0;

    if (state.status === "disabled") {
      await this.db.recordDelivery({
        eventId: event.event_id,
        channel: "telegram",
        chunkIndex: 0,
        status: "skipped",
        error: state.detail,
      });
      return {
        ok: false,
        status: "skipped",
        chunks: chunks.length,
        sent: 0,
        messageIds,
        error: state.detail,
      };
    }

    for (let index = 0; index < chunks.length; index += 1) {
      if (alreadySent.has(index)) continue;
      const chunk = chunks[index] ?? "";
      try {
        if (state.status === "mock") {
          await this.db.recordDelivery({
            eventId: event.event_id,
            channel: "telegram",
            chunkIndex: index,
            status: "mock",
          });
        } else {
          const messageId = await this.sendChunk(chunk);
          await this.db.recordDelivery({
            eventId: event.event_id,
            channel: "telegram",
            chunkIndex: index,
            status: "sent",
            messageId,
          });
          if (messageId) messageIds.push(messageId);
          if (index < chunks.length - 1) {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
        sent += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.db.recordDelivery({
          eventId: event.event_id,
          channel: "telegram",
          chunkIndex: index,
          status: "failed",
          error: message,
        });
        this.logger.error("telegram chunk failed", {
          event_id: event.event_id,
          chunk: index,
          error: message,
        });
        return {
          ok: false,
          status: "failed",
          chunks: chunks.length,
          sent,
          messageIds,
          error: message,
        };
      }
    }

    return {
      ok: true,
      status: state.status === "mock" ? "mock" : "sent",
      chunks: chunks.length,
      sent,
      messageIds,
    };
  }
}
