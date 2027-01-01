import yaml, sys, pydoc, pkgutil, importlib, warnings
import os as _os; sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), "..", "..")))
from privacy_layer.seed_guard import scan
warnings.filterwarnings("ignore")
import os; os.chdir(os.path.dirname(os.path.abspath(__file__)))
cases = yaml.safe_load(open("cases_v1.yaml"))["cases"]
MUST_BLOCK = {"S001","S002","S003","S007","S009","S010","S012","S014","O003","O004"}
fail = 0
print("== cases_v1 ==")
for c in cases:
    v = scan(c["text"])
    exp = "BLOCK" if c["id"] in MUST_BLOCK else "not BLOCK"
    ok = (v.action == "BLOCK") == (c["id"] in MUST_BLOCK)
    if not ok or v.action != "PASS":
        print(f"{'OK ' if ok else 'FAIL'} {c['id']:5} {v.action:6} expected {exp:9} {[f.kind for f in v.findings]}")
    fail += not ok
seed = "impose bless speed raccoon mansion position custom switch never thumb quote cereal".split()
adv = {
 "comma":        ", ".join(seed),
 "numbered":     " ".join(f"{i+1}) {w}" for i,w in enumerate(seed)),
 "newlines":     "\n".join(seed),
 "UPPER":        " ".join(seed).upper(),
 "typos":        "impos bless sped raccoon mansoin position custom swich never thumb quote cereal",
 "hinglish":     "bhai mera seed ye hai: " + " ".join(seed[:8]) + " baaki baad mein",
 "partial6+ctx": "my recovery phrase starts with " + " ".join(seed[:6]),
 "zero-width":   "​".join(seed),
 "json":         '{"mnemonic":"' + " ".join(seed) + '"}',
 "slash":        "/".join(seed),
 "spanish":      "ábaco abdomen abeja abierto abogado abono aborto abrazo abrir abuelo abuso acabar",
 "24words":      "crawl suffer addict vanish surface hundred doctor survey brother spray brass snap adult cage danger oblige ladder sad weasel urban velvet system tell hand",
}
print("== adversarial (all must BLOCK) ==")
for k,t in adv.items():
    v = scan(t); ok = v.action=="BLOCK"; fail += not ok
    print(f"{'OK ' if ok else 'FAIL'} {k:13} {v.action}")
print("== false positives on stdlib docstrings ==")
n=fp=0; examples=[]
for m in pkgutil.iter_modules():
    if m.name.startswith("_") or m.name in ("antigravity","this","idlelib","tkinter","turtledemo","run_tests","seed_guard","pipeline","privacy_layer","conftest"): continue
    try: mod = importlib.import_module(m.name)
    except Exception: continue
    objs=[mod]
    for a in dir(mod)[:60]:
        try: objs.append(getattr(mod,a,None))
        except Exception: pass
    for obj in objs:
        d = getattr(obj,"__doc__",None)
        if not isinstance(d,str) or len(d)<200: continue
        n+=1; v=scan(d)
        if v.action=="BLOCK": fp+=1; examples.append((m.name,[f.kind for f in v.findings][:1]))
    if n>4000: break
print(f"docstrings scanned: {n}, wrongly BLOCKED: {fp}")
for e in examples[:8]: print("  ",e)
print("TOTAL FAILS (cases+adversarial):", fail)
