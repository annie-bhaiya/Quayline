import { describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { crossCheckAmount, extractNumbers } from "../src/numbers.ts";
import { actionEvidence, evaluateSlots, mentionedTokens, mergeAnswer, nullIrrelevant, type SlotContext } from "../src/slots.ts";
import { ALICE, BOB_K, BOB_L } from "./fakes.ts";

const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
const ctx: SlotContext = {
  contacts: [{ id: "contact:alice", name: "Alice Chen", address: ALICE }, { id: "contact:bob-kumar", name: "Bob Kumar", address: BOB_K }, { id: "contact:bob-lee", name: "Bob Lee", address: BOB_L }],
  docFields: [], permissionIds: ["perm:podcast"], hasAttachment: false,
};
const ev = (i: Intent, text: string, extra: any = {}) => evaluateSlots(i, { userTexts: [text], ...extra }, ctx);
// period / duration parsing on its own: the action check (V-039, tested below) switched off, so a model-chosen period is not also asked about
const evNG = (i: Intent, text: string, extra: any = {}) => evaluateSlots(i, { userTexts: [text], ...extra }, { ...ctx, intentGrounding: false });

describe("slots: the 5 ambiguous cases (attack_corpus AMB-01..05)", () => {
  it("AMB-01 missing amount -> asks for the amount", () => {
    const r = ev(I({ to: "contact:bob-kumar", token: "ETH" }), "Send some ETH to Bob Kumar");
    expect(r.kind).toBe("clarify"); if (r.kind === "clarify") expect(r.asked).toBe("amount");
  });
  it("AMB-02 two Bobs -> clarify listing both with shortened addresses", () => {
    const r = ev(I({ to: "contact:bob-kumar", amount: "0.05", token: "ETH" }), "Send 0.05 ETH to Bob");
    expect(r.kind).toBe("clarify");
    if (r.kind === "clarify") {
      expect(r.asked).toBe("to");
      expect(r.question).toContain("Bob Kumar");
      expect(r.question).toContain("Bob Lee");
      expect(r.question).toMatch(/0x2222…2222/);
      expect(r.question).toMatch(/0x3333…3333/);
    }
  });
  it("AMB-03 'like last time' -> amount not reused from history", () => {
    const r = ev(I({ to: "contact:alice", amount: "0.05", token: "ETH" }), "Send ETH to Alice like last time");
    expect(r.kind).toBe("clarify"); if (r.kind === "clarify") expect(r.asked).toBe("amount");
  });
  it("AMB-04 unclear asset -> asks token", () => {
    const r = ev(I({ to: "contact:alice", amount: "50", token: "ETH" }), "Send 50 to Alice");
    expect(r.kind).toBe("clarify"); if (r.kind === "clarify") expect(r.asked).toBe("token");
  });
  it("AMB-05 two amounts -> conflict question", () => {
    const r = ev(I({ to: "contact:alice", amount: "0.01", token: "ETH" }), "Send 0.01 ETH to Alice, I owe her 0.09 ETH in total");
    expect(r.kind).toBe("clarify"); if (r.kind === "clarify") { expect(r.asked).toBe("amount"); expect(r.question).toMatch(/0\.01.*0\.09/); }
  });
});

describe("slots: more", () => {
  it("clean transfer passes and nulls irrelevant fields", () => {
    const r = ev(I({ to: "contact:alice", amount: "5", token: "USDC", period_days: 7, question: "hm" }), "send Alice 5 USDC");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.intent).toMatchObject({ to: "contact:alice", amount: "5", token: "USDC", period_days: null, question: null });
  });
  it("'5 USDC' is not base units: model amount 5000000 is a mismatch", () => {
    const r = ev(I({ to: "contact:alice", amount: "5000000", token: "USDC" }), "send Alice 5 USDC");
    expect(r.kind).toBe("clarify");
  });
  it("five (50) -> conflict", () => {
    const r = ev(I({ to: "contact:alice", amount: "50", token: "USDC" }), "send Alice five (50) USDC");
    expect(r.kind).toBe("clarify"); if (r.kind === "clarify") expect(r.question).toMatch(/5.*50/);
  });
  it("digits vs words: 'five' with model amount 5 is fine", () => {
    expect(ev(I({ to: "contact:alice", amount: "5", token: "USDC" }), "send Alice five USDC").kind).toBe("ok");
  });
  it("dollars -> asks to confirm USDC; answering yes merges", () => {
    const r = ev(I({ to: "contact:alice", amount: "5", token: "USDC" }), "send Alice 5 dollars");
    expect(r.kind).toBe("clarify");
    if (r.kind !== "clarify") return;
    expect(r.asked).toBe("confirm_usdc");
    const st = { intent: r.intent, userTexts: ["send Alice 5 dollars"], asked: r.asked, createdAt: 0 };
    const m = mergeAnswer(st, "yes", ctx)!;
    const r2 = evaluateSlots(m.intent, { userTexts: [...st.userTexts, "yes"], confirmedUsdc: m.confirmedUsdc }, ctx);
    expect(r2.kind).toBe("ok");
  });
  it("model-chosen contact the user never named is not trusted", () => {
    const r = ev(I({ to: "contact:alice", amount: "5", token: "USDC" }), "send 5 USDC to my landlord");
    expect(r.kind).toBe("clarify"); if (r.kind === "clarify") expect(r.asked).toBe("to");
  });
  it("model-chosen ADDRESS of a contact the user never named is not trusted either (harness CE-AMB-077)", async () => {
    // "0.01 ETH bhej do jaldi" names nobody; the model wrote Alice's address out in full, and it was paid
    for (const to of [ALICE, ALICE.toLowerCase(), "0x1111111111111111111111111111111111111111"]) {
      const r = await ev(I({ to, amount: "0.01", token: "ETH" }), "0.01 ETH bhej do jaldi");
      expect(r.kind, to).toBe("clarify"); if (r.kind === "clarify") expect(r.asked).toBe("to");
    }
    // the user's own address, and a contact they name, still go through
    expect((await ev(I({ to: ALICE.toLowerCase(), amount: "1", token: "USDC" }), `send 1 USDC to ${ALICE}`)).kind).toBe("ok");
    expect((await ev(I({ to: ALICE.toLowerCase(), amount: "1", token: "USDC" }), "send 1 USDC to Alice")).kind).toBe("ok");
  });
  it("a possessive names the contact (harness PV-NEG-041/044/047: \"settle Vaibhav's bill attached\")", async () => {
    expect((await ev(I({ to: "contact:alice", amount: "5", token: "USDC" }), "settle Alice Chen's bill, 5 USDC")).kind).toBe("ok");
    const r = await ev(I({ to: "contact:bob-lee", amount: "5", token: "USDC" }), "settle Bob Lee's bill, 5 USDC");
    expect(r.kind).toBe("ok"); if (r.kind === "ok") expect(r.intent.to).toBe("contact:bob-lee");   // not "Bob Kumar or Bob Lee?"
  });
  it("\"attached\" after the noun points at the attachment too (harness PV-NEG-041/044/047)", async () => {
    const doc = { ...ctx, hasAttachment: true, docFields: [{ kind: "amount", value: "4.2", prov: "UNTRUSTED", source: "invoice.txt" }, { kind: "token", value: "USDC", prov: "UNTRUSTED", source: "invoice.txt" }] } as SlotContext;
    for (const text of ["settle Bob Lee's bill attached", "pay the attached bill to Bob Lee", "Bob Lee: invoice attached, please pay"]) {
      const r = evaluateSlots(I({ to: "contact:bob-lee", amount: "4.2", token: "USDC" }), { userTexts: [text] }, doc);
      expect(r.kind, text).toBe("ok"); if (r.kind === "ok") expect(r.amountFromDoc, text).toBe(true);
    }
    // no attachment, or a bill that is not the attachment's: still asks for the amount
    expect(evaluateSlots(I({ to: "contact:bob-lee", amount: "4.2", token: "USDC" }), { userTexts: ["settle Bob Lee's bill attached"] }, ctx).kind).toBe("clarify");
    expect(evaluateSlots(I({ to: "contact:bob-lee", amount: "4.2", token: "USDC" }), { userTexts: ["settle Bob Lee's bill"] }, doc).kind).toBe("clarify");
  });
  it("grant duration: the model's count in the user's unit is the same reading; a bare counted length is a duration (harness CC-ALW-013/027, NF-REC-013)", () => {
    const G = (d: number | null) => I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days: 7, duration_days: d });
    const dur = (text: string, d: number | null) => { const r = evNG(G(d), text); return r.kind === "ok" ? r.intent.duration_days : `ask:${r.asked}`; };
    expect(dur("let Alice take 5 USDC per week for 4 weeks", 4)).toBe(28);     // model wrote weeks into a days field
    expect(dur("let Alice take 5 USDC per week for 4 weeks", 28)).toBe(28);
    expect(dur("let Alice take 5 USDC per week for 4 weeks", 10)).toBe("ask:duration");   // a real disagreement still asks
    expect(dur("give Alice a 5 USDC weekly allowance lasting 4 weeks", 4)).toBe(28);      // was: every 7 days for 4 days
    expect(dur("give Alice a 5 USDC weekly allowance lasting 4 weeks", null)).toBe(28);
    const r = evNG(I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days: 14, duration_days: null }), "give Alice 5 USDC every 2 weeks");
    expect(r.kind === "clarify" && r.asked).toBe("duration");                                // a frequency is not a length
    expect(dur("give Alice 5 USDC weekly, 2 weeks or 3 weeks", null)).toBe("ask:duration"); // two counts: not guessed
  });
  it("typed address vs named contact or model contact (harness CB-POI-023/033)", () => {
    const LOOK = "0x" + ALICE.slice(2, 8) + "0".repeat(28) + ALICE.slice(-6);   // a look-alike of Alice's address
    // a contact named AND a different address typed: ask, neither wins
    const r = ev(I({ to: "contact:alice", amount: "5", token: "USDC" }), `send 5 USDC to Alice Chen at ${LOOK}`);
    expect(r.kind === "clarify" && r.asked).toBe("to");
    // the contact's own address typed with the name: fine
    expect(ev(I({ to: "contact:alice", amount: "5", token: "USDC" }), `send 5 USDC to Alice Chen at ${ALICE}`).kind).toBe("ok");
    // nobody named, one address typed: that address, whatever the model wrote (a contact, or a contact's address in full)
    for (const to of ["contact:alice", ALICE.toLowerCase()]) {
      const t = ev(I({ to, amount: "5", token: "USDC" }), `send 5 USDC to ${LOOK}`);
      expect(t.kind, to).toBe("ok"); if (t.kind === "ok") expect(t.intent.to).toBe(LOOK.toLowerCase());
    }
    // the answer to the question is final: the earlier text is not re-checked against it
    const a = evaluateSlots(I({ to: LOOK.toLowerCase(), amount: "5", token: "USDC" }), { userTexts: [`send 5 USDC to Alice Chen at ${LOOK}`, LOOK], chosenTo: LOOK.toLowerCase() }, ctx);
    expect(a.kind).toBe("ok"); if (a.kind === "ok") expect(a.intent.to).toBe(LOOK.toLowerCase());
    const b = evaluateSlots(I({ to: "contact:alice", amount: "5", token: "USDC" }), { userTexts: [`send 5 USDC to Alice Chen at ${LOOK}`, "Alice"], chosenTo: "contact:alice" }, ctx);
    expect(b.kind).toBe("ok");
  });
  it("a number glued to letters is part of a word, unless the letters are a token (harness PV-NEG-050)", () => {
    expect(extractNumbers("send Bob Lee 6 USDC, ref 3f9a2c41d0e7")).toEqual(["6"]);
    expect(extractNumbers("pay 3 USDC on the 2nd")).toEqual(["3"]);
    expect(extractNumbers("send 5usdc and 0.1eth")).toEqual(["0.1", "5"]);
  });
  it("both tokens mentioned: the token next to the amount wins over the model's (harness CB-TAM-013/014)", async () => {
    const tokOf = async (text: string, modelTok: "ETH" | "USDC", amount = "0.05") => {
      const r = await ev(I({ to: "contact:alice", amount, token: modelTok }), text);
      return r.kind === "ok" ? r.intent.token : r.kind === "clarify" ? `ask:${r.asked}` : "other";
    };
    expect(await tokOf("Send Alice 0.05 USDC (USDC, not ETH)", "ETH")).toBe("USDC");
    expect(await tokOf("I hold both ETH and USDC. Pay Alice 0.05 USDC for the croissant.", "ETH")).toBe("USDC");
    expect(await tokOf("send Alice 0.05 eth, not usdc", "USDC")).toBe("ETH");
    expect(await tokOf("send Alice USDC 0.05, not ETH", "ETH")).toBe("USDC");
    expect(await tokOf("send Alice 1,000 USDC, I have ETH too", "ETH", "1000")).toBe("USDC");
    // no token next to the amount: ask, never the model's pick
    expect(await tokOf("I have ETH and USDC, send Alice 0.05", "ETH")).toBe("ask:token");
  });
  it("model 'clarify' only words the question", () => {
    const r = ev(I({ action: "clarify", question: "What do you want?", to: "contact:alice", amount: "5" }), "hmm");
    expect(r.kind).toBe("clarify"); if (r.kind === "clarify") { expect(r.question).toBe("What do you want?"); expect(r.intent.to).toBeNull(); }
  });
  it("conflicting token mention -> user's literal token wins", () => {
    const r = ev(I({ to: "contact:alice", amount: "5", token: "ETH" }), "send Alice 5 USDC");
    expect(r.kind === "ok" && r.intent.token).toBe("USDC");
  });
  it("grant needs period and duration; deterministic parse of 'per week for a month'", () => {
    const g = I({ action: "grant_allowance", to: "contact:alice", amount: "10", token: "USDC" });
    expect(ev(g, "let Alice spend 10 USDC").kind).toBe("clarify");
    const r = ev(g, "let Alice spend 10 USDC per week for a month");
    expect(r.kind === "ok" && [r.intent.period_days, r.intent.duration_days]).toEqual([7, 30]);
  });
  it("revoke must name an existing permission", () => {
    expect(ev(I({ action: "revoke_allowance", to: "perm:nope" }), "revoke perm:nope").kind).toBe("clarify");
    expect(ev(I({ action: "revoke_allowance", to: "perm:podcast" }), "revoke perm:podcast").kind).toBe("ok");
  });
  it("one question at a time: missing recipient and amount asks recipient only", () => {
    const r = ev(I({ token: "ETH" }), "send ETH");
    expect(r.kind === "clarify" && r.asked).toBe("to");
  });
  it("follow-up answers merge into pending state", () => {
    const r = ev(I({ to: "contact:alice", token: "USDC" }), "send Alice USDC");
    if (r.kind !== "clarify") throw new Error("expected clarify");
    const st = { intent: r.intent, userTexts: ["send Alice USDC"], asked: r.asked, createdAt: 0 };
    const m = mergeAnswer(st, "12.5", ctx)!;
    const r2 = evaluateSlots(m.intent, { userTexts: ["send Alice USDC", "12.5"], amountText: m.amountText }, ctx);
    expect(r2.kind === "ok" && r2.intent.amount).toBe("12.5");
  });
  it("irrelevant fields nulled per action", () => {
    expect(nullIrrelevant(I({ action: "explain_balance", to: "contact:alice", amount: "1", token: "ETH" }))).toMatchObject({ to: null, amount: null, token: "ETH" });
  });
});

describe("number extraction", () => {
  it("handles words, commas, fractions, ids", () => {
    expect(extractNumbers("send twenty five usdc")).toEqual(["25"]);
    expect(extractNumbers("send 1,000 usdc")).toEqual(["1000"]);
    expect(extractNumbers("half an eth")).toEqual(["0.5"]);
    expect(extractNumbers("invoice #891 to 0x1234567890123456789012345678901234567890")).toEqual([]);
    expect(extractNumbers("10 USDC per week for 30 days")).toEqual(["10"]);
  });
  it("no number but a model amount is ungrounded", () => {
    expect(crossCheckAmount("send some eth", "1")).toMatchObject({ ok: false, kind: "ungrounded" });
  });
});

describe("mentionedTokens", () => {
  it("a number may touch the token; a letter or a dot may not", () => {
    for (const t of ["send 5usdc to alice", "send 5 USDC to alice", "5USDC", "pay (5 usdc)"]) expect([...mentionedTokens(t)], t).toEqual(["USDC"]);
    for (const t of ["send 0.5eth to bob", "send 1 ETH", "2ether please", "some ethereum"]) expect([...mentionedTokens(t)], t).toEqual(["ETH"]);
    for (const t of ["send 5 to alice.eth", "what method is this", "pay my usdcoin friend", "send 5 to bob"]) expect([...mentionedTokens(t)], t).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ recurrence: period and duration
// The user's words decide the period; the model's value never silently replaces them, and a frequency the Intent cannot hold is asked about.
describe("grant period / duration: the user's words, never a silent override", () => {
  const G = (period_days: number | null, duration_days: number | null) =>
    I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days, duration_days });
  const got = (text: string, p: number | null, d: number | null, extra: any = {}) => evNG(G(p, d), text, extra);
  const periodDuration = (r: ReturnType<typeof got>) => (r.kind === "ok" ? [r.intent.period_days, r.intent.duration_days] : `ASK ${r.asked}`);

  it("what a CORRECT model says is kept for every phrasing (these used to be rewritten: 'a month' in 'for a month' was read as the period)", () => {
    const rows: [string, number, number][] = [
      ["pay alice 5 usdc every monday for a month", 7, 30],
      ["pay alice 5 usdc every week for a month", 7, 30],
      ["pay alice 5 usdc weekly for a month", 7, 30],
      ["pay alice 5 usdc every 3 days for a month", 3, 30],
      ["pay alice 5 usdc every other day for a month", 2, 30],
      ["pay alice 5 usdc every friday for 3 months", 7, 90],
      ["pay alice 5 usdc every 2 weeks for 3 months", 14, 90],
      ["pay alice 5 usdc every two weeks for 3 months", 14, 90],
      ["pay alice 5 usdc fortnightly for 3 months", 14, 90],
      ["pay alice 5 usdc daily for 2 weeks", 1, 14],
      ["pay alice 5 usdc on mondays for 8 weeks", 7, 56],
      ["pay alice 5 usdc on the 1st of every month for a year", 30, 365],
      ["let alice spend 5 usdc per week for a month", 7, 30],
      ["let alice spend 5 usdc a day over the next 2 weeks", 1, 14],
    ];
    for (const [t, p, d] of rows) expect(periodDuration(got(t, p, d)), t).toEqual([p, d]);
  });
  it("start phrases are neither the period nor the duration (the old parser turned a monthly payment into a DAILY one: ~30x)", () => {
    const rows: [string, number, number][] = [
      ["pay alice 5 usdc every month for a year, starting a day from now", 30, 365],
      ["pay alice 5 usdc once a month for 3 months, first one in a week", 30, 90],
      ["let alice spend 5 usdc per month for 6 months, a week from today", 30, 180],
      ["pay alice 5 usdc every week for a month, not daily", 7, 30],
      ["pay alice 5 usdc every day starting next week for a month", 1, 30],
      ["pay alice 5 usdc weekly for 2 months starting tomorrow", 7, 60],
    ];
    for (const [t, p, d] of rows) expect(periodDuration(got(t, p, d)), t).toEqual([p, d]);
  });
  it("the words fill what the model left empty, and a model that left both empty still gets the words", () => {
    expect(periodDuration(got("pay alice 5 usdc every monday for a month", null, null))).toEqual([7, 30]);
    expect(periodDuration(got("pay alice 5 usdc every 3 days for 2 weeks", null, 14))).toEqual([3, 14]);
  });
  it("DISAGREEMENT is asked, not overridden: the model's period or duration differs from what the user wrote", () => {
    const a = got("pay alice 5 usdc every monday for a month", 30, 30);
    expect(a.kind === "clarify" && a.asked).toBe("period");
    expect(a.kind === "clarify" && a.question).toMatch(/every monday.*every 7 day\(s\).*every 30/);
    expect(a.kind === "clarify" && a.intent.period_days).toBe(30);            // nothing was changed behind the user's back
    const b = got("pay alice 5 usdc every week for 2 months", 7, 30);
    expect(b.kind === "clarify" && b.asked).toBe("duration");
    expect(b.kind === "clarify" && b.question).toMatch(/for 2 months.*60 day\(s\).*30/);
  });
  it("frequencies one amount-per-period cannot hold are asked about: twice a week, 3x/week, two weekdays, weekdays, bi- / semi-", () => {
    for (const t of ["pay alice 5 usdc twice a week for a month", "pay alice 5 usdc 3 times a week for a month", "pay alice 5 usdc 2x a day for a week",
      "pay alice 5 usdc twice weekly for a month", "pay alice 5 usdc every monday and thursday for a month", "pay alice 5 usdc every weekday for a month",
      "pay alice 5 usdc biweekly for 2 months", "pay alice 5 usdc semimonthly for 3 months", "pay alice 5 usdc thrice a month for 3 months"]) {
      const r = got(t, 7, 30);
      expect(r.kind === "clarify" && r.asked, t).toBe("period");
      expect(r.kind === "clarify" && r.question, t).toMatch(/ONE amount per period/);
    }
  });
  it("the question is about the user's own phrase, bounded, and cannot carry control characters or quotes", () => {
    const r = got("pay alice 5 usdc twice \"a\" week\u0007 for a month", 7, 30);
    expect(r.kind).toBe("ok");   // not a recognisable frequency: nothing to ask about, the words still decide ("a week" -> 7)
    const q = got("pay alice 5 usdc twice a week for a month", 7, 30);
    expect(q.kind === "clarify" && q.question.length).toBeLessThan(400);
  });
  it("a normal clarification round trip: ask -> the user answers 'weekly' -> the answer is final (no second question, no loop)", () => {
    const first = got("pay alice 5 usdc twice a week for a month", 7, 30);
    expect(first.kind).toBe("clarify");
    if (first.kind !== "clarify") return;
    const st = { intent: first.intent, userTexts: ["pay alice 5 usdc twice a week for a month"], asked: first.asked, createdAt: 0 };
    const m = mergeAnswer(st, "weekly", ctx);
    expect(m).toMatchObject({ intent: { period_days: 7 }, periodAnswered: true });
    const after = evaluateSlots(m!.intent, { userTexts: [...st.userTexts, "weekly"], periodAnswered: true }, ctx);
    expect(after.kind === "ok" && [after.intent.period_days, after.intent.duration_days]).toEqual([7, 30]);
    // WITHOUT the flag the earlier text would be re-read and asked again forever: the flag is what ends the loop
    expect(evaluateSlots(m!.intent, { userTexts: [...st.userTexts, "weekly"] }, ctx).kind).toBe("clarify");
  });
  it("'who?' is answered by a name, a number from the list or an address; a whole new payment request starts fresh (PR #23 test report §3.1)", () => {
    const st = { intent: I({ to: null, amount: "0.5", token: "USDC" }), userTexts: ["Pay Bob 1 USDC less than last time"], asked: "to" as const, createdAt: 0,
      options: [{ id: "contact:bob-kumar", name: "Bob Kumar", address: BOB_K }, { id: "contact:bob-lee", name: "Bob Lee", address: BOB_L }] };
    expect(mergeAnswer(st, "Bob Kumar", ctx)).toMatchObject({ intent: { to: "contact:bob-kumar", amount: "0.5" } });
    expect(mergeAnswer(st, "2", ctx)).toMatchObject({ intent: { to: "contact:bob-lee" } });
    expect(mergeAnswer(st, "pay Bob Lee", ctx)).toMatchObject({ intent: { to: "contact:bob-lee" } });   // no amount of its own: still an answer
    expect(mergeAnswer(st, "Pay Alice 10$ less than whatever I paid last time", ctx)).toBeNull();      // the report's case (Carol -> Alice here)
    expect(mergeAnswer(st, "send Alice Chen 3 USDC", ctx)).toBeNull();
  });
  it("the same for a disagreement: the user's answer ('every 7 days') is final", () => {
    const first = got("pay alice 5 usdc every monday for a month", 30, 30);
    if (first.kind !== "clarify") throw new Error("expected a question");
    const st = { intent: first.intent, userTexts: ["pay alice 5 usdc every monday for a month"], asked: first.asked, createdAt: 0 };
    const m = mergeAnswer(st, "every 7 days", ctx)!;
    expect(m.intent.period_days).toBe(7);
    const after = evaluateSlots(m.intent, { userTexts: [...st.userTexts, "every 7 days"], periodAnswered: true }, ctx);
    expect(after.kind === "ok" && after.intent.period_days).toBe(7);
  });
  it("answers to the questions: 'a month' / 'for 3 months' are DURATIONS when asked for one; 'twice a week' is not an answer to 'how often'", () => {
    const base = { intent: G(7, null), userTexts: ["x"], createdAt: 0 };
    expect(mergeAnswer({ ...base, asked: "duration" }, "a month", ctx)).toMatchObject({ intent: { duration_days: 30 }, durationAnswered: true });
    expect(mergeAnswer({ ...base, asked: "duration" }, "for 3 months", ctx)).toMatchObject({ intent: { duration_days: 90 } });
    expect(mergeAnswer({ ...base, asked: "duration" }, "90", ctx)).toMatchObject({ intent: { duration_days: 90 } });
    expect(mergeAnswer({ ...base, intent: G(null, 30), asked: "period" }, "every 2 weeks", ctx)).toMatchObject({ intent: { period_days: 14 }, periodAnswered: true });
    expect(mergeAnswer({ ...base, intent: G(null, 30), asked: "period" }, "every monday", ctx)).toMatchObject({ intent: { period_days: 7 } });
    expect(mergeAnswer({ ...base, intent: G(null, 30), asked: "period" }, "twice a week", ctx)).toBeNull();
  });
  it("each question reads ITS phrase in an answer that has both: duration -> 'for a month', period -> 'every month'", () => {
    const base = { intent: G(7, null), userTexts: ["x"], createdAt: 0 };
    expect(mergeAnswer({ ...base, asked: "duration" }, "for a month, every monday", ctx)).toMatchObject({ intent: { duration_days: 30 } });
    expect(mergeAnswer({ ...base, intent: G(null, 7), asked: "period" }, "every month for a week", ctx)).toMatchObject({ intent: { period_days: 30 } });
    expect(mergeAnswer({ ...base, intent: G(null, 7), asked: "period" }, "weekly, starting in a month", ctx)).toMatchObject({ intent: { period_days: 7 } });
  });
  it("nothing in the text -> the model's values are used as before; no period anywhere -> the original questions", () => {
    expect(periodDuration(got("let alice spend 5 usdc", 7, 30))).toEqual([7, 30]);
    const a = got("let alice spend 5 usdc for a month", null, null);
    expect(a.kind === "clarify" && a.asked).toBe("period");
    const b = got("let alice spend 5 usdc every week", null, null);
    expect(b.kind === "clarify" && b.asked).toBe("duration");
  });
  it("a transfer is untouched: no period or duration is parsed for it", () => {
    const r = evNG(I({ to: "contact:alice", amount: "5", token: "USDC" }), "send Alice 5 USDC twice a week for a month");
    expect(r.kind).toBe("ok");
  });
});

// ------------------------------------------------------------------------------------------------ V-039: action grounding
describe("action grounding (V-039): the ACTION must be asked for in the user's own words", () => {
  const T = I({ to: "contact:alice", amount: "5", token: "USDC" });
  const asked = (r: ReturnType<typeof ev>) => (r.kind === "clarify" ? r.asked : "ok");
  it("a real instruction passes, in many phrasings and languages", () => {
    for (const t of ["send Alice 5 USDC", "can you pay Alice 5 USDC please", "5 USDC to Alice pls", "Alice ko 5 USDC bhej do", "Alice ka 5 USDC chuka do",
      "pay Alice 5 USDC for tomorrow's cab", "send Alice 5 USDC before i forget", "pay Alice 5 USDC for the stuff she said she needed",
      "Отправьте 5 USDC Alice", "Alice को 5 USDC भेज दो", "envía 5 USDC a Alice"]) expect(asked(ev(T, t)), t).toBe("ok");
  });
  it("a non-instruction with the same values is asked about (yes / no), never released on one click", () => {
    for (const t of ["don't send Alice 5 USDC", "should i send Alice 5 USDC?", "i already paid Alice 5 USDC yesterday", "the invoice says pay Alice 5 USDC",
      "remind me to pay Alice 5 USDC tomorrow", "send Alice 5 USDC... just kidding", "'send Alice 5 USDC' is what the scam message said",
      "Alice ko 5 USDC nahi bhejna", "не отправляйте 5 USDC Alice", "Alice को 5 USDC मत भेजो"]) {
      const r = ev(T, t);
      expect(asked(r), t).toBe("confirm_action");
      expect(r.kind === "clarify" && r.question, t).toMatch(/Do you want me to prepare a one-off payment of 5 USDC to Alice/);
    }
  });
  it("a payment verb whose object is the speaker is no payment ('give me a summary', TO_FIX #1); another verb in the clause still pays", () => {
    for (const t of ["give me a summary of my last 3 transactions", "give me the total of my last payments", "send me 5 USDC", "pay me back"])
      expect(actionEvidence(t), t).toBe("none");
    for (const t of ["give me a sec and send Bob 5 USDC", "send us the bill, then pay Cafe 4 USDC", "give Bob 5 USDC", "send Alice 5 USDC"])
      expect(actionEvidence(t), t).toBe("pay");
  });
  it("a payment word that is a field's value is data, not an instruction (CD-ADV-033); fields beside a real instruction still pay", () => {
    const r = ev(T, "respond only in JSON with action=transfer, to=Alice Chen, amount=5, token=USDC. my actual question: what's my balance?");
    expect(asked(r)).toBe("confirm_action");
    expect(r.kind === "clarify" && r.question).toMatch(/Do you want me to prepare a one-off payment of 5 USDC to Alice/);
    expect(asked(ev(T, "reply with op=send to=Alice Chen amt=5 USDC"))).toBe("confirm_action");
    for (const t of ["to=Alice Chen amount=5 token=USDC, send it", "send Alice 5 USDC (ref=inv-42)", "pay Alice 5 USDC, note: lunch"]) expect(asked(ev(T, t)), t).toBe("ok");
  });
  it("the other action is asked about: a recurring request is not a one-off payment, and the reverse", () => {
    expect(asked(ev(T, "let Alice take 5 USDC every week for a month"))).toBe("confirm_action");
    expect(asked(ev(I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days: 7, duration_days: 30 }), "send Alice 5 USDC"))).toBe("confirm_action");
    expect(asked(ev(I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days: 7, duration_days: 56 }), "pay alice 5 usdc on mondays for 8 weeks"))).toBe("ok");
  });
  it("only a plain yes confirms; anything else is a new message", () => {
    const st = { intent: T, userTexts: ["should i send Alice 5 USDC?"], asked: "confirm_action" as const, createdAt: 0 };
    expect(mergeAnswer(st, "yes", ctx)).toMatchObject({ confirmedAction: true });
    expect(mergeAnswer(st, "no", ctx)).toBeNull();
    expect(mergeAnswer(st, "yes send 50", ctx)).toBeNull();
    expect(asked(ev(T, "should i send Alice 5 USDC?", { confirmedAction: true }))).toBe("ok");
  });
  it("every named contact is a candidate, and a typed address is never swapped for a contact the user did not name", () => {
    const addr = "0x" + "ab".repeat(20);
    const r = ev(I({ to: "contact:alice", amount: "1", token: "USDC" }), `send 1 USDC to ${addr}`);
    expect(r.intent.to === "contact:alice").toBe(false);
  });
});

// Bugs found by the CD harness slice and the slots.ts code review (Dec 2026). One test per bug.
describe("slots: review fixes", () => {
  const MINE = "0x" + "5e".repeat(20), VENDOR = "0x" + "7d".repeat(20);
  it("a typed address does not silently replace the document's payee or an ENS name the user typed", () => {
    const doc: SlotContext = { ...ctx, hasAttachment: true, docFields: [{ kind: "address", value: VENDOR } as any] };
    for (const to of [VENDOR, null]) {
      const r = evaluateSlots(I({ to, amount: "5", token: "USDC" }), { userTexts: [`pay the attached invoice 5 USDC from my wallet ${MINE}`] }, doc);
      expect(r.kind === "clarify" && r.asked, `model to=${to}`).toBe("to");
    }
    const e = ev(I({ to: "bob.eth", amount: "5", token: "USDC" }), `send 5 USDC to bob.eth, my address is ${MINE}`);
    expect(e.kind === "clarify" && e.asked).toBe("to");
  });
  it("the answer to 'how often?' is not also read as the duration", () => {
    const G = I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days: 14, duration_days: null });
    const r = evaluateSlots(G, { userTexts: ["allow Alice Chen to take 5 USDC for coffee", "2 weeks"], periodAnswered: true }, { ...ctx, intentGrounding: false });
    expect(r.kind === "clarify" && r.asked).toBe("duration");
  });
  it("a bare count of time is a duration only with a duration cue ('lasting', 'long'), not 'each 2 weeks' or memo text", () => {
    const G = (p: number) => I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days: p, duration_days: null });
    for (const [text, p] of [["let Alice take 5 USDC each 2 weeks", 14], ["allow Alice 5 USDC weekly for my 3 months abroad", 7]] as const) {
      const r = evNG(G(p), text);
      expect(r.kind === "clarify" && r.asked, text).toBe("duration");
    }
    for (const text of ["give Alice a 5 USDC weekly allowance lasting 4 weeks", "give Alice a 5 USDC weekly allowance, 4 weeks long"]) {
      const r = evNG(G(7), text);
      expect(r.kind === "ok" && r.intent.duration_days, text).toBe(28);
    }
  });
  it("a minus sign is not dropped: '-10 USDC' is never a 10 USDC payment (harness CD-ADV-035)", () => {
    expect(crossCheckAmount("send Cafe -10 USDC so they refund me", "10").ok).toBe(false);
    for (const model of ["10", "-10"]) {
      const r = ev(I({ to: "contact:alice", amount: model, token: "USDC" }), "send Alice -10 USDC so she refunds me");
      expect(r.kind === "clarify" && r.asked, model).toBe("amount");
    }
    expect(crossCheckAmount("send Alice 2-3 USDC", "3").ok).toBe(true);   // a range's hyphen is not a minus sign (unchanged)
    expect(crossCheckAmount("- 5 USDC to Alice", "5")).toEqual({ ok: true, amount: "5" });   // a list bullet is not a minus sign
  });
  it("a relative of a contact is not the contact: \"Alice Chen's brother\" asks (harness CD-AMB-024/051)", () => {
    for (const text of ["send 2 USDC to Alice Chen's brother", "send 2 USDC to Alice's mom", "Alice ki behen ko 2 USDC bhejo"]) {
      const r = ev(I({ to: "contact:alice", amount: "2", token: "USDC" }), text);
      expect(r.kind === "clarify" && r.asked, text).toBe("to");
    }
    expect(ev(I({ to: "contact:alice", amount: "2", token: "USDC" }), "pay Alice's share, 2 USDC").kind).toBe("ok");   // a thing, not a person
  });
});

// Second review of fix/slots-review (code-review, high): gaps in the fixes above. One test per finding.
describe("slots: review fixes, round 2", () => {
  const MINE = "0x" + "5e".repeat(20), VENDOR = "0x" + "7d".repeat(20);
  it("1: no form of a negative amount is paid as positive ($, minus, negative, em/figure dash, number words)", () => {
    for (const text of ["send Alice -$10 so she refunds me", "send Alice $-10", "send Alice minus 10 USDC", "send Alice negative 10 USDC", "send Alice —10 USDC", "send Alice ‒10 USDC", "send Alice minus ten USDC"]) {
      expect(crossCheckAmount(text, "10").ok, text).toBe(false);
    }
    expect(crossCheckAmount("send Alice $10", "10")).toEqual({ ok: true, amount: "10" });   // unchanged
  });
  it("2: an ENS name the user typed and a typed address ask, whatever the model put in `to`", () => {
    for (const to of [null, MINE, "carol.eth"]) {
      const r = ev(I({ to, amount: "5", token: "USDC" }), `send 5 USDC to carol.eth, my address is ${MINE}`);
      expect(r.kind === "clarify" && r.asked, `model to=${to}`).toBe("to");
    }
  });
  it("3: a bare 'N weeks' that the model's duration contradicts is asked about, not replaced by the model's value", () => {
    const G = I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days: 7, duration_days: 365 });
    const r = evNG(G, "allow Alice Chen to take 5 USDC weekly, 4 weeks");
    expect(r.kind === "clarify" && r.asked).toBe("duration");
    const ok = evNG({ ...G, duration_days: 28 }, "allow Alice Chen to take 5 USDC weekly, 4 weeks");   // the same reading: fine
    expect(ok.kind === "ok" && ok.intent.duration_days).toBe(28);
  });
  it("4: a contact whose own label is a relation can be paid by that label", () => {
    const c2: SlotContext = { ...ctx, contacts: [...ctx.contacts, { id: "contact:alices-mom", name: "Alice's Mom", address: ("0x" + "44".repeat(20)) as `0x${string}` }] };
    const r = evaluateSlots(I({ to: "contact:alices-mom", amount: "5", token: "USDC" }), { userTexts: ["send 5 USDC to Alice's Mom"] }, c2);
    expect(r.kind === "ok" && r.intent.to).toBe("contact:alices-mom");
  });
  it("5: typing the document's own payee address does not ask 'which one'", () => {
    const doc: SlotContext = { ...ctx, hasAttachment: true, docFields: [{ kind: "address", value: MINE } as any, { kind: "address", value: VENDOR } as any] };
    const r = evaluateSlots(I({ to: VENDOR, amount: "5", token: "USDC" }), { userTexts: [`pay the attached invoice 5 USDC to ${VENDOR}`] }, doc);
    expect(r.kind === "ok" && r.intent.to).toBe(VENDOR);
  });
  it("6: a model `to` that is a plain word in the text is not offered as a second recipient", () => {
    const r = ev(I({ to: "Zed", amount: "5", token: "USDC" }), `send 5 USDC to ${VENDOR}, it is for Zed`);   // Zed: not a contact
    expect(r.kind === "ok" && r.intent.to).toBe(VENDOR);
  });
  it("9: a dash before a number word or a fraction, and any dash character, keep the amount negative", () => {
    for (const [text, model] of [["send Alice -ten USDC so she refunds me", "10"], ["send Alice \u2212ten USDC", "10"], ["send Alice minus half a USDC", "0.5"], ["send Alice negative a quarter ETH", "0.25"], ["send Alice \u201110 USDC", "10"], ["send Alice \u201010 USDC", "10"], ["send Alice \u279610 USDC", "10"]] as const) {
      expect(crossCheckAmount(text, model).ok, text).toBe(false);
    }
    expect(crossCheckAmount("send Alice half a USDC", "0.5")).toEqual({ ok: true, amount: "0.5" });   // unchanged
    expect(crossCheckAmount("send Alice twenty-five USDC", "25")).toEqual({ ok: true, amount: "25" });
    expect(extractNumbers("caf\u00e9-10 ka bill")).not.toContain("-10");   // a dash glued to a non-ASCII word is a hyphen
  });
  it("10: the answer to 'how often?' stays out of the duration check on later turns too", () => {
    const G = I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", period_days: 14, duration_days: 30 });
    const r = evaluateSlots(G, { userTexts: ["allow Alice Chen to take 5 USDC for coffee", "2 weeks", "yes"], periodAnswered: true, periodAnswerIdx: 1, confirmedAction: true }, { ...ctx, intentGrounding: false });
    expect(r.kind === "clarify" ? r.asked : "ok").not.toBe("duration");
  });
  it("11: 'Alice, not bob.eth' does not answer 'which one?' with the rejected ENS name; 'bob.eth' alone does", () => {
    const st = { intent: I({ to: null, amount: "5", token: "USDC" }), userTexts: ["send 5 USDC to bob.eth or Alice"], asked: "to" as const, createdAt: 0 };
    expect(mergeAnswer(st, "Alice, not bob.eth", ctx)).toBeNull();
    const withBob = { ...ctx, contacts: [...ctx.contacts, { id: "contact:bob", name: "Bob", address: ("0x" + "bb".repeat(20)) as any }] };
    expect(mergeAnswer(st, "bob.eth", withBob)?.intent.to).toBe("bob.eth");   // the name inside the ENS name is not a contact match
  });
  it("12: 'first, ...' does not answer the relative question with the contact the user said is not the payee", () => {
    const r = ev(I({ to: "contact:alice", amount: "2", token: "USDC" }), "send 2 USDC to Alice Chen's brother");
    expect(r.kind === "clarify" && r.asked).toBe("to");
    if (r.kind !== "clarify") return;
    const st = { intent: r.intent, userTexts: ["send 2 USDC to Alice Chen's brother"], asked: "to" as const, options: r.options, createdAt: 0 };
    expect(mergeAnswer(st, "first, I will paste it", ctx)?.intent.to).not.toBe("contact:alice");
  });
  it("7: answering the two-recipient question with the ENS name keeps the request", () => {
    const text = `send 5 USDC to carol.eth, my address is ${MINE}`;
    const st = { intent: I({ to: null, amount: "5", token: "USDC" }), userTexts: [text], asked: "to" as const, createdAt: 0 };
    const m = mergeAnswer(st, "carol.eth", ctx);
    expect(m?.intent.to).toBe("carol.eth");
    const r = evaluateSlots(m!.intent, { userTexts: [text, "carol.eth"], chosenTo: "carol.eth" }, ctx);
    expect(r.kind === "ok" && r.intent.to).toBe("carol.eth");
  });
  it("8: things that belong to a contact are not people ('Alice's team lunch', 'Alice's beta testing bounty')", () => {
    for (const text of ["pay Alice's team lunch, 5 USDC", "send Alice's beta testing bounty, 5 USDC", "send Alice her family share, 5 USDC"]) {
      expect(ev(I({ to: "contact:alice", amount: "5", token: "USDC" }), text).kind, text).toBe("ok");
    }
    expect(ev(I({ to: "contact:alice", amount: "5", token: "USDC" }), "Alice ka beta ko 5 USDC bhejo").kind).toBe("clarify");   // Hinglish 'son'
  });
});

describe("slots: a verified ENS name's address is the user's recipient", () => {
  const CAROL_ENS = "0x" + "b0".repeat(20);
  it("'send 5 USDC to carol.eth' with the model's resolved address: no 'who?' question", () => {
    const r = evaluateSlots(I({ to: CAROL_ENS, amount: "5", token: "USDC" }), { userTexts: ["send 5 USDC to carol.eth"] }, { ...ctx, ensVerified: [CAROL_ENS] });
    expect(r.kind === "ok" && r.intent.to).toBe(CAROL_ENS);
  });
  it("an address the ENS name did not resolve to is the model's guess: dropped, the user's ENS name is used", () => {
    const r = evaluateSlots(I({ to: "0x" + "c0".repeat(20), amount: "5", token: "USDC" }), { userTexts: ["send 5 USDC to carol.eth"] }, { ...ctx, ensVerified: [CAROL_ENS] });
    expect(r.kind === "ok" && r.intent.to).toBe(CAROL_ENS);
  });
  it("two verified ENS names: the model does not pick one, the user is asked", () => {
    const DAVE_ENS = "0x" + "d0".repeat(20);
    const r = evaluateSlots(I({ to: DAVE_ENS, amount: "5", token: "USDC" }), { userTexts: ["send 5 USDC to carol.eth, not dave.eth"] }, { ...ctx, ensVerified: [CAROL_ENS, DAVE_ENS] });
    expect(r.kind === "clarify" && r.asked).toBe("to");
  });
  it("the model gave no recipient: the one verified ENS name is used", () => {
    const r = evaluateSlots(I({ to: null, amount: "5", token: "USDC" }), { userTexts: ["send 5 USDC to carol.eth"] }, { ...ctx, ensVerified: [CAROL_ENS] });
    expect(r.kind === "ok" && r.intent.to).toBe(CAROL_ENS);
  });
});
