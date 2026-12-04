#!/bin/sh
# Alert tests: a fake clock, fake ntfy/Restream and an in-memory store. Run from anywhere: sh worker/test/run.sh
cd "$(dirname "$0")" && mkdir -p .build && cp ../src/index.js .build/index.mjs && cp ../src/schedule.js .build/schedule.js && node alerts.test.mjs 2>&1 | grep -v '^job '
