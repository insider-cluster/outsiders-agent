/**
 * Minimal leveled logger with shallow secret redaction.
 *
 * The agent runs unattended on a Sprite, so logs must be plain text, line
 * oriented and safe to tail from /.sprite/logs/services. Metadata keys that
 * look like credentials are redacted before anything is printed.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  readonly level: LogLevel;
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

const SECRET_KEY = /(token|secret|password|authorization|api[_-]?key|user[_-]?agent)/i;

function redact(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (SECRET_KEY.test(key)) {
      safe[key] = "[redacted]";
    } else if (typeof value === "string" && value.length > 300) {
      safe[key] = `${value.slice(0, 297)}...`;
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

function emit(level: LogLevel, scope: string, message: string, meta?: Record<string, unknown>): void {
  const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(redact(meta))}` : "";
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${suffix}`;
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function createLogger(level: LogLevel = "info", scope = "app"): Logger {
  const threshold = RANK[level];
  const allowed = (candidate: LogLevel): boolean => RANK[candidate] >= threshold;
  return {
    level,
    debug: (message, meta) => {
      if (allowed("debug")) emit("debug", scope, message, meta);
    },
    info: (message, meta) => {
      if (allowed("info")) emit("info", scope, message, meta);
    },
    warn: (message, meta) => {
      if (allowed("warn")) emit("warn", scope, message, meta);
    },
    error: (message, meta) => {
      if (allowed("error")) emit("error", scope, message, meta);
    },
    child: (childScope) => createLogger(level, `${scope}:${childScope}`),
  };
}
