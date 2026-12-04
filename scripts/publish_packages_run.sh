#!/usr/bin/env bash
#
# publish_packages_run.sh SUBJECT -f NAME=VALUE...
# Starts a real Publish Packages run on main for the commit in GITHUB_SHA with
# the given workflow inputs, and prints the run ID. SUBJECT is the npm package
# list or the target that the run name shows.
set -euo pipefail

subject="${1:?usage: publish_packages_run.sh SUBJECT -f NAME=VALUE...}"
shift
title="Publish $subject from $GITHUB_SHA"
since="$(date -u +%s)"
gh workflow run publish-packages.yml --ref main -f ref="$GITHUB_SHA" -f dry_run=false "$@" >/dev/null
for _ in $(seq 30); do
    id="$(gh run list --workflow publish-packages.yml --event workflow_dispatch --limit 30 \
        --json databaseId,displayTitle,createdAt |
        jq -r --arg t "$title" --argjson s "$((since - 5))" \
            'map(select(.displayTitle == $t and (.createdAt | fromdateiso8601) >= $s)) | .[0].databaseId // empty')"
    [[ -z "$id" ]] || { echo "$id"; exit 0; }
    sleep 4
done
echo "no Publish Packages run started for $subject" >&2
exit 1
