const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export function formatDollars(value: number): string {
  return dollars.format(value);
}

export function money(value: number, currency = "USD"): string {
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : "";
  let text: string;
  if (value >= 1e9) {
    text = `${(value / 1e9).toFixed(1)}B`;
  } else if (value >= 1e6) {
    text = `${(value / 1e6).toFixed(1)}M`;
  } else if (value >= 1e3) {
    text = `${(value / 1e3).toFixed(0)}k`;
  } else {
    text = value.toFixed(0);
  }
  return `${symbol}${text}`.trim();
}
