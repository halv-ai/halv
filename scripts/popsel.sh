# popsel.sh <popover>: sets trig/box JS expressions for the trigger and the popover.
case $1 in
 queue) trig='document.querySelector("[data-attention-more]")'; box='document.querySelector("[data-attention-queue-popover]")';;
 usage) trig='document.querySelector("[data-status-provider=claude]")'; box='[...document.querySelectorAll("[role=dialog]")].find(d=>/usage and accounts/.test(d.getAttribute("aria-label")||""))';;
 switcher) trig='document.querySelector("button[aria-controls=halv-project-switcher]")'; box='[...document.querySelectorAll("[role=dialog]")].find(d=>d.getAttribute("aria-label")==="Project switcher")';;
esac
