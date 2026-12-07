/**
 * Telegram commands and private chat replies.
 *
 * It uses long polling (`getUpdates`) so the app does not need a webhook. Only
 * the configured chat ids can interact with the bot. `/help` and the native `/`
 * menu are populated with `setMyCommands`.
 */

import type { AppConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import type { ConnectorSet } from "./base.ts";
import type { LlmClient } from "../agent/llm.ts";
import type { SchedulerStatus } from "../agent/loop.ts";
import type { ActiveRuleset } from "../rules/selection.ts";
import { answerTelegramMessage } from "../agent/telegram-chat.ts";
import type { FetchLike } from "../http.ts";
import { readJson } from "../http.ts";
import type { Logger } from "../logger.ts";
import { SpriteTaskHold } from "../sprite/task-hold.ts";
import { escapeHtml, splitMessage } from "./telegram.ts";

export interface TelegramCommandDeps {
  config: AppConfig;
  db: AgentDb;
  llm: LlmClient;
  connectors: ConnectorSet;
  scheduler: () => SchedulerStatus;
  triggerPoll?: (reason: "telegram") => Promise<{ accepted: boolean; reason: string }>;
  logger: Logger;
  startedAt?: number;
  fetchImpl?: FetchLike;
  rulesets?: Pick<ActiveRuleset, "current">;
}

export interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id?: number;
    chat?: { id?: number | string; type?: string };
    from?: { is_bot?: boolean };
    text?: string;
    reply_to_message?: { text?: string };
  };
}

interface TelegramResponse<T> {
  ok?: boolean;
  result?: T;
  description?: string;
}

interface BotCommand {
  command: string;
  description: string;
}

const COMMANDS: BotCommand[] = [
  { command: "status", description: "Agent, scheduler, DB and connector status" },
  { command: "signals", description: "Latest published signals" },
  { command: "watchlist", description: "Signals on the watchlist" },
  { command: "decisions", description: "Latest agent decisions" },
  { command: "candidates", description: "Latest candidates and their status" },
  { command: "weights", description: "Reason weights" },
  { command: "config", description: "Current detection and decision thresholds" },
  { command: "check_now", description: "Start a poll now" },
  { command: "ping", description: "Check that the bot is alive" },
  { command: "help", description: "List of commands" },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function commandLimit(raw: string | undefined, fallback = 5): number {
  const value = Number(raw ?? fallback);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(10, Math.trunc(value)));
}

function formatDate(value: string): string {
  if (!value) return "n/a";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(date);
}

function secLink(url: string): string {
  if (!/^https:\/\/www\.sec\.gov\//.test(url)) return "";
  return `\n<a href="${escapeHtml(url)}">SEC filing</a>`;
}

export class TelegramCommands {
  private readonly config: AppConfig;
  private readonly db: AgentDb;
  private readonly llm: LlmClient;
  private readonly connectors: ConnectorSet;
  private readonly scheduler: () => SchedulerStatus;
  private readonly triggerPoll?: (reason: "telegram") => Promise<{
    accepted: boolean;
    reason: string;
  }>;
  private readonly logger: Logger;
  private readonly startedAt: number;
  private readonly fetchImpl: FetchLike;
  private readonly rulesets?: Pick<ActiveRuleset, "current">;
  private offset = 0;
  private running = false;
  private accepting = true;
  private polling?: Promise<void>;
  private pollAbort?: AbortController;
  private readonly updates = new Set<Promise<void>>();

  constructor(deps: TelegramCommandDeps) {
    this.config = deps.config;
    this.db = deps.db;
    this.llm = deps.llm;
    this.connectors = deps.connectors;
    this.scheduler = deps.scheduler;
    this.triggerPoll = deps.triggerPoll;
    this.logger = deps.logger.child("telegram-commands");
    this.startedAt = deps.startedAt ?? Date.now();
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.rulesets = deps.rulesets;
  }

  private get enabled(): boolean {
    return (
      !this.config.mockMode &&
      Boolean(this.config.telegram.botToken) &&
      Boolean(this.config.telegram.chatId)
    );
  }

  private endpoint(method: string): string {
    return `https://api.telegram.org/bot${this.config.telegram.botToken}/${method}`;
  }

  private allowed(chatId: string): boolean {
    const allowed = this.config.telegram.allowedChatIds ?? [];
    if (allowed.length > 0) return allowed.includes(chatId);
    return chatId === this.config.telegram.chatId;
  }

  async start(): Promise<void> {
    if (!this.accepting) return;
    if (!this.enabled) {
      this.logger.info("telegram commands disabled", {
        reason: this.config.mockMode ? "mock mode" : "missing bot token or chat id",
      });
      return;
    }
    await this.setCommands();
    if (!this.accepting) return;

    const webhookUrl =
      this.config.telegram.webhookUrl ||
      (this.config.jobs.publicBaseUrl
        ? `${this.config.jobs.publicBaseUrl}/telegram/webhook`
        : "");
    if (webhookUrl) {
      const registered = await this.registerWebhook(webhookUrl);
      if (registered) {
        this.logger.info("telegram webhook registered from env", { url: webhookUrl });
        return;
      }
      this.logger.warn("telegram webhook registration failed, falling back to long polling");
    }

    await this.initOffset();
    if (this.accepting) this.startPolling();
  }

  async stop(): Promise<void> {
    this.accepting = false;
    this.running = false;
    this.pollAbort?.abort();
    await Promise.allSettled([...(this.polling ? [this.polling] : []), ...this.updates]);
  }

  private startPolling(): void {
    if (this.running) return;
    this.running = true;
    this.pollAbort = new AbortController();
    this.polling = this.loop(this.pollAbort.signal);
    this.logger.info("telegram commands started", { commands: COMMANDS.length });
  }

  private async registerWebhook(url: string): Promise<boolean> {
    if (!/^https:\/\//i.test(url)) {
      this.logger.warn("telegram webhook URL must use HTTPS", { url });
      return false;
    }
    const secret = this.config.telegram.webhookSecret;
    if (!secret) {
      this.logger.warn("telegram webhook secret is not configured");
      return false;
    }
    try {
      const response = await this.fetchImpl(this.endpoint("setWebhook"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          secret_token: secret,
          allowed_updates: ["message"],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await readJson<TelegramResponse<true>>(response);
      if (!response.ok || body.ok !== true) {
        throw new Error(body.description ?? `HTTP ${response.status}`);
      }
      return true;
    } catch (error) {
      this.logger.warn("telegram webhook registration failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async setCommands(): Promise<void> {
    try {
      const response = await this.fetchImpl(this.endpoint("setMyCommands"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commands: COMMANDS }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const body = await readJson<TelegramResponse<true>>(response);
      if (body.ok !== true) throw new Error(body.description ?? "setMyCommands failed");
    } catch (error) {
      this.logger.warn("could not register telegram commands", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async initOffset(): Promise<void> {
    try {
      const response = await this.fetchImpl(
        `${this.endpoint("getUpdates")}?offset=-1&limit=1&timeout=0`,
        { signal: AbortSignal.timeout(15_000) },
      );
      if (!response.ok) return;
      const body = await readJson<TelegramResponse<TelegramUpdate[]>>(response);
      const last = body.result?.at(-1);
      if (last?.update_id !== undefined) this.offset = last.update_id + 1;
    } catch (error) {
      this.logger.debug("could not initialize command offset", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async loop(signal: AbortSignal): Promise<void> {
    while (this.running) {
      try {
        const response = await this.fetchImpl(
          `${this.endpoint("getUpdates")}` +
            `?offset=${this.offset}&timeout=10&allowed_updates=%5B%22message%22%5D`,
          { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) },
        );
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const body = await readJson<TelegramResponse<TelegramUpdate[]>>(response);
        for (const update of body.result ?? []) {
          if (update.update_id !== undefined) this.offset = update.update_id + 1;
          await this.handleUpdate(update);
        }
      } catch (error) {
        if (!this.running) break;
        this.logger.warn("telegram command poll failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        await sleep(3_000);
      }
    }
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (!this.accepting) return;
    const work = this.processUpdate(update);
    this.updates.add(work);
    try {
      await work;
    } finally {
      this.updates.delete(work);
    }
  }

  private async processUpdate(update: TelegramUpdate): Promise<void> {
    const message = update?.message;
    if (!message || message.from?.is_bot) return;
    const chatId = message.chat?.id;
    const text = typeof message.text === "string" ? message.text.trim() : "";
    if (chatId === undefined || !text) return;
    const isCommand = text.startsWith("/");
    if (!isCommand && message.chat?.type !== "private") return;
    const chat = String(chatId);
    if (!this.allowed(chat)) {
      this.logger.warn("telegram message from unauthorized chat", { chat_id: chat });
      return;
    }

    const hold = new SpriteTaskHold(this.logger, "2m", "outsiders-agent-command");
    await hold.acquire();
    let reply: string;
    try {
      if (isCommand) {
        const [rawCommand = "", ...args] = text.split(/\s+/);
        const command = rawCommand.replace(/@.*$/, "").toLowerCase();
        this.logger.info("telegram command", { command, chat_id: chat });
        reply = await this.reply(command, args);
      } else {
        reply = await answerTelegramMessage(this.db, this.llm, text, message.reply_to_message?.text);
      }
    } catch (error) {
      this.logger.error("telegram reply generation failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      reply = isCommand
        ? "Command failed. Try again in a moment."
        : "I couldn't answer that right now. Please try again in a moment.";
    }
    try {
      await this.send(chat, reply, { html: isCommand, replyTo: message.message_id });
    } finally {
      await hold.release();
    }
  }

  private async reply(command: string, args: readonly string[]): Promise<string> {
    const normalized = command.replace(/-/g, "_");
    switch (normalized) {
      case "/start":
      case "/help":
        return this.help();
      case "/ping":
        return this.ping();
      case "/status":
        return this.status();
      case "/signals":
        return this.signals(commandLimit(args[0]));
      case "/watchlist":
        return this.watchlist(commandLimit(args[0]));
      case "/decisions":
        return this.decisions(commandLimit(args[0]));
      case "/candidates":
        return this.candidates(commandLimit(args[0]));
      case "/weights":
        return this.weights();
      case "/config":
        return this.configText();
      case "/check_now":
        return this.checkNow();
      default:
        return "Unknown command. Use /help for the list.";
    }
  }

  private async checkNow(): Promise<string> {
    if (!this.triggerPoll) return "Manual polling is not configured.";
    const result = await this.triggerPoll("telegram");
    return result.accepted
      ? "Poll started in the background."
      : `Poll not started: ${result.reason}.`;
  }

  private help(): string {
    const lines = COMMANDS.map(
      (item) => `/${escapeHtml(item.command)} — ${escapeHtml(item.description)}`,
    );
    return [
      "<b>Outsiders Agent</b>",
      "Available commands:",
      ...lines,
      "",
      "You can add a number: <code>/signals 10</code>.",
      "In a private chat, ask about an alert or search past signals by ticker, keyword, or date.",
    ].join("\n");
  }

  private ping(): string {
    const uptime = Math.round((Date.now() - this.startedAt) / 1000);
    return `pong · uptime ${uptime}s · ${this.config.mockMode ? "mock" : "live"}`;
  }

  private async status(): Promise<string> {
    const stats = await this.db.stats();
    const scheduler = this.scheduler();
    const connectors = Object.entries(this.connectors.statuses())
      .map(([name, value]) => `${name}=${value.status}`)
      .join(" · ");
    return [
      `<b>Outsiders Agent</b> · ${this.config.mockMode ? "MOCK" : "LIVE"}`,
      `DB: ${stats.signals} signals · ${stats.candidates} candidates · ${stats.decisions} decisions`,
      `Purchases: ${stats.purchases} · filings seen: ${stats.seenFilings} · eval: ${stats.evals}`,
      `Scheduler: ${scheduler.enabled ? "on" : "off"} · polls ${scheduler.polls} · last ${formatDate(scheduler.last_run_at ?? "")}`,
      `Connectors: ${escapeHtml(connectors)}`,
      `LLM: ${escapeHtml(this.llm.statusText)}`,
      scheduler.last_error ? `Last error: ${escapeHtml(scheduler.last_error.slice(0, 180))}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private async signals(limit: number): Promise<string> {
    const signals = await this.db.listSignals(limit);
    if (signals.length === 0) return "No signals yet.";
    return signals
      .map((signal) => {
        const link = secLink(signal.sec_url);
        return (
          `<b>$${escapeHtml(signal.ticker)}</b> · ${escapeHtml(signal.priority)} · ` +
          `${escapeHtml(signal.status ?? "alert")} · score ${signal.score}\n` +
          `${escapeHtml(signal.summary.split("\n")[0] ?? "")}` +
          link
        );
      })
      .join("\n\n");
  }

  private async watchlist(limit: number): Promise<string> {
    const recent = await this.db.listSignals(50);
    const signals = recent.filter((signal) => signal.status === "watchlist").slice(0, limit);
    if (signals.length === 0) return "Watchlist is empty.";
    return signals
      .map(
        (signal) =>
          `<b>$${escapeHtml(signal.ticker)}</b> · score ${signal.score} · ` +
          `${formatDate(signal.generated_at)}${secLink(signal.sec_url)}`,
      )
      .join("\n\n");
  }

  private async decisions(limit: number): Promise<string> {
    const decisions = await this.db.listDecisions(limit, { stage: "final" });
    if (decisions.length === 0) return "No final decisions recorded.";
    return decisions
      .map(
        (decision) =>
          `<b>${escapeHtml(decision.ticker || "·")}</b> · ${escapeHtml(decision.action)} · ` +
          `${escapeHtml(decision.priority)} · conf ${decision.confidence}\n` +
          `${escapeHtml(decision.rationale.slice(0, 300))}${secLink(decision.secUrl)}`,
      )
      .join("\n\n");
  }

  private async candidates(limit: number): Promise<string> {
    const candidates = await this.db.listCandidates(undefined, limit);
    if (candidates.length === 0) return "No candidates recorded.";
    return candidates
      .map(
        (candidate) =>
          `<b>$${escapeHtml(candidate.event.ticker)}</b> · ${escapeHtml(candidate.status)} · ` +
          `base ${candidate.baseScore} → weighted ${candidate.weightedScore}\n` +
          `${escapeHtml(candidate.reasonCodes.join(", "))}`,
      )
      .join("\n\n");
  }

  private async weights(): Promise<string> {
    const rows = await this.db.weightRows();
    return [
      "<b>Reason weights</b>",
      ...rows.map(
        (row) =>
          `<code>${escapeHtml(row.code)}</code> ${row.value.toFixed(3)} ` +
          `(samples ${row.samples})`,
      ),
    ].join("\n");
  }

  private configText(): string {
    const rules = this.rulesets?.current() ?? this.config.rules;
    const agent = this.config.agent;
    return [
      `<b>Current ruleset</b> <code>${escapeHtml(rules.rulesetId)}</code>`,
      `Cluster: ${rules.clusterMinInsiders} buyers in ${rules.clusterDays} days; $${rules.minBuyCluster} per buyer, $${rules.minTotal} total.`,
      `Single buy: $${rules.bigTrade} minimum. Stake increase threshold: ${rules.stakeJumpPct}%.`,
      `Repeat-alert cooldown: ${rules.expireDays} days.`,
      `<code>AGENT_TRIAGE_TOP_K=${agent.triageTopK} AGENT_MIN_SCORE=${agent.minScore}`,
      `AGENT_ALERT_MIN_CONFIDENCE=${agent.alertMinConfidence}`,
      `AGENT_WATCHLIST_MIN_CONFIDENCE=${agent.watchlistMinConfidence}</code>`,
    ].join("\n");
  }

  private async send(
    chatId: string,
    text: string,
    options: { html: boolean; replyTo: number | undefined },
  ): Promise<void> {
    for (const chunk of splitMessage(text).filter(Boolean)) {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const response = await this.fetchImpl(this.endpoint("sendMessage"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text: chunk,
              ...(options.html ? { parse_mode: "HTML" } : {}),
              ...(options.replyTo !== undefined && {
                reply_parameters: {
                  message_id: options.replyTo,
                  allow_sending_without_reply: true,
                },
              }),
              disable_web_page_preview: true,
            }),
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) {
            throw new Error(`Telegram sendMessage HTTP ${response.status}`);
          }
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (attempt === 0) await sleep(500);
        }
      }
      if (lastError) throw lastError;
    }
  }
}
