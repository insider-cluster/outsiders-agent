/**
 * Telegram command bot.
 *
 * It uses long polling (`getUpdates`) so the app does not need a webhook. Only
 * the configured chat ids can use the commands. `/help` and the native `/`
 * menu are populated with `setMyCommands`.
 */

import type { AppConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import type { ConnectorSet } from "./base.ts";
import type { LlmClient } from "../agent/llm.ts";
import type { SchedulerStatus } from "../agent/loop.ts";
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
}

export interface TelegramUpdate {
  update_id?: number;
  message?: {
    chat?: { id?: number | string; type?: string };
    text?: string;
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
  { command: "status", description: "Stato agent, scheduler, DB e connettori" },
  { command: "signals", description: "Ultimi segnali pubblicati" },
  { command: "watchlist", description: "Segnali in watchlist" },
  { command: "decisions", description: "Ultime decisioni dell'agente" },
  { command: "candidates", description: "Ultimi candidati e stato" },
  { command: "weights", description: "Pesi delle motivazioni" },
  { command: "config", description: "Soglie correnti di detection e decisione" },
  { command: "check_now", description: "Avvia subito un poll" },
  { command: "ping", description: "Verifica che il bot sia vivo" },
  { command: "help", description: "Elenco dei comandi" },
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
  if (!value) return "n/d";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return new Intl.DateTimeFormat("it-IT", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(date);
}

function secLink(url: string): string {
  if (!/^https:\/\/www\.sec\.gov\//.test(url)) return "";
  return `\n<a href="${escapeHtml(url)}">Filing SEC</a>`;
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
  private offset = 0;
  private running = false;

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
    if (!this.enabled) {
      this.logger.info("telegram commands disabled", {
        reason: this.config.mockMode ? "mock mode" : "missing bot token or chat id",
      });
      return;
    }
    await this.setCommands();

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
    this.startPolling();
  }

  stop(): void {
    this.running = false;
  }

  private startPolling(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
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

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const response = await this.fetchImpl(
          `${this.endpoint("getUpdates")}` +
            `?offset=${this.offset}&timeout=10&allowed_updates=%5B%22message%22%5D`,
          { signal: AbortSignal.timeout(20_000) },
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
    const chatId = update.message?.chat?.id;
    const text = update.message?.text?.trim();
    if (chatId === undefined || !text || !text.startsWith("/")) return;
    const chat = String(chatId);
    if (!this.allowed(chat)) {
      this.logger.warn("telegram command from unauthorized chat", { chat_id: chat });
      return;
    }

    const [rawCommand, ...args] = text.split(/\s+/);
    const command = (rawCommand ?? "").replace(/@.*$/, "").toLowerCase();
    this.logger.info("telegram command", { command, chat_id: chat });

    const hold = new SpriteTaskHold(this.logger, "2m", "outsiders-agent-command");
    await hold.acquire();
    try {
      const reply = await this.reply(command, args);
      await this.send(chat, reply);
    } catch (error) {
      this.logger.error("telegram command failed", {
        command,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.send(chat, "Errore durante il comando. Riprova tra poco.");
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
        return "Comando non riconosciuto. Usa /help per l'elenco.";
    }
  }

  private async checkNow(): Promise<string> {
    if (!this.triggerPoll) return "Polling manuale non configurato.";
    const result = await this.triggerPoll("telegram");
    return result.accepted
      ? "Poll avviato in background."
      : `Poll non avviato: ${result.reason}.`;
  }

  private help(): string {
    const lines = COMMANDS.map(
      (item) => `/${escapeHtml(item.command)} — ${escapeHtml(item.description)}`,
    );
    return [
      "<b>Outsiders Agent</b>",
      "Comandi disponibili:",
      ...lines,
      "",
      "Puoi aggiungere un numero: <code>/signals 10</code>.",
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
      `DB: ${stats.signals} segnali · ${stats.candidates} candidati · ${stats.decisions} decisioni`,
      `Acquisti: ${stats.purchases} · filing visti: ${stats.seenFilings} · eval: ${stats.evals}`,
      `Scheduler: ${scheduler.enabled ? "on" : "off"} · polls ${scheduler.polls} · ultimo ${formatDate(scheduler.last_run_at ?? "")}`,
      `Connettori: ${escapeHtml(connectors)}`,
      `LLM: ${escapeHtml(this.llm.statusText)}`,
      scheduler.last_error ? `Ultimo errore: ${escapeHtml(scheduler.last_error.slice(0, 180))}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private async signals(limit: number): Promise<string> {
    const signals = await this.db.listSignals(limit);
    if (signals.length === 0) return "Nessun segnale ancora.";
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
    if (signals.length === 0) return "Watchlist vuota.";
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
    if (decisions.length === 0) return "Nessuna decisione finale registrata.";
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
    if (candidates.length === 0) return "Nessun candidato registrato.";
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
      "<b>Pesi delle motivazioni</b>",
      ...rows.map(
        (row) =>
          `<code>${escapeHtml(row.code)}</code> ${row.value.toFixed(3)} ` +
          `(samples ${row.samples})`,
      ),
    ].join("\n");
  }

  private configText(): string {
    const rules = this.config.rules;
    const agent = this.config.agent;
    return [
      "<b>Soglie correnti</b>",
      `<code>CLUSTER_DAYS=${rules.clusterDays} CLUSTER_MIN_INSIDERS=${rules.clusterMinInsiders}`,
      `MIN_BUY_CLUSTER=${rules.minBuyCluster} MIN_TOTAL=${rules.minTotal}`,
      `BIG_TRADE=${rules.bigTrade} STAKE_JUMP_PCT=${rules.stakeJumpPct}`,
      `EXPIRE_DAYS=${rules.expireDays} SINGLE_BIG_ENABLED=${rules.singleBigEnabled}</code>`,
      `<code>AGENT_TRIAGE_TOP_K=${agent.triageTopK} AGENT_MIN_SCORE=${agent.minScore}`,
      `AGENT_ALERT_MIN_CONFIDENCE=${agent.alertMinConfidence}`,
      `AGENT_WATCHLIST_MIN_CONFIDENCE=${agent.watchlistMinConfidence}</code>`,
    ].join("\n");
  }

  private async send(chatId: string, html: string): Promise<void> {
    for (const chunk of splitMessage(html)) {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const response = await this.fetchImpl(this.endpoint("sendMessage"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text: chunk,
              parse_mode: "HTML",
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
