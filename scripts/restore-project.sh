#!/bin/bash
# restore-project.sh: close leftovers, reselect QA-A in the switcher, close it. Uses CASE.
D=$(cd "$(dirname "$0")" && pwd)
"$D/js.sh" 'const t=document.querySelector("button[aria-controls=halv-project-switcher]"); const box=()=>[...document.querySelectorAll("[role=dialog]")].find(d=>d.getAttribute("aria-label")==="Project switcher"); if(!box()){ t.click(); await Q.sleep(600); } const pa=[...box().querySelectorAll("button")].find(x=>/^QA-A/.test(label(x))); pa.click(); await Q.sleep(800); if(box()){ t.click(); await Q.sleep(400); } return {project: label(document.querySelector("button[aria-controls=halv-project-switcher]")).slice(0,40), dialogs: qaDialogs()}' | sed 's/^/restore: /'
