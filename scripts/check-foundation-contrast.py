#!/usr/bin/env python3
"""Check the WCAG contrast of Halv's foundation color recipes (stdlib only).

Run: python3 scripts/check-foundation-contrast.py [--verbose]
Use --css PATH (or --css - for stdin) to check another copy of styles.css.

This checks the color contract, not the browser cascade or JSX. Keep the
recipes in sync with the UI. A passing check does not certify that a control
uses the right token or that its focus outline is visible and not clipped.
"""

import argparse
from pathlib import Path
import re
import sys


TEXT = 4.5  # WCAG 2.2, 1.4.3 (normal text)
NON_TEXT = 3.0  # WCAG 2.2, 1.4.11 (meaningful component boundaries/states)
BASES = ("surface-base", "surface-panel", "surface-raised", "surface-sunken")


def declarations(css, selector):
    # Only the standalone theme rules used by styles.css. No component rules.
    blocks = re.findall(rf"(?m)^{re.escape(selector)}\s*\{{([^{{}}]*)\}}", css)
    if not blocks:
        raise ValueError(f"no standalone {selector} token block")
    return {
        name: value.strip()
        for block in blocks
        for name, value in re.findall(r"(?:^|;)\s*--([\w-]+)\s*:\s*([^;]+)(?=;|$)", block)
    }


def resolve(spec, tokens, visited=()):
    if isinstance(spec, tuple):
        # Source-over on an opaque backdrop in sRGB. Keep channel precision
        # through all layers and compare unrounded WCAG ratios.
        foreground, alpha, background = spec
        return tuple(
            alpha * f + (1 - alpha) * b
            for f, b in zip(resolve(foreground, tokens), resolve(background, tokens))
        )
    if re.fullmatch(r"#[\da-fA-F]{6}", spec):
        return tuple(bytes.fromhex(spec[1:]))
    if spec in visited:
        raise ValueError(f"cyclic CSS color alias: {' -> '.join((*visited, spec))}")
    if spec not in tokens:
        raise ValueError(f"missing --{spec}")
    value = tokens[spec]
    alias = re.fullmatch(r"var\(\s*--([\w-]+)\s*\)", value)
    if alias:
        return resolve(alias[1], tokens, (*visited, spec))
    if re.fullmatch(r"[0-9]{1,3}(?:\s+[0-9]{1,3}){2}", value):
        rgb = tuple(map(int, value.split()))
        if max(rgb) <= 255:
            return rgb
    raise ValueError(f"expected an sRGB triplet or var() alias for --{spec}, got {value!r}")


def luminance(rgb):
    channels = [c / 255 for c in rgb]
    linear = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return sum(w * c for w, c in zip((0.2126, 0.7152, 0.0722), linear))


def contrast(foreground, background):
    lo, hi = sorted((luminance(foreground), luminance(background)))
    return (hi + 0.05) / (lo + 0.05)


def palette_pairs():
    # Tuple recipe: (front color, opacity, backdrop). For a solid color use
    # the CSS token name (without --). The backdrop may itself be a recipe.
    composer = ("surface-raised", .75, "surface-base")  # ChatComposer
    glass = ("surface-glass", .95, ("#000000", .35, "surface-base"))  # CommandPaletteDialog
    selected_tree = ("accent", .10, "surface-panel")  # ThreadSidebar / project tree
    selected_settings = ("accent", .10, ("surface-base", .55, "surface-panel"))
    selected_palette = ("accent", .10, glass)
    selected_composer = ("accent", .10, composer)
    selected_raised = ("accent", .10, "surface-raised")
    text_surfaces = {
        **{name: name for name in BASES},
        "code header": "code-header",
        "composer": composer,
        "command palette": glass,
        "selected tree / sidebar": selected_tree,
        "selected settings": selected_settings,
        "selected command": selected_palette,
        "selected composer control": selected_composer,
        "selected raised control": selected_raised,
        "solid selection tint": "accent-muted",
    }
    # Rows tinted with bg-accent/10 or bg-accent-muted show muted text in
    # content-secondary (styles.css). Check the color that is painted.
    promoted = {"selected command", "selected composer control", "selected raised control",
                "solid selection tint"}
    for label, bg in text_surfaces.items():
        for fg in ("content-primary", "content-secondary"):
            yield f"{fg} on {label}", fg, bg, TEXT
        if label in promoted:
            yield f"muted text (shown as content-secondary) on {label}", "content-secondary", bg, TEXT
        else:
            yield f"content-muted on {label}", "content-muted", bg, TEXT
        yield f"solid accent focus on {label}", "accent", bg, NON_TEXT
        yield f"solid control border on {label}", "line-strong", bg, NON_TEXT

    # The two consent choices share the same border for both button fills.
    yield "control border on hovered consent choice", "line-strong", ("accent", .08, "surface-panel"), NON_TEXT

    # Selected tints are not required to contrast 3:1 with their parent if
    # there is a distinct indicator. Check the solid accent indicator instead.
    for label, bg in (("tree / mobile settings", selected_tree), ("settings", selected_settings),
                      ("raised", selected_raised)):
        yield f"accent label on selected {label}", "accent", bg, TEXT
    yield "accent-strong label on selected command", "accent-strong", selected_palette, TEXT
    yield "accent-strong label on solid selection tint", "accent-strong", "accent-muted", TEXT
    # The sidebar terminal shortcut can paint over an already selected row.
    for alpha in (.10, .20):
        yield f"accent-strong terminal shortcut (alpha {alpha:g})", "accent-strong", ("accent", alpha, selected_tree), TEXT
    for bg in ("surface-panel", "surface-raised"):
        yield f"accent-strong diff file badge over {bg}", "accent-strong", ("accent", .12, bg), TEXT
    yield "accent label on diff hunk header", "accent", ("accent", .05, "surface-panel"), TEXT
    for bg in ("accent", "accent-strong"):
        yield f"primary action label on {bg}", "accent-contrast", bg, TEXT

    for token in ("fg", "comment", "keyword", "string", "number", "title", "params", "meta"):
        fg = f"syntax-{token}"
        yield f"{fg} on code block", fg, "code-bg", TEXT

    # DiffRail unified and split rows and highlight.js share the opaque diff
    # palette. Unified rows paint a translucent raised layer on hover. The
    # changed-word mark has the warning tint but needs its own readable text.
    for fg in ("add", "del"):
        bg = f"{fg}-bg"
        yield f"{fg} diff summary on panel", fg, "surface-panel", TEXT
        yield f"{fg} diff summary on code block", fg, "code-bg", TEXT
        for label, row in ((bg, bg), (f"hovered {bg}", ("surface-raised", .35, bg))):
            yield f"{fg} code / sign on {label}", fg, row, TEXT
            yield f"diff line numbers on {label}", "content-secondary", row, TEXT
            yield f"changed-word text on {label}", "content-primary", ("warning", .24, row), TEXT
            yield f"solid focus on {label}", "accent", row, NON_TEXT
            yield f"comment control border against {label}", "line-strong", row, NON_TEXT
    yield "context line numbers on panel", "content-secondary", "surface-panel", TEXT
    yield "context line numbers on hovered panel", "content-secondary", ("surface-raised", .35, "surface-panel"), TEXT


def hex_rgb(rgb):
    # Approximate display hex only. Do not round for the WCAG comparison.
    return "#" + "".join(f"{round(c):02X}" for c in rgb)


def main():
    parser = argparse.ArgumentParser(description="Check the WCAG contrast of Halv's foundation color recipes.")
    source = Path(__file__).resolve().parents[1] / "src" / "styles.css"
    parser.add_argument("--css", default=str(source), help="path to styles.css, or - for stdin")
    parser.add_argument("--verbose", action="store_true", help="show passing pairs too")
    args = parser.parse_args()
    try:
        css = sys.stdin.read() if args.css == "-" else Path(args.css).read_text(encoding="utf-8")
        css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
        light = declarations(css, ":root")
        dark = {**light, **declarations(css, ".dark")}
    except (OSError, ValueError) as error:
        parser.exit(2, f"{args.css}: {error}\n")

    total = failed = 0
    for theme, tokens in (("light", light), ("dark", dark)):
        for label, foreground, background, minimum in palette_pairs():
            total += 1
            try:
                fg = resolve(foreground, tokens)
                bg = resolve(background, tokens)
            except ValueError as error:
                failed += 1
                print(f"FAIL {theme}: {label}: {error}")
                continue
            ratio = contrast(fg, bg)
            passed = ratio >= minimum
            if not passed:
                failed += 1
            if args.verbose or not passed:
                status = "PASS" if passed else "FAIL"
                print(f"{status} {theme}: {label}: {ratio:.4f}:1 (min {minimum:g}:1; "
                      f"{hex_rgb(fg)} on {hex_rgb(bg)})")
    print(f"Foundation contrast: {total - failed}/{total} passed ({failed} failed).")
    return int(failed > 0)


if __name__ == "__main__":
    sys.exit(main())
