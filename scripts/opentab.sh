#!/bin/bash
# opentab.sh <case> <menu label regex> : opens a tab from the strip "+" menu, returns the tab list
CASE=$1 bash "$(dirname "$0")/js.sh" "$(cat "$(dirname "$0")/plusmenu.js" | sed 's/return m ?.*$//')
const it=[...m.querySelectorAll('[role=menuitem]')].find(x=>new RegExp('$2').test(label(x))); if(!it) return 'no item'; it.click(); await Q.sleep(3000);
return [...document.querySelectorAll('[data-workspace-tab-strip] .workspace-tab')].map(t=>({key:t.getAttribute('data-workspace-tab-key'),kind:t.getAttribute('data-tab-kind'),shell:t.hasAttribute('data-shell'),active:t.getAttribute('data-active'),text:t.innerText.replace(/\n/g,' ')}))"
