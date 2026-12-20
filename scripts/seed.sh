#!/bin/bash
# seed.sh <case>: one assistant reply with 1.2M tokens saved in the trailing week (disposable DB)
DB="/tmp/hq$1n/Library/Application Support/ai.halv.qa$1/halv.sqlite3"
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z); DAY=$(date +%Y-%m-%d)
sqlite3 "$DB" "insert into conversations(id,title,model,created_at,updated_at) values('qa2194-conv','QA savings seed','gpt-5.5','$NOW','$NOW');
insert into messages(id,conversation_id,role,content,created_at,model,input_tokens,output_tokens) values('qa2194-msg','qa2194-conv','assistant','QA seed reply','$NOW','gpt-5.5',20,10);
insert into savings_snapshots(message_id,tokens_saved,savings_usd,pricing_source,occurred_local_date,usd_method) values('qa2194-msg',1200000,3.6,'headroom','$DAY','headroom');" && echo seeded
