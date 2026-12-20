#!/bin/bash
# pophold.sh <popover> <key> <inner-button-regex>: focus the popover's trigger, hold the key (1 press + 30 repeats; the first press opens it), ~0.65 s in move focus to an inner button. Uses CASE.
D=$(cd "$(dirname "$0")" && pwd); p=$1; k=$2; inner=$3; kn=$( [ "$k" = Space ] && echo space || echo enter )
. "$D/popsel.sh" "$p"
# OPEN=click: the popover is opened by a click first and the hold starts inside it (Space opens on keyup, so a held Space can't open it).
pre="window.__qaTrig=()=>$trig; window.__qaBox=()=>$box; if (window.__qaBox()) { window.__qaTrig().click(); await Q.sleep(400); } window.__qaTrig().focus()"
[ "${OPEN:-}" = click ] && { pre="$pre; window.__qaTrig().click(); await Q.sleep(700)"; kn="$kn-inside"; }
mid="window.__qaMidFrom=qaFocusInfo(); const b=window.__qaBox(); const t='$inner'!=='-'&&b&&[...b.querySelectorAll('button')].find(x=>new RegExp('$inner').test(label(x))); if(t) t.focus(); window.__qaMid={before: window.__qaMidFrom, now: qaFocusInfo(), dialogs: qaDialogs()}; return window.__qaMid; //"
# inner "-": keep the focus where the key went down (on the trigger) for the whole hold.
[ "$inner" = "-" ] && kn="$kn-ontrigger"
"$D/midhold.sh" "hold-$p-$kn" "$k" 30 "$pre" "$mid"
"$D/js.sh" "$(cat "$D/where.js")" | sed 's/^/after: /'
