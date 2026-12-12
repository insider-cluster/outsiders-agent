import type { Purchase } from "../types.ts";

export default class OwnerRelativeSize {
  readonly label = "Purchase outside the buyer's routine";

  matches(purchase: Purchase, history: readonly Purchase[]): boolean {
    if (purchase.code !== "P" || !purchase.isOfficer || !(purchase.value > 0)) return false;
    const values = history.filter((row) => row.code === "P" && row.value > 0 &&
      row.issuerCik === purchase.issuerCik && row.ownerCik === purchase.ownerCik &&
      row.filed < purchase.filed).map((row) => row.value).sort((a, b) => a - b);
    if (values.length < 3) return false;
    const middle = Math.floor(values.length / 2);
    const median = (values[middle]! + values[Math.floor((values.length - 1) / 2)]!) / 2;
    return purchase.value >= 5 * median;
  }
}
