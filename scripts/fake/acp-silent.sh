#!/bin/bash
# Fake ACP agent: never answers.
echo "fake-acp: waiting forever" >&2
exec sleep 900
