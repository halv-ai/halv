#!/bin/bash
# size.sh <w> <h>: resize the QA window content (NSWindow setContentSize). Uses CASE.
python3 - "$CASE" "$1" "$2" <<'PY'
import json,sys,time,uuid
from pathlib import Path
case,w,h=sys.argv[1],int(sys.argv[2]),int(sys.argv[3]); out=Path('/Volumes/SSD/qa-halv-2090')/('session'+case)
name=uuid.uuid4().hex; req=out/'request.json'; assert not req.exists(); tmp=out/'request.tmp'; tmp.write_text(json.dumps({'id':name,'size':[w,h]})); tmp.rename(req)
res=out/(name+'.json')
for _ in range(100):
  if res.exists(): break
  time.sleep(.1)
print(res.read_text())
PY
