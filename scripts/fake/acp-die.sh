#!/bin/bash
# Fake ACP agent: prints a startup error on stderr and exits 3 before answering initialize.
echo "fake-acp: loading config" >&2
echo "fake-acp: fatal: no API key configured (QA fixture)" >&2
exit 3
