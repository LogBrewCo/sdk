#!/usr/bin/env bash
#
# test-rubygems-release.sh
# Proves that scripts/rubygems_release.sh starts a real Publish Packages run
# for the prepared logbrew-sdk version only when RubyGems does not have it,
# and fails when the run fails or RubyGems does not answer.

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

repo="$work/repo"
mkdir -p "$repo/scripts" "$repo/ruby/logbrew-ruby/lib/logbrew" "$work/bin"
cp "$root/scripts/rubygems_release.sh" "$root/scripts/publish_packages_run.sh" "$repo/scripts/"
printf '# frozen_string_literal: true\n\nmodule LogBrew\n  VERSION = "1.2.3"\nend\n' \
    >"$repo/ruby/logbrew-ruby/lib/logbrew/version.rb"
cat >"$work/bin/curl" <<'FAKE'
#!/usr/bin/env bash
echo "curl ${*: -1}" >>"$LOG"
printf '%s' "$REGISTRY_STATUS"
FAKE
cat >"$work/bin/gh" <<'FAKE'
#!/usr/bin/env bash
echo "gh $*" >>"$LOG"
case "$1 $2" in
    "run list")
        printf '[{"databaseId": 7, "displayTitle": "Publish rubygems from other", "createdAt": "%s"},' \
            "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        printf '{"databaseId": 42, "displayTitle": "Publish rubygems from %s", "createdAt": "%s"}]\n' \
            "$GITHUB_SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;
    "run watch") exit "$RUN_STATUS" ;;
esac
FAKE
chmod +x "$work/bin/curl" "$work/bin/gh"

lookup="curl https://rubygems.org/api/v2/rubygems/logbrew-sdk/versions/1.2.3.json"
dispatch="gh workflow run publish-packages.yml --ref main -f ref=abc123 -f dry_run=false -f target=rubygems
gh run list --workflow publish-packages.yml --event workflow_dispatch --limit 30 --json databaseId,displayTitle,createdAt"

release() { # $1: case, $2: RubyGems status, $3: run status, $4: exit status, $5: output, $6: commands run
    local output status=0
    : >"$work/log"
    output="$(LOG="$work/log" REGISTRY_STATUS="$2" RUN_STATUS="$3" GITHUB_SHA=abc123 PATH="$work/bin:$PATH" \
        bash "$repo/scripts/rubygems_release.sh" 2>&1)" || status=$?
    if [[ "$status" != "$4" || "$output" != "$5" || "$(cat "$work/log")" != "$6" ]]; then
        printf 'FAIL: %s exited %s and printed %s after running\n%s\n' "$1" "$status" "$output" "$(cat "$work/log")" >&2
        exit 1
    fi
}

release "a version RubyGems has" 200 0 0 "RubyGems has logbrew-sdk 1.2.3" "$lookup"
release "a new version" 404 0 0 "logbrew-sdk 1.2.3 published (run 42)" \
    "$lookup"$'\n'"$dispatch"$'\n'"gh run watch 42 --exit-status --interval 20"
release "a failed run" 404 1 1 "logbrew-sdk 1.2.3 did not publish (run 42)" \
    "$lookup"$'\n'"$dispatch"$'\n'"gh run watch 42 --exit-status --interval 20"
release "a RubyGems error" 503 0 1 "RubyGems answered HTTP 503 for logbrew-sdk 1.2.3" "$lookup"

echo "RubyGems release checks ok"
