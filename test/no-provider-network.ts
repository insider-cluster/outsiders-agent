import assert from "node:assert/strict";
import { after } from "node:test";

let attempts = 0;
globalThis.fetch = async () => {
  attempts += 1;
  throw new Error("Inject a fetch fixture for external providers in tests");
};

after(() => {
  assert.equal(attempts, 0, "Unexpected use of the default provider HTTP transport");
});
