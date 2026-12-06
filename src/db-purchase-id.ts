import { createHash } from "node:crypto";
import type { Purchase } from "./rules/types.ts";

type PurchaseIdentity = Pick<
  Purchase,
  "accession" | "ownerCik" | "tradeDate" | "code" | "shares" | "price" | "sharesAfter"
>;

/** Preserve the primary key used by existing SQLite and Postgres purchase rows. */
export function purchaseStorageId(purchase: PurchaseIdentity): string {
  return createHash("sha1")
    .update(
      [
        purchase.accession,
        purchase.ownerCik,
        purchase.tradeDate,
        purchase.code,
        purchase.shares,
        purchase.price,
        purchase.sharesAfter,
      ].join("|"),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
}
