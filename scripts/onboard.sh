#!/bin/bash
# onboard.sh: language en, first task, add /tmp/hq$CASE/QA-A, reach the main screen. Uses CASE.
D=$(cd "$(dirname "$0")" && pwd)
"$D/js.sh" 'localStorage.setItem("halv.language","en"); setTimeout(()=>location.reload(),50); return 1'
sleep 6
"$D/js.sh" 'Q.click(/Choose my first task/); await Q.sleep(1500); try{Q.click(/No thanks/)}catch(e){} Q.click(/^Add folder/); await Q.sleep(800); return 1'
"$D/js.sh" "const ta=[...document.querySelectorAll('input')].find(e=>/programming/.test(e.placeholder)); ta.focus(); const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(ta,'/tmp/hq${CASE:-2182}n/QA-A'); ta.dispatchEvent(new Event('input',{bubbles:true})); await Q.sleep(300); [...document.querySelectorAll('button')].filter(b=>b.innerText.trim()==='Add folder').pop().click(); await Q.sleep(2000); try{Q.click(/start with my own question/)}catch(e){} await Q.sleep(1500); return Q.buttons().filter(b=>/Send|Agent|Chat/.test(b))"
