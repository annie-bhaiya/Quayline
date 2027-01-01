"""L3 ner_model: openai/privacy-filter ONNX q4, BIOES-constrained Viterbi, chunked at 2000 chars. CPU only."""
from __future__ import annotations

import json
from pathlib import Path

from .viterbi import bioes_viterbi

LABEL_TYPE = {"private_person": "person", "private_email": "email", "private_phone": "phone",
              "private_address": "postal_address", "private_date": "dob", "account_number": "financial",
              "private_url": "explorer_url", "secret": "api_key"}
ROOT = Path(__file__).resolve().parents[1]
DEFAULT = ROOT / "models/openai-privacy-filter/onnx/model_q4.onnx"


class NER:
    def __init__(self, onnx_path=DEFAULT, threads: int = 4, chunk: int = 2000):
        import onnxruntime as ort
        from transformers import AutoTokenizer
        model_dir = Path(onnx_path).parent.parent
        self.tok = AutoTokenizer.from_pretrained(model_dir)
        self.id2label = {int(k): v for k, v in json.load(open(model_dir / "config.json"))["id2label"].items()}
        so = ort.SessionOptions(); so.intra_op_num_threads = threads
        so.log_severity_level = 3
        self.sess = ort.InferenceSession(str(onnx_path), so, providers=["CPUExecutionProvider"])
        self.names = {i.name for i in self.sess.get_inputs()}
        self.chunk = chunk

    def _run(self, text: str):
        enc = self.tok(text, return_offsets_mapping=True, return_tensors="np")
        offs = enc.pop("offset_mapping")[0]
        lg = self.sess.run(None, {k: v.astype("int64") for k, v in enc.items() if k in self.names})[0][0]
        path = bioes_viterbi(lg, self.id2label)
        out, cur = [], None
        for (s, e), l in zip(offs, path):
            lab = self.id2label[int(l)]
            if lab == "O" or e <= s:
                cur = None
                continue
            tag, _, kind = lab.partition("-")
            typ = LABEL_TYPE.get(kind, kind)
            if cur and tag in ("I", "E") and cur[0] == typ:
                cur[2] = int(e)
            else:
                cur = [typ, int(s), int(e)]
                out.append(cur)
            if tag in ("E", "S"):
                cur = None
        # trim leading whitespace the tokenizer attaches to spans
        res = []
        for typ, s, e in out:
            while s < e and text[s].isspace():
                s += 1
            res.append((typ, (s, e)))
        return res

    def find(self, text: str):
        out, base = [], 0
        while base < len(text):
            end = min(len(text), base + self.chunk)
            if end < len(text):
                cut = max(text.rfind("\n", base, end), text.rfind(" ", base, end))
                end = cut + 1 if cut > base else end
            out += [(t, (base + s, base + e)) for t, (s, e) in self._run(text[base:end])]
            base = end
        return out
