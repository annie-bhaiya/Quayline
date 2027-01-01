#!/usr/bin/env bash
# Set up the Python privacy layer (privacy_layer/), the extended privacy filter in front of the Cloud model (docs/PRIVACY_LAYER_INTEGRATION.md).
#
#   scripts/privacy-setup.sh                      create <repo>/.venv (Python 3.12) and install privacy_layer/requirements.txt
#   scripts/privacy-setup.sh --model              ... and download openai/privacy-filter (config, tokenizer, onnx/model_q4.onnx*, ~0.9 GB)
#                                                 into <repo>/models/openai-privacy-filter/ (git-ignored), recording the revision
#   scripts/privacy-setup.sh --model --revision <commit sha>   download exactly that revision
#   scripts/privacy-setup.sh --test               run the layer + sidecar tests afterwards
#
# PYTHON=/path/to/python3.12 selects the interpreter (default: python3.12, then python3 if it is 3.12).
# The download is the ONLY network access in this setup; the sidecar itself runs offline (HF_HUB_OFFLINE=1) and never downloads.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV="$ROOT/.venv"
MODEL_DIR="$ROOT/models/openai-privacy-filter"
REPO_ID="openai/privacy-filter"
want_model=0; want_test=0; revision=""

while [ $# -gt 0 ]; do
  case "$1" in
    --model) want_model=1 ;;
    --test) want_test=1 ;;
    --revision) shift; revision="${1:-}"; [ -n "$revision" ] || { echo "--revision needs a commit sha" >&2; exit 2; } ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

pick_python() {
  if [ -n "${PYTHON:-}" ]; then echo "$PYTHON"; return; fi
  for c in python3.12 python3; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)' 2>/dev/null; then command -v "$c"; return; fi
  done
  echo ""
}

if [ ! -x "$VENV/bin/python" ]; then
  PY="$(pick_python)"
  [ -n "$PY" ] || { echo "Python 3.12 not found: install it or set PYTHON=/path/to/python3.12" >&2; exit 1; }
  "$PY" -c 'import sys; assert sys.version_info[:2] == (3, 12), sys.version' || { echo "$PY is not Python 3.12" >&2; exit 1; }
  echo "creating $VENV with $PY"
  "$PY" -m venv "$VENV"
fi
"$VENV/bin/python" -c 'import sys; assert sys.version_info[:2] == (3, 12), "the existing .venv is not Python 3.12: remove it and run again"'

echo "installing privacy_layer/requirements.txt"
"$VENV/bin/python" -m pip install --disable-pip-version-check --retries 10 --timeout 60 -q -r "$ROOT/privacy_layer/requirements.txt"

if [ "$want_model" = 1 ]; then
  echo "downloading $REPO_ID${revision:+ at $revision} into $MODEL_DIR"
  mkdir -p "$MODEL_DIR"
  # -I: isolated (no cwd / user site on sys.path). Writes REVISION.json with the commit, file sizes and sha256 of the ONNX files.
  "$VENV/bin/python" -I - "$REPO_ID" "$MODEL_DIR" "$revision" <<'PY'
import hashlib, json, sys, time
from pathlib import Path
from huggingface_hub import HfApi, snapshot_download

repo, out, rev = sys.argv[1], Path(sys.argv[2]), sys.argv[3] or None
api = HfApi()
info = api.model_info(repo, revision=rev)
sha = info.sha
files = [s.rfilename for s in (info.siblings or [])]
WEIGHTS = (".safetensors", ".bin", ".pt", ".pth", ".h5", ".msgpack", ".gguf", ".ckpt")
# everything small (config, tokenizer, calibration, docs) + only the q4 ONNX graph and its external data; no other weights
want = [f for f in files if (f.startswith("onnx/model_q4.onnx")) or (not f.startswith("onnx/") and not f.endswith(WEIGHTS))]
if not any(f == "onnx/model_q4.onnx" for f in want):
    sys.exit(f"{repo}@{sha} has no onnx/model_q4.onnx; files: {files}")
snapshot_download(repo_id=repo, revision=sha, local_dir=str(out), allow_patterns=want)
def digest(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()
rec = {"repo": repo, "revision": sha, "requested": rev or "main", "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
       "files": {f: {"bytes": (out / f).stat().st_size, **({"sha256": digest(out / f)} if f.startswith("onnx/") else {})} for f in sorted(want) if (out / f).exists()}}
(out / "REVISION.json").write_text(json.dumps(rec, indent=2) + "\n")
print(f"fetched {repo} revision {sha} ({len(rec['files'])} files)")
PY
fi

if [ "$want_test" = 1 ]; then
  (cd "$ROOT" && "$VENV/bin/python" -m pytest privacy_layer/tests -q -p no:cacheprovider)
fi

if [ -f "$MODEL_DIR/onnx/model_q4.onnx" ]; then m="present ($(cd "$MODEL_DIR" && python3 -c 'import json;print(json.load(open("REVISION.json"))["revision"])' 2>/dev/null || echo "revision unknown"))"; else m="not downloaded (the sidecar runs without L3; add --model to fetch it)"; fi
echo "done: $VENV ready; model $m"
