/**
 * Shared HTTP typing and small helpers.
 *
 * Every network client accepts an injectable fetch implementation so tests can
 * stay offline. Production uses Node 24's built in undici fetch.
 */

export type FetchLike = typeof fetch;

export const DEFAULT_USER_AGENT = "OutsidersAgent/0.1 (+https://github.com/insider-cluster)";

export async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (!text) throw new Error(`Empty response body (HTTP ${response.status})`);
  return JSON.parse(text) as T;
}

export function truncate(value: string, length = 300): string {
  return value.length <= length ? value : `${value.slice(0, length - 3)}...`;
}
