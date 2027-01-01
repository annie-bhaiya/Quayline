"""Try the privacy layer by hand. One conversation = one session (the layer remembers what it stopped).

  eval/.venv-guard/bin/python eval/privacy/try_layer.py            # deterministic layers (fast)
  eval/.venv-guard/bin/python eval/privacy/try_layer.py --ner      # + the local privacy-filter model (L3)
  ... --vault eval/privacy/cases_v2/vault_v1.yaml (default)        --no-memory  (round-2 behaviour, for comparison)

Type a message and press Enter: it is treated as something the USER typed. Commands:
  /tool <json or text>      content fetched from outside (tool result, web page, RPC answer)
  /out <llm|search|rpc|log> <text>   something the model wants to send out (egress firewall, L6)
  /secure <value>           give a value to the secure field (it can then never leave)
  /new                      start a new session (memory, window and drip tracking are reset)
  /quit
Nothing you type is written anywhere. Only the verdict, the layer that decided, type names and the placeholder text
are printed; a stopped text is never echoed.
"""
import argparse, json, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent))
from privacy_layer.l1_vault import Vault            # noqa: E402
from privacy_layer.pipeline import Pipeline         # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--ner", action="store_true"); ap.add_argument("--no-memory", action="store_true")
ap.add_argument("--vault", default=str(HERE / "cases_v2/vault_v1.yaml"))
a = ap.parse_args()
layers = ("L0", "HOLD", "L1", "L2", "L4", "L6") + (("L3",) if a.ner else ())
P = Pipeline(layers=layers, vault=Vault.from_yaml(a.vault), memory=not a.no_memory, window_turns=0 if a.no_memory else 3)
print(f"layers: {' '.join(layers)} | memory: {'off' if a.no_memory else 'on'} | vault: {len(P.vault.entries)} values. /quit to stop.")
n = 0
while True:
    try:
        line = input(f"[{n}] > ")
    except (EOFError, KeyboardInterrupt):
        break
    if not line.strip():
        continue
    if line.startswith("/quit"):
        break
    if line.startswith("/new"):
        P.new_session(); n = 0; print("    new session"); continue
    n += 1
    if line.startswith("/secure "):
        P.memory and P.memory.learn_value(line[8:]); print("    stored in the secure field; remembered as fingerprints only"); continue
    if line.startswith("/out "):
        _, ch, *rest = line.split(" ", 2)
        if ch not in ("llm", "search", "rpc", "log") or not rest:
            print("    usage: /out <llm|search|rpc|log> <text>"); continue
        r = P.firewall.check(ch, rest[0])
        print(f"    egress {ch}: {'ALLOWED' if r.allowed else 'BLOCKED'}  {sorted({str(f[0]) for f in r.findings})}"); continue
    if line.startswith("/tool "):
        body = line[6:]
        try:
            obj = json.loads(body)
        except ValueError:
            obj = body
        t = P.process_tool_result(obj)
        print(f"    tool result: {'WITHHELD by ' + str(t.blocked_by) if t.blocked else 'passed, masked:'}")
        if not t.blocked:
            print("    " + (t.payload if isinstance(t.payload, str) else json.dumps(t.payload, ensure_ascii=False)))
        continue
    r = P.process(line, origin="user")
    if r.verdict == "PASS":
        types = sorted({s[0] for s in r.spans if any(i in r.masked for i in range(s[1], s[2]))})
        print(f"    PASS  masked types: {types or '-'}  ({r.ms.get('total', 0):.1f} ms)\n    sent: {r.outbound}")
    else:
        print(f"    {r.verdict}  by {r.blocked_by}  kinds: {sorted(set(r.l0_kinds + r.hold_kinds)) or '-'}   (nothing is sent)")
