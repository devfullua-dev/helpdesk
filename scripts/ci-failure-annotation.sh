#!/usr/bin/env bash
# Turns a failed test log into a GitHub annotation: the lines that matter (FAIL, ×, errors, timeouts)
# plus the tail of the log. Annotations are visible on the commit and readable through the public
# API, unlike raw job logs (those need admin rights on the repository).
#   scripts/ci-failure-annotation.sh <log file> <title>
set -u
log="${1:?log file}"
title="${2:-test failure}"
[ -f "$log" ] || { echo "::error title=$title::no log file $log"; exit 0; }
clean=$(sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g' "$log")
hits=$(printf '%s\n' "$clean" | grep -nE 'FAIL|×|AssertionError|Unhandled|Error:|Timeout|timed out|ELIFECYCLE|ERR_' | head -n 60)
tail=$(printf '%s\n' "$clean" | tail -n 80)
body=$(printf '== matching lines\n%s\n\n== last 80 lines\n%s\n' "$hits" "$tail" | head -c 60000)
# workflow command escaping: % → %25, CR → %0D, LF → %0A
body=${body//'%'/'%25'}
body=${body//$'\r'/'%0D'}
body=${body//$'\n'/'%0A'}
echo "::error title=$title::$body"
