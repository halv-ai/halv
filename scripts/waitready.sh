#!/bin/bash
# waitready.sh <case>: waits until the "Checking account..." splash is gone
for i in $(seq 1 40); do r=$(CASE=$1 bash "$(dirname "$0")/js.sh" 'return document.body && document.body.innerText.length>0 && !/Checking account|Verificando/.test(document.body.innerText)' 2>/dev/null); echo "$r" | grep -q true && exit 0; sleep 3; done; echo "not ready"; exit 1
