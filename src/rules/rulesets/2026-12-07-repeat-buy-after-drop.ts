import { dayDistance } from "../cluster.ts";
import type { Purchase } from "../types.ts";

export default class RepeatBuyAfterDrop {
  readonly label = "Second buy after a further drop";

  eligible(purchase: Purchase): boolean {
    return purchase.code === "P" && purchase.value > 0 &&
      (purchase.isOfficer || purchase.isDirector) && purchase.plan10b5_1 === false;
  }

  matches(purchase: Purchase, previous: Purchase, returnSinceFirst: number | null): boolean {
    const gap = dayDistance(purchase.filed, previous.filed);
    return this.eligible(purchase) && this.eligible(previous) &&
      purchase.issuerCik === previous.issuerCik && purchase.ownerCik === previous.ownerCik &&
      gap >= 10 && gap <= 45 && returnSinceFirst !== null && returnSinceFirst <= -0.10;
  }
}
