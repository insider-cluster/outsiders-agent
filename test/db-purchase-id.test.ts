import assert from "node:assert/strict";
import { test } from "node:test";

import { purchaseStorageId } from "../src/db-purchase-id.ts";

test("purchase storage IDs remain compatible with existing rows", () => {
  assert.equal(
    purchaseStorageId({
      accession: "0001234567-26-000001",
      ownerCik: "0007654321",
      tradeDate: "2026-11-19",
      code: "P",
      shares: 3000,
      price: 12.5,
      sharesAfter: 60_000,
    }),
    "61457ace219a12bd8f0b2e385f8f5744",
  );
});
