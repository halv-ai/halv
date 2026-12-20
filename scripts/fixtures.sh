#!/bin/bash
# fixtures.sh <home> : Antigravity counts as set up when its settings file exists
H=$1; mkdir -p "$H/.gemini/antigravity-cli"; echo '{}' > "$H/.gemini/antigravity-cli/settings.json"
