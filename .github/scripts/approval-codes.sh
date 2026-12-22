#!/usr/bin/env bash
# Prints the approval codes set for one branch, one per line.
# APPROVALS holds "<branch> <code>" lines from the AGENTSHIELD_APPROVALS repository variable.
set -euo pipefail

codes=$(printf '%s\n' "${APPROVALS:-}" | tr -d '\r' | awk '$1 == ENVIRON["BRANCH"] && $2 != "" { print $2 }')
if [ -z "$codes" ]; then
  echo "::error::No approval code for branch $BRANCH. Add a line \"$BRANCH <code>\" to the AGENTSHIELD_APPROVALS repository variable, then run this job again." >&2
  exit 1
fi
printf '%s\n' "$codes"
