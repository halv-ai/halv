#!/bin/bash
# repaint.sh <case> <name>: the hidden QA window does not tick CSS transitions, so a
# rig-only style turns them off (colors land on their end value), then screenshots it
CASE=$1 bash "$(dirname "$0")/js.sh" 'if(!document.getElementById("qa-no-transitions")){const s=document.createElement("style"); s.id="qa-no-transitions"; s.textContent="*,*::before,*::after{transition:none!important}"; document.head.appendChild(s);} await Q.sleep(400); return 1' >/dev/null
sleep 5; CASE=$1 bash "$(dirname "$0")/shot.sh" "$2"
