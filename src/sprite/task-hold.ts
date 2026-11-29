/**
 * Sprites Tasks API hold.
 *
 * A Task is not a process: it is a lease that keeps the Sprite active. The
 * poll/eval jobs acquire one before returning 202 and release it when the
 * background work finishes. Outside a Sprite the management socket is absent
 * and every operation is a harmless no-op.
 */

import { existsSync } from "node:fs";
import { request } from "node:http";

import type { Logger } from "../logger.ts";

const SOCKET_PATH = "/.sprite/api.sock";
const DEFAULT_TASK_NAME = "outsiders-agent";
const DEFAULT_EXPIRE = "5m";
const REFRESH_MS = 60_000;

interface ApiResult {
  status: number;
  body: string;
}

export interface TaskHoldSnapshot {
  available: boolean;
  active: boolean;
  last_refresh_at: string | null;
  expires_at: string | null;
  error: string | null;
}

export interface AcquireResult {
  ok: boolean;
  available: boolean;
  error: string | null;
}

export class SpriteTaskHold {
  private readonly logger: Logger;
  private readonly expire: string;
  private readonly taskName: string;
  private timer: NodeJS.Timeout | null = null;
  private active = false;
  private lastRefreshAt: string | null = null;
  private expiresAt: string | null = null;
  private lastError: string | null = null;

  constructor(logger: Logger, expire = DEFAULT_EXPIRE, taskName = DEFAULT_TASK_NAME) {
    this.logger = logger.child("sprite-task");
    this.expire = expire;
    this.taskName = taskName;
  }

  available(): boolean {
    return existsSync(SOCKET_PATH);
  }

  private api(method: "POST" | "PUT" | "DELETE" | "GET", path: string, body?: unknown): Promise<ApiResult> {
    const payload = body === undefined ? null : JSON.stringify(body);
    return new Promise<ApiResult>((resolve, reject) => {
      const req = request(
        {
          socketPath: SOCKET_PATH,
          path,
          method,
          timeout: 5_000,
          headers: {
            Host: "sprite",
            ...(payload
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": String(Buffer.byteLength(payload)),
                }
              : {}),
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("sprite task request timeout")));
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  private parseExpiry(result: ApiResult): void {
    try {
      const body = JSON.parse(result.body) as { expires_at?: string };
      if (body.expires_at) this.expiresAt = body.expires_at;
    } catch {
      // Empty or non-JSON bodies are acceptable; the local timestamps suffice.
    }
  }

  private async create(): Promise<void> {
    const result = await this.api("POST", "/v1/tasks", {
      name: this.taskName,
      expire: this.expire,
    });
    if (result.status === 409) {
      await this.refresh();
      return;
    }
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`POST /v1/tasks failed: ${result.status} ${result.body}`);
    }
    this.parseExpiry(result);
    this.lastRefreshAt = new Date().toISOString();
    this.lastError = null;
  }

  private async refresh(): Promise<void> {
    const result = await this.api("PUT", `/v1/tasks/${this.taskName}`, {
      expire: this.expire,
    });
    if (result.status === 404) {
      await this.create();
      return;
    }
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`PUT /v1/tasks failed: ${result.status} ${result.body}`);
    }
    this.parseExpiry(result);
    this.lastRefreshAt = new Date().toISOString();
    this.lastError = null;
  }

  async acquire(): Promise<AcquireResult> {
    if (!this.available()) return { ok: true, available: false, error: null };
    try {
      await this.create();
      this.active = true;
      this.timer = setInterval(() => {
        void this.refresh().catch((error: unknown) => {
          this.lastError = error instanceof Error ? error.message : String(error);
          this.logger.warn("sprite task refresh failed", { error: this.lastError });
        });
      }, REFRESH_MS);
      this.timer.unref();
      this.logger.info("sprite task acquired", { task: this.taskName, expire: this.expire });
      return { ok: true, available: true, error: null };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logger.warn("sprite task acquire failed", { error: this.lastError });
      return { ok: false, available: true, error: this.lastError };
    }
  }

  async release(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.active) return;
    this.active = false;
    if (!this.available()) return;
    try {
      await this.api("DELETE", `/v1/tasks/${this.taskName}`);
    } catch (error) {
      this.logger.warn("sprite task release failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  snapshot(): TaskHoldSnapshot {
    return {
      available: this.available(),
      active: this.active,
      last_refresh_at: this.lastRefreshAt,
      expires_at: this.expiresAt,
      error: this.lastError,
    };
  }
}
