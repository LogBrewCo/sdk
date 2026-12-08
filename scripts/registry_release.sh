#!/usr/bin/env bash
#
# registry_release.sh
# Publishes every merged package version that its registry does not have:
# the verifier's unpublished-versions check lists them, this script starts a
# real Publish Packages run for each target and waits for it, and then the
# check runs again and fails while a registry still lacks a merged version
# after LOGBREW_REGISTRY_SETTLE_TRIES checks (6), LOGBREW_REGISTRY_SETTLE_SECONDS
# (60) apart.
# npm packages release through scripts/npm_release.sh.
set -euo pipefail

cd "$(dirname "$0")/.."

probe="${LOGBREW_TOOLCHAIN_PROBE_BIN:?}"
runs=()
failed=0

start() { # $1: target, $2: package names, $3...: other workflow inputs
    local id
    if id="$(bash scripts/publish_packages_run.sh "$1" -f target="$1" "${@:3}")"; then
        runs+=("$1 $2=$id")
    else
        failed=1
    fi
}

finish() {
    local run
    for run in ${runs[@]+"${runs[@]}"}; do
        if gh run watch "${run##*=}" --exit-status --interval 20 >/dev/null; then
            echo "${run%=*} published (run ${run##*=})"
        else
            echo "${run%=*} did not publish (run ${run##*=})" >&2
            failed=1
        fi
    done
    runs=()
}

listed="$("$probe" unpublished-versions)" && { echo "$listed"; exit 0; }
# An empty list means the check could not read a manifest or a registry.
[[ -n "$listed" ]] || exit 1
names() { awk -v target="$1" '$1 == target { print $2 }' <<<"$listed" | paste -sd, -; }

for target in pypi crates rubygems maven vscode; do
    packages="$(names "$target")"
    [[ -n "$packages" ]] || continue
    case "$target" in
        pypi) start pypi "$packages" -f include_pypi_extras=true ;;
        crates) start crates "$packages" -f include_crates_publish=true ;;
        maven) start maven "$packages" -f maven_artifacts="$packages" ;;
        *) start "$target" "$packages" ;;
    esac
done
# A NuGet run takes the LogBrew and LogBrew.HttpClient pair or one other
# package. The core pair goes first because the other packages depend on it,
# and a second NuGet run for the same commit would cancel a waiting one.
nuget=",$(names nuget),"
if [[ "$nuget" == *,LogBrew,* || "$nuget" == *,LogBrew.HttpClient,* ]]; then
    start nuget LogBrew,LogBrew.HttpClient -f nuget_packages=LogBrew,LogBrew.HttpClient
fi
finish
for package in ${nuget//,/ }; do
    [[ "$package" == LogBrew || "$package" == LogBrew.HttpClient ]] && continue
    start nuget "$package" -f nuget_packages="$package"
    finish
done

# A registry can serve a new version some time after it accepts the upload: on
# 2026-12-08 this check ran 1.5 s after PyPI accepted logbrew-django 0.1.13 and
# did not see it yet. So the check asks again, a minute apart, before it fails.
tries="${LOGBREW_REGISTRY_SETTLE_TRIES:-6}"
for ((try = 1; try < tries; try++)); do
    "$probe" unpublished-versions >/dev/null 2>&1 && exit "$failed"
    sleep "${LOGBREW_REGISTRY_SETTLE_SECONDS:-60}"
done
"$probe" unpublished-versions >/dev/null
exit "$failed"
