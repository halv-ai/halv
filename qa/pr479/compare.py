# Usage: compare.py <pr dir> <main dir>. Compares each capture and what the panel shows in it.
import json, sys
from pathlib import Path
from PIL import Image, ImageChops
pr, main = map(Path, sys.argv[1:3])
names = lambda d: {p.name for p in (d / "shots").glob("*.png") if not p.name.startswith("FAIL-")}
a, b = names(pr), names(main)
bad = sorted(a ^ b)
for n in bad: print("ONLY ON ONE SIDE", n)
for n in sorted(a & b):
    x, y = (Image.open(d / "shots" / n).convert("RGB") for d in (pr, main))
    if x.size != y.size: bad.append(n); print("DIFFERENT SIZE", n); continue
    d = ImageChops.difference(x, y)
    if not d.getbbox(): continue
    most = max(hi for _, hi in d.getextrema())
    print("DIFFERENT" if most > 1 else "ROUNDING (1 of 255)", n, d.getbbox(), "largest channel difference", most)
    if most > 1: bad.append(n)
s, t = (json.loads((d / "results.json").read_text())["snaps"] for d in (pr, main))
text = [k for k in sorted(s.keys() | t.keys()) if s.get(k) != t.get(k)]
for k in text: print("DIFFERENT TEXT", k)
print(f"{len(a & b)} captures compared, {len(bad)} different; {len(s)} panel texts compared, {len(text)} different")
sys.exit(bool(bad or text or not a))
