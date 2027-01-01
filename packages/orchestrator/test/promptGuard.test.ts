// The outgoing guard on a whole model prompt (assertPromptNoSecret): false positives that blocked harmless cloud requests,
// and the real leaks it must still stop.
import { describe, expect, it } from "vitest";
import { FIXED_MSGS, plannerMessages } from "../src/llm.ts";
import { Redactor } from "../src/redactor.ts";
import { assertPromptNoSecret } from "../src/secretFilter.ts";

const cv = [["alice", "Alice"], ["bob-lee", "Bob Lee"], ["cafe", "Cafe"]].map(([k, n], i) => ({ id: `contact:${k}`, name: n!, address: `0x${String(i + 1).repeat(40)}` as `0x${string}` }));
const cloudPrompt = (text: string) => {
  const red = new Redactor(cv, text);
  return plannerMessages(red.redactContext({ userText: text, contacts: cv, balances: [], memos: [], ens: [], docFields: [], remote: true, cloud: true }));
};
const localPrompt = (text: string) => plannerMessages({ userText: text, contacts: cv, balances: [], memos: [], ens: [], docFields: [], remote: false });
// BIP-39 test vector (public, never a real wallet)
const SEED = "abandon ability able about above absent absorb abstract absurd abuse access accident";

describe("outgoing model-prompt guard", () => {
  it("a harmless mention of a seed phrase is not blocked by our own system prompt's words", () => {
    for (const p of [cloudPrompt, localPrompt]) expect(() => assertPromptNoSecret(p("I already backed up my seed phrase on paper, now send Alice 1 USDC"), (m) => FIXED_MSGS.has(m))).not.toThrow();
  });
  it("a masked memo after the word password is not a password value", () => {
    expect(() => assertPromptNoSecret(cloudPrompt("I forgot my password for the gym app again, so pay Bob Lee 4 USDC for the day pass"), (m) => FIXED_MSGS.has(m))).not.toThrow();
  });
  it("still blocks a recovery phrase in the request", () => {
    expect(() => assertPromptNoSecret(localPrompt(`send Alice 1 USDC ${SEED.split(" ").reverse().join(" ")}`), (m) => FIXED_MSGS.has(m))).toThrow(/secret detected/);
  });
  it("still blocks a password with its value, placeholders around it or not", () => {
    expect(() => assertPromptNoSecret(localPrompt("my password is Cafe2026xyz, send Alice 1 USDC"), (m) => FIXED_MSGS.has(m))).toThrow(/secret detected/);
    expect(() => assertPromptNoSecret(cloudPrompt("my password is Cafe2026xyz, send Alice 1 USDC"), (m) => FIXED_MSGS.has(m))).toThrow(/secret detected/);
  });
  it("still blocks a recovery phrase split across two user messages", () => {
    const w = SEED.split(" ").reverse();
    const msgs = [{ role: "system", content: "x" }, { role: "user", content: w.slice(0, 6).join(" ") }, { role: "user", content: w.slice(6).join(" ") }];
    expect(() => assertPromptNoSecret(msgs, (m) => FIXED_MSGS.has(m))).toThrow(/secret detected/);
  });
});
