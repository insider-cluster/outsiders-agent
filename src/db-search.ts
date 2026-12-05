import type { SignalFilters } from "./db-interface.ts";

/** Escape LIKE metacharacters with `!` so user input stays literal. */
export function likePattern(value: string): string {
  return `%${value.replace(/[!%_]/g, "!$&")}%`;
}

const signalTextFields = [
  "ticker", "issuer_name", "kind", "title", "summary", "explanation",
  "news", "similar", "priority", "accession", "sec_url",
];

/** Every term must occur somewhere in the record. Search only text values, not top-level JSON keys. */
export function signalTextSearch(
  query: string,
  table: "signals" | "candidates",
  dialect: "sqlite" | "postgres",
): { clauses: string[]; params: string[] } {
  const params = query.trim().split(/\s+/u).filter(Boolean).map(likePattern);
  const payload = dialect === "postgres" ? "payload::json" : "payload";
  const fields = signalTextFields.map((field) => `${payload} ->> '${field}'`);
  fields.push("event_id", "status");
  if (table === "candidates") {
    fields.push(`${payload} ->> 'reasons'`, `${payload} ->> 'members'`, "reason_codes");
  }
  const text = fields.map((field) => `COALESCE(${field}, '')`).join(" || ' ' || ");
  const operator = dialect === "postgres" ? "ILIKE" : "LIKE";
  return { clauses: params.map(() => `(${text}) ${operator} ? ESCAPE '!'`), params };
}

export function signalListSearch(filters: SignalFilters, dialect: "sqlite" | "postgres") {
  const { clauses, params } = signalTextSearch(filters.query ?? "", "signals", dialect);
  const comparisons = [
    ["UPPER(ticker) = UPPER(?)", filters.ticker],
    ["kind = ?", filters.kind],
    ["status = ?", filters.status],
    ["generated_at >= ?", filters.generatedFrom],
    ["generated_at < ?", filters.generatedBefore],
  ] as const;
  for (const [clause, value] of comparisons) {
    if (value) {
      clauses.push(clause);
      params.push(value);
    }
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    direction: filters.order === "oldest" ? "ASC" : "DESC",
    params,
  };
}
