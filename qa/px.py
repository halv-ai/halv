"""Counts the pixels that have the ring color around a box. Computed style is not proof: a child can cover an inset outline."""
from PIL import Image


def frac(img, box, color, tol, before=None, k=1.0, trim=10):
    """For each side, the best line in a band of 4 px on both sides of the edge: the part of the line with the ring color."""
    im = Image.open(img).convert("RGB"); p = im.load(); W, H = im.size
    q = Image.open(before).convert("RGB").load() if before else None
    x, y, w, h = (v * k for v in box); trim = min(trim * k, w / 4, h / 4); out = {}
    def hit(i, j):
        if not (0 <= i < W and 0 <= j < H): return 0
        c = p[i, j]
        if max(abs(c[n] - color[n]) for n in range(3)) > tol: return 0
        return 1 if q is None or max(abs(c[n] - q[i, j][n]) for n in range(3)) > 25 else 0
    xs, ys = range(round(x + trim), round(x + w - trim)), range(round(y + trim), round(y + h - trim))
    d = range(round(-4 * k), round(4 * k) + 1)
    out["top"] = max(sum(hit(i, round(y) + n) for i in xs) / max(1, len(xs)) for n in d)
    out["bottom"] = max(sum(hit(i, round(y + h) - 1 + n) for i in xs) / max(1, len(xs)) for n in d)
    out["left"] = max(sum(hit(round(x) + n, j) for j in ys) / max(1, len(ys)) for n in d)
    out["right"] = max(sum(hit(round(x + w) - 1 + n, j) for j in ys) / max(1, len(ys)) for n in d)
    return {s: round(100 * v) for s, v in out.items()}


def whole(f): return min(f.values()) >= 90
def none(f): return max(f.values()) <= 10
