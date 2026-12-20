#!/bin/bash
# refill.sh: top the attention queue up to 5 unviewed replies (dock shows 3 + "+2 more"). Uses CASE.
D=$(cd "$(dirname "$0")" && pwd)
"$D/js.sh" "$(cat "$D/mkqueue.js"); const n=()=>{const d=document.querySelector('[data-attention-queue=dock]'); const m=d&&norm(d.innerText).match(/Needs you · (\d+)/); return m?+m[1]:0}; let k=n(); window.__qaRefill=(window.__qaRefill||10); for(let i=k;i<5;i++){ Q.click(/^New (chat|task)/); await Q.sleep(1200); await window.__qaSend('quick reply '+(window.__qaRefill++)); } Q.click(/^New (chat|task)/); await Q.sleep(k<5?9000:1000); return {queue:n()}"
