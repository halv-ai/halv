#!/bin/bash
# ACP wrapper for Halv QA: real Codex agent over ACP (codex-acp), with the real user HOME so it finds its ChatGPT sign-in.
# The QA rig fakes HOME/CFFIXED_USER_HOME/TMPDIR for the app; undo that for the agent. Stderr also goes to a log.
unset CFFIXED_USER_HOME
export HOME=$HOME PATH=/opt/homebrew/bin:/usr/bin:/bin TMPDIR=/tmp/
exec 2> >(tee -a /tmp/qa-acp-wrapper.log >&2)
echo "qa-acp wrapper start pid $$ cwd $PWD $(date +%T)" >&2
export CODEX_CONFIG='{"approval_policy":"on-request","sandbox_mode":"read-only"}'
exec $HOME/agentes/hermes/qa-halv-753d64dc/tools/acp/node_modules/.bin/codex-acp "$@"
