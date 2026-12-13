import type { Purchase } from "../types.ts";

export default class IssuerSpecificDrawdown {
  readonly label = "Issuer-specific drawdown";

  matches(purchase: Purchase, relativeReturn: number | null): boolean {
    return purchase.code === "P" && purchase.value > 0 &&
      purchase.plan10b5_1 === false && relativeReturn !== null && relativeReturn <= -0.20;
  }
}
