#!/bin/bash
# fit.sh <scenario> <w> <h> [lang]: savings receipt fit in the native window. Uses CASE.
#  out      : signed out, open receipt, measure, shot
#  publish  : signed in, slow publish (30 s, fails); Enter on Copy link; measure focused Close; Tab x8 + Shift+Tab x8
#  copied   : signed in, slow ok publish, clipboard stubbed; shot with "Link copied"
#  save     : signed in, save dialog stubbed to $HOME/receipt-<w>.png; real receipt write; report PNG size
D=$(cd "$(dirname "$0")" && pwd); S=/Volumes/SSD/qa-halv-2090/session$CASE; OUT=$D/../shots; sc=$1; W=$2; H=$3; L=${4:-en}
js(){ "$D/js.sh" "$1" | python3 -c 'import json,sys; j=json.load(sys.stdin); print(j["result"] if not j.get("error") else "ERR "+str(j["error"]))'; }
key(){ python3 "$D/native.py" "$CASE" key "$1" "${2:-0}" >/dev/null; }
shot(){ python3 "$D/native.py" "$CASE" shot "f-$1" >/dev/null && cp "$S/f-$1.png" "$OUT/$CASE-$1.png" && sips -g pixelWidth -g pixelHeight "$OUT/$CASE-$1.png" | tail -2 | awk '{printf "%s ",$2} END{print ""}'; }
M='const r=[...document.querySelectorAll("[role=dialog]")].find(d=>d.getAttribute("aria-labelledby")==="receipt-share-title"); if(!r) return "receiptOpen=false"; const vw=innerWidth, vh=innerHeight; const box=(e)=>{const b=e.getBoundingClientRect(); return {x:Math.round(b.x*10)/10,y:Math.round(b.y*10)/10,w:Math.round(b.width*10)/10,h:Math.round(b.height*10)/10,in:b.x>=0&&b.y>=0&&b.right<=vw+0.5&&b.bottom<=vh+0.5}}; const sec=r.querySelector("section")||r; const hb=sec.querySelector("header"); const fb=sec.querySelector("footer"); const body=hb.nextElementSibling; const c=sec.querySelector("canvas"); const o={vw,vh,lang:document.documentElement.lang, section:box(sec), title:box(sec.querySelector("#receipt-share-title")), x:box(hb.querySelector("button")), canvas:{...box(c),px:c.width+"x"+c.height,square:Math.abs(c.getBoundingClientRect().width-c.getBoundingClientRect().height)<=1}, body:{client:body.clientHeight,scroll:body.scrollHeight,scrolls:body.scrollHeight>body.clientHeight+1}, footer:box(fb), buttons:[...fb.querySelectorAll("button,span")].map(b=>[norm(b.innerText),box(b).in,b.disabled?"disabled":""].join(":")), active:qaLabel(document.activeElement), activeIn:r.contains(document.activeElement), activeBox:box(document.activeElement)}; const all=[o.section,o.title,o.x,o.canvas,o.footer].every(b=>b.in)&&[...fb.querySelectorAll("button")].every(b=>box(b).in); o.ALL_IN=all; return JSON.stringify(o)'
signin(){ js "window.__qaPatch=window.__qaPatch||{}; const p=(j)=>({...j, signedIn:true, email:'qa@halv-smoke.invalid', plan:'beta_free', entitlements:null}); window.__qaPatch['auth_status']=p; window.__qaPatch['auth_refresh_entitlements']=p; window.__qaSlow=window.__qaSlow||{}; window.__qaFake=window.__qaFake||{}; $1; return 1" >/dev/null; }
open(){ js 'if(document.querySelector("[aria-labelledby=receipt-share-title]")) return "already"; if(!document.querySelector("#savings-drawer")){Q.click(/7d|7 T|7 d/); await Q.sleep(800);} const s=[...document.querySelectorAll("#savings-drawer button")].find(b=>/^(Share|Teilen|Partager)/.test(label(b))); s.focus(); window.__qaMark=window.__qaIpc.length; return label(s)' >/dev/null; key Enter; sleep 0.8; }
close(){ key Escape; sleep 0.5; }
waitSigned(){ for i in $(seq 1 15); do r=$(js 'const r=document.querySelector("[aria-labelledby=receipt-share-title]"); return r?[...r.querySelectorAll("footer button")].map(b=>label(b)).join(","):"none"'); case "$r" in *"Copy link"*|*"Link kopieren"*|*"Copier le lien"*) return 0;; esac; close; sleep 6; open; done; echo "never signed in: $r"; return 1; }
"$D/size.sh" $W $H | tr -d '\n'; echo
echo "== $CASE fit $sc ${W}x$H $L"
case $sc in
 out) open; js "$M"; shot "out-${W}x$H-$L"; js 'const r=document.querySelector("[aria-labelledby=receipt-share-title] footer"); return r?"":""' >/dev/null; close;;
 publish)
  signin 'window.__qaSlow["account_publish_receipt"]={ms:30000,ok:false,error:"QA fixture: publish failed"}'
  open; waitSigned || exit 1
  js 'const r=document.querySelector("[aria-labelledby=receipt-share-title]"); const b=[...r.querySelectorAll("footer button")].find(b=>/^(Copy link|Link kopieren)/.test(label(b))); b.focus(); return label(b)' >/dev/null
  key Enter; sleep 0.5; echo "during Publishing:"; js "$M"; shot "publishing-${W}x$H-$L"
  for i in 1 2 3 4 5 6 7 8; do key Tab; sleep 0.25; echo "Tab $i: $(js 'return qaLabel(document.activeElement)+" in="+!!document.activeElement.closest("[aria-labelledby=receipt-share-title]")')"; done
  for i in 1 2 3 4 5 6 7 8; do key Shift+Tab; sleep 0.25; echo "Shift+Tab $i: $(js 'return qaLabel(document.activeElement)+" in="+!!document.activeElement.closest("[aria-labelledby=receipt-share-title]")')"; done
  js 'const r=document.querySelector("[aria-labelledby=receipt-share-title]"); return "still publishing="+/Publishing|veröffentlicht/.test(r.innerText)'
  js 'delete window.__qaSlow["account_publish_receipt"]; return 1' >/dev/null; close; sleep 0.3; js 'return "after Escape receiptOpen="+!!document.querySelector("[aria-labelledby=receipt-share-title]")';;
 copied)
  signin 'window.__qaSlow["account_publish_receipt"]={ms:1500,ok:true,value:{id:"qa-receipt",url:"https://halv.invalid/r/qa-receipt"}}; if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText=()=>Promise.resolve();} const ex=document.execCommand.bind(document); document.execCommand=(c,...a)=>c==="copy"?true:ex(c,...a)'
  open; waitSigned || exit 1
  js 'const r=document.querySelector("[aria-labelledby=receipt-share-title]"); const b=[...r.querySelectorAll("footer button")].find(b=>/^(Copy link|Link kopieren|Copier le lien)/.test(label(b))); b.focus(); return label(b)' >/dev/null
  key Enter; sleep 1.75; echo "after publish ok:"; js "$M"; shot "copied-${W}x$H-$L"; close;;
 save)
  signin "window.__qaFake['plugin:dialog|save']='/tmp/hq${CASE}n/receipt-${W}.png'"
  open; js 'const r=document.querySelector("[aria-labelledby=receipt-share-title]"); const b=[...r.querySelectorAll("footer button")].find(b=>/^Save image/.test(label(b))); b.focus(); window.__qaMark=window.__qaIpc.length; return label(b)' >/dev/null
  key Enter; sleep 2.5; js 'return JSON.stringify(window.__qaIpc.slice(window.__qaMark).map(x=>x[1]).filter(x=>!/^plugin:event|savings|usage|status|poll/.test(x)))'; js "$M"
  F=/tmp/hq${CASE}n/receipt-${W}.png; ls -la "$F" && sips -g pixelWidth -g pixelHeight "$F" | tail -2 && file "$F" && cp "$F" "$OUT/$CASE-saved-${W}x$H.png"
  js 'delete window.__qaFake["plugin:dialog|save"]; return 1' >/dev/null; close;;
esac
