"""The parity fixture for packages/orchestrator/test/seedModel.test.ts and privacy_layer/tests/test_seed_model.py: varied texts,
the HF tokenizer's ids for them, and the reference score from the numpy forward pass on the exported file.

  QUAYLINE_SEED_MODEL=seed-model.bin PYTHONPATH=./pylib python3 fixture.py --run runs/X --data data_v4 --out seed-model-parity.json
"""
import argparse, json, random
import seed_model as sm
from transformers import AutoTokenizer

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--run", required=True); ap.add_argument("--data", required=True); ap.add_argument("--out", required=True)
    a = ap.parse_args(); tok = AutoTokenizer.from_pretrained(a.run); rng = random.Random(5)
    rows = [json.loads(l) for l in open(f"{a.data}/test.jsonl")]
    texts = [r["text"] for r in rng.sample(rows, 40)] + [
        "Ünïcödé café naïve — “quotes” 🙂 中文字符 देवनागरी", "tab\there\r\nnew​zero-width", "c0nc3r7 unu5u4l 4nkl3", "x" * 130, "",
        "a " * 300,   # longer than one window
        "AnimalAdviceBriskDegreeMiseryKitCasinoOffer", "doc:heaijnncewkkso3cverpuh264x opened", "x" * 140, "supercalifragilisticexpialidocious"]
    out = [{"text": t, "ids": tok(sm.prep(t), add_special_tokens=False)["input_ids"], "p": sm.score(t)} for t in texts]
    m = sm._model()
    for r in out: assert sm.wordpiece(sm.prep(r["text"]), m) == r["ids"], r["text"][:60]
    json.dump(out, open(a.out, "w"), ensure_ascii=False); print("wrote", len(out), "fixture rows")

if __name__ == "__main__":
    main()
