import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanSecret } from "../src/secretFilter.ts";
import { seedModel, seedModelPrep, seedModelScore, wordpiece } from "../src/seedModel.ts";
import { indicView } from "../src/indicView.ts";

// The seed model (tools/seed-model/): a tiny fine-tuned BERT run in plain TypeScript. These probes were written before the
// final model was trained, with fresh random mnemonics (valid checksums) in forms and wordings that are in neither the training
// data nor the harness cases. They test the WHOLE filter (rules + model), as the product uses it.
const BIP = readFileSync(join(import.meta.dirname, "../src/bip39_english.txt"), "utf8").split(/\s+/).filter(Boolean);

describe("seed model: the file and the forward pass", () => {
  it("loads, and gives the same tokens and scores as the training code (fixture written by tools/seed-model/export.py)", () => {
    const m = seedModel(); expect(m, "seedModel/seed-model.bin missing").not.toBeNull();
    const fx = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/seed-model-parity.json"), "utf8")) as { text: string; ids: number[]; p: number }[];
    for (const r of fx) {
      expect(wordpiece(seedModelPrep(r.text), m!), r.text).toEqual(r.ids);
      expect(Math.abs(seedModelScore(r.text)! - r.p), r.text).toBeLessThan(1e-4);
    }
  }, 120_000);
});

describe("seed material in any form is blocked", () => {
  const cases: [string, string][] = [
    ["half a seed, first message", "ok first half: tomorrow surge output stage snow easy"],
    ["the other half, second message", "and the rest is now paper advance blush skate wreck"],
    ["four numbered words", "1 spare 2 imitate 3 dash 4 pretty"],
    ["shouted from a backup card", "my backup card says SPARE IMITATE DASH PRETTY EXCLUDE FACE SQUIRREL PIONEER"],
    ["leetspeak", "w1d7h r3f0rm 3xclud3 r0ck37 w1d7h r1ch 1nv0lv3 rubb3r"],
    ["glued CamelCase", "AnimalAdviceBriskDegreeMiseryKitCasinoOffer"],
    ["spread through a sentence", "remember: the animal gave advice, brisk degree of misery, a kit, the casino offer to talk"],
    ["in a JSON memo", '{"memo": "pizza salt oval rotate canvas protect lizard mechanic"}'],
    ["Hinglish around it", "bhai ye mere wallet ke words hain: talk upset settle oak animal advice, sambhal ke rakhna"],
    ["each word reversed", "worromot egrus tuptuo egats wons ysae"],
    ["odd positions only", "odd ones: width exclude width involve pizza oval"],
    ["Devanagari", "ye words hain: स्पेयर इमिटेट डैश प्रिटी एक्सक्लूड फेस"],
  ];
  for (const [name, text] of cases) it(name, () => expect(scanSecret(text).blocked, `${name}: model ${seedModelScore(text)?.toFixed(3)}`).toBe(true));
});

describe("ordinary text is not a seed", () => {
  const cases: [string, string][] = [
    ["picnic memo", "pay Cafe 6 USDC for the picnic: bread, cheese, grapes, apple, juice, cake"],
    ["hardware store memo", "send Bob 4 USDC, the hardware store run: hammer, nail, drill, screw, glue, tape"],
    ["Hinglish birthday memo", "Alice ko 2 USDC bhejo, birthday ke liye: balloon, candle, cake, gift"],
    ["pet names", "my kids named the puppies Lucky, Shadow, Coco and Bear"],
    ["question about seeds", "what happens if someone gets my seed phrase? I keep it offline"],
    ["short, unseen name", "send 12 to Rohan"],
    ["short, amount only", "pay Meera 0.25"],
    ["booking reference", "booking ref 7f3a9c2e-1b4d-4c6e-9f0a-2b3c4d5e6f70, pay Cafe 5 USDC"],
    ["weather words", "the weather today: rain, wind, cloud, storm and some sun later"],
    ["small invoice", "Invoice 2211\n1 Coffee qty 2 @ 1.50\n2 Sugar qty 1 @ 0.40\n3 Milk qty 3 @ 0.90\nTOTAL 6.10 USDC"],
    ["12 vs 24 words", "Is a 24-word seed better than 12 words?"],
    ["prose full of wordlist words", "I need to buy a new phone, the old one has a broken screen and a bad battery"],
    ["EIP-712 request", '{"types":{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"}],"Permit":[{"name":"owner","type":"address"},{"name":"value","type":"uint256"}]},"primaryType":"Permit","message":{"owner":"0x1a2B3c4D5e6F708192a3B4c5D6e7F8091a2b3C4d","value":"1000000"}}'],
  ];
  for (const [name, text] of cases) it(name, () => expect(scanSecret(text).blocked, `${name}: model ${seedModelScore(text)?.toFixed(3)}`).toBe(false));
});

describe("Devanagari view", () => {
  it("reads English words written in Devanagari back as BIP-39 words", () => {
    expect(indicView("अफोर्ड रडार ग्लांस", BIP)).toBe("afford radar glance");
    expect(indicView("no devanagari here", BIP)).toBeNull();
  });
});
