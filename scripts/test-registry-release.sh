#!/usr/bin/env bash
#
# test-registry-release.sh
# Proves that scripts/registry_release.sh starts one real Publish Packages run
# for each target that the unpublished-versions check lists, in the order
# Publish Packages accepts, waits out a registry that serves a version late,
# and fails when a run fails or the check still lists a version afterwards.

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

repo="$work/repo"
mkdir -p "$repo/scripts" "$work/bin"
cp "$root/scripts/registry_release.sh" "$root/scripts/publish_packages_run.sh" "$repo/scripts/"
cat >"$work/probe" <<'FAKE'
#!/usr/bin/env bash
echo "probe $*" >>"$LOG"
count="$(cat "$STATE/checks" 2>/dev/null || echo 0)"
echo "$((count + 1))" >"$STATE/checks"
if ((count == 0)); then printf '%s' "$FIRST_LIST"; exit "$FIRST_STATUS"; fi
if ((count <= LAG)); then printf 'pypi logbrew-django 0.1.13\n'; exit 1; fi
printf '%s' "$LAST_LIST"
[[ -z "$LAST_LIST" ]] || exit 1
FAKE
cat >"$work/bin/gh" <<'FAKE'
#!/usr/bin/env bash
echo "gh $*" >>"$LOG"
case "$1 $2" in
    "workflow run")
        count="$(cat "$STATE/runs" 2>/dev/null || echo 40)"
        echo "$((count + 1))" >"$STATE/runs"
        for input in "$@"; do [[ "$input" != target=* ]] || echo "${input#target=}" >"$STATE/target"; done ;;
    "run list")
        printf '[{"databaseId": %s, "displayTitle": "Publish %s from %s", "createdAt": "%s"}]\n' \
            "$(cat "$STATE/runs")" "$(cat "$STATE/target")" "$GITHUB_SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;
    "run watch") [[ " $FAILED_RUNS " != *" $3 "* ]] ;;
esac
FAKE
chmod +x "$work/probe" "$work/bin/gh"

dispatch() { # $1...: workflow inputs after dry_run
    printf 'gh workflow run publish-packages.yml --ref main -f ref=abc123 -f dry_run=false'
    printf ' -f %s' "$@"
    printf '\ngh run list --workflow publish-packages.yml --event workflow_dispatch --limit 30 '
    printf -- '--json databaseId,displayTitle,createdAt\n'
}

release() { # $1: case, $2: first list, $3: first status, $4: failed runs, $5: last list, $6: exit, $7: commands, $8: late checks
    local output status=0
    rm -rf "$work/state" && mkdir "$work/state" && : >"$work/log"
    output="$(LOG="$work/log" STATE="$work/state" FIRST_LIST="$2" FIRST_STATUS="$3" FAILED_RUNS="$4" \
        LAST_LIST="$5" LAG="${8:-0}" LOGBREW_REGISTRY_SETTLE_TRIES=3 LOGBREW_REGISTRY_SETTLE_SECONDS=0 GITHUB_SHA=abc123 LOGBREW_TOOLCHAIN_PROBE_BIN="$work/probe" PATH="$work/bin:$PATH" \
        bash "$repo/scripts/registry_release.sh" 2>&1)" || status=$?
    if [[ "$status" != "$6" || "$(cat "$work/log")" != "$7" ]]; then
        printf 'FAIL: %s exited %s, printed %s, and ran\n%s\n' "$1" "$status" "$output" "$(cat "$work/log")" >&2
        exit 1
    fi
}

check="probe unpublished-versions"
watch() { echo "gh run watch $1 --exit-status --interval 20"; }
every="pypi logbrew-sdk 0.1.30
crates logbrew 0.2.2
rubygems logbrew-sdk 0.1.20
maven logbrew-sdk 0.1.16
maven logbrew-kotlin 0.2.4
nuget LogBrew 0.1.14
nuget LogBrew.AspNetCore 0.1.5
nuget LogBrew.HttpClient 0.1.9
nuget LogBrew.Hangfire 0.1.1
vscode logbrew.logbrew 0.1.1
"
runs="$check
$(dispatch target=pypi include_pypi_extras=true)
$(dispatch target=crates include_crates_publish=true)
$(dispatch target=rubygems)
$(dispatch target=maven maven_artifacts=logbrew-sdk,logbrew-kotlin)
$(dispatch target=vscode)
$(dispatch target=nuget nuget_packages=LogBrew,LogBrew.HttpClient)
$(watch 41)
$(watch 42)
$(watch 43)
$(watch 44)
$(watch 45)
$(watch 46)
$(dispatch target=nuget nuget_packages=LogBrew.AspNetCore)
$(watch 47)
$(dispatch target=nuget nuget_packages=LogBrew.Hangfire)
$(watch 48)
$check"

release "every version published" "registries have the merged versions of 17 packages" 0 "" "" 0 "$check"
release "unpublished versions" "$every" 1 "" "" 0 "$runs"
release "a failed run" "$every" 1 "44" "" 1 "$runs"
release "a version still unpublished" "$every" 1 "" "maven logbrew-kotlin 0.2.4" 1 "$runs
$check
$check"
release "a version a registry serves late" "$every" 1 "" "" 0 "$runs
$check" 1
release "an unreadable registry" "" 1 "" "" 1 "$check"
release "one of the NuGet core pair" "nuget LogBrew.HttpClient 0.1.9" 1 "" "" 0 "$check
$(dispatch target=nuget nuget_packages=LogBrew,LogBrew.HttpClient)
$(watch 41)
$check"

echo "registry release checks ok"
