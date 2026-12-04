import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// NYSE core equities calendar: https://www.nyse.com/markets/hours-calendars
const holidays = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
  "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
  "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19",
  "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
]);
const earlyCloses = new Set([
  "2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24",
]);
const easternClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export function evaluationWindow(now: Date): { session: string; waitMs: number } | null {
  const parts = Object.fromEntries(easternClock.formatToParts(now).map(({ type, value }) => [type, value]));
  const session = `${parts.year}-${parts.month}-${parts.day}`;
  if (session < "2026-01-01" || session > "2028-12-31") {
    throw new Error(`NYSE calendar does not cover ${session}`);
  }
  if (parts.weekday === "Sat" || parts.weekday === "Sun" || holidays.has(session)) return null;

  const closeHour = earlyCloses.has(session) ? 13 : 16;
  const target = (closeHour + 3) * 60 * 60;
  const wallTime = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
  const waitMs = (target - wallTime) * 1000 - now.getMilliseconds();
  // The fuzzy hourly Fly wake-up can be early or late. Sleep only on Fly,
  // and give a delayed tick (or a failed attempt) a window to catch up.
  if (waitMs > 65 * 60_000 || waitMs < -75 * 60_000) return null;
  return { session, waitMs: Math.max(0, waitMs) };
}

async function main(): Promise<void> {
  const window = evaluationWindow(new Date());
  if (!window) return;

  const { SPRITE_URL: baseUrl, POLL_SECRET: secret } = process.env;
  if (!baseUrl || !secret) throw new Error("SPRITE_URL and POLL_SECRET are required");
  if (window.waitMs) {
    console.log(`eval ${window.session} waiting ${Math.ceil(window.waitMs / 1000)}s for scheduled time`);
    await delay(window.waitMs);
  }

  const url = new URL("/api/eval", baseUrl);
  for (let attempt = 1; attempt <= 11; attempt += 1) {
    let status = 0;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "X-Evaluation-Session": window.session },
        signal: AbortSignal.timeout(60_000),
      });
      status = response.status;
      await response.body?.cancel();
    } catch {
      // A lost reply is safe to retry with the same session key.
    }
    console.log(`eval ${window.session} http=${status || "err"} attempt=${attempt}`);
    if (status === 202 || status === 200) return;
    if (status !== 0 && status !== 409 && status < 500) break;
    if (attempt < 11) await delay(30_000);
  }
  throw new Error(`Could not start evaluation for ${window.session}`);
}

const script = process.argv[1];
if (!script || import.meta.url === pathToFileURL(script).href) await main();
