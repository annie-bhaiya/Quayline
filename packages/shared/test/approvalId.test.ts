import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { computeApprovalId, canonicalIntent, txPayload, diffHash } from "../src/approvalId.ts";

const vectors = JSON.parse(readFileSync(new URL("../../../contracts/vectors/approval_id.json", import.meta.url), "utf8"));
describe("approval_id golden vectors", () => {
  for (const c of vectors.cases) it(c.name, () => {
    const { intent, tx, payloadDigest, simDiff, expiry } = c.input;
    expect(canonicalIntent(intent)).toBe(c.expected.canonicalIntent);
    if (tx) expect(txPayload(tx)).toBe(c.expected.payloadHex);
    expect(diffHash(simDiff)).toBe(c.expected.diffHashHex);
    expect(computeApprovalId({ intent, tx, payloadDigest, simDiff, expiry })).toBe(c.expected.approvalId);
  });
});
