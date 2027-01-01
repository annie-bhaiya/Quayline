// V-044: the category a payment is saved under (approval window). Pure parts only: what the card shows, and what it sends.
import { describe, expect, it } from "vitest";
import { categoryOf, saveCategory } from "../src/lib/category.ts";

describe("categoryOf", () => {
  it("reads the orchestrator's choice; anything else means this approval has no category field", () => {
    expect(categoryOf({ category: { suggested: "groceries", known: ["groceries", "rent"] } })).toEqual({ suggested: "groceries", known: ["groceries", "rent"] });
    expect(categoryOf({ category: { suggested: null, known: [] } })).toEqual({ suggested: null, known: [] });
    for (const v of [{}, null, undefined, { category: null }, { category: "groceries" }]) expect(categoryOf(v as never), JSON.stringify(v)).toBeNull();
  });
  it("keeps only strings, at most 20", () => {
    const c = categoryOf({ category: { suggested: 5, known: ["a", 1, "b", ...Array.from({ length: 30 }, (_, i) => `c${i}`)] } })!;
    expect(c.suggested).toBeNull(); expect(c.known.length).toBe(20); expect(c.known.slice(0, 2)).toEqual(["a", "b"]);
  });
});

describe("saveCategory", () => {
  const ID = "0x" + "ab".repeat(32);
  const fake = (status: number, body: unknown = {}) => { const calls: { url: string; init: RequestInit }[] = []; const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return { ok: status < 400, status, json: async () => body }; }) as unknown as typeof fetch; return { f, calls }; };
  it("posts the category with the window token to this approval's route", async () => {
    const { f, calls } = fake(200);
    await saveCategory(() => "tok123", ID, "groceries", f);
    expect(calls[0]!.url).toMatch(new RegExp(`/api/approvals/${ID}/category$`));
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ category: "groceries" });
    expect(Object.values(calls[0]!.init.headers as Record<string, string>)).toContain("tok123");
  });
  it("an empty box sends null (save none); a refusal throws with its reason", async () => {
    const a = fake(200); await saveCategory(() => null, ID, "   ", a.f);
    expect(JSON.parse(String(a.calls[0]!.init.body))).toEqual({ category: null });
    await expect(saveCategory(() => null, ID, "x", fake(400, { reason: "this payment is no longer open" }).f)).rejects.toThrow("no longer open");
  });
});
