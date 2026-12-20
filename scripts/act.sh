#!/bin/bash
# act.sh <case> <tab text> <shot name>: activates the strip tab whose text contains <tab text>, reports it, screenshots
CASE=$1 bash "$(dirname "$0")/js.sh" "const ts=[...document.querySelectorAll('[data-workspace-tab-strip] .workspace-tab')]; const t=ts.find(t=>t.textContent.includes('$2')); if(!t) return 'no tab'; t.click(); await Q.sleep(1500); const b=document.body.innerText; return {tab:t.textContent, kind:t.getAttribute('data-tab-kind'), shell:t.hasAttribute('data-shell'), active:t.getAttribute('data-active'), savedTerminal:/Saved terminal/.test(b), newConversation:/New conversation/.test(b)}"
bash "$(dirname "$0")/repaint.sh" $1 "$3"
