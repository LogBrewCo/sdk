#!/usr/bin/env bash
#
# jsr_publish.sh
# Publishes each JavaScript package that has a jsr.json to JSR, with the
# version its package.json gives npm.
#
#   jsr_publish.sh check                  dry-run every JSR package and scan
#                                         the files each dry run lists for
#                                         the global type changes that only
#                                         the JSR server rejects
#   jsr_publish.sh publish-all            publish every JSR package version
#   jsr_publish.sh publish NAME=VERSION...
#                                         publish each listed npm version whose
#                                         package has a jsr.json
#
# The publish modes run in GitHub Actions: the job signs in through GitHub OIDC,
# and JSR adds provenance and skips a version it already has. JSR accepts the
# sign-in only when a scope member started the workflow run, so a run that
# github-actions[bot] started cannot publish. A package that has no jsr.io page
# or GitHub repository link yet is skipped with a warning so already linked
# packages still release.
set -euo pipefail

cd "$(dirname "$0")/.."

jsr_cli=tools/jsr-publish/node_modules/.bin/jsr
[[ -x "$jsr_cli" ]] || bun install --cwd tools/jsr-publish --frozen-lockfile --ignore-scripts >/dev/null
jsr_api_url="${JSR_API_URL:-https://api.jsr.io}"

ensure_js_dependencies() {
    [[ -f js/package.json && -f js/bun.lock ]] || return 0
    [[ -d js/node_modules/@angular/core && -d js/node_modules/react && -d js/node_modules/svelte ]] && return 0
    bun install --cwd js --frozen-lockfile --ignore-scripts >/dev/null
}

# A jsr.json import such as "npm:@logbrew/sdk@^0.1.48" resolves through
# node_modules, so link each package in this repository there while JSR reads it.
linked=()
unlink_local_packages() { ((${#linked[@]})) && rm -f "${linked[@]}"; return 0; }
trap unlink_local_packages EXIT
link_local_packages() {
    local manifest link
    ensure_js_dependencies
    mkdir -p js/node_modules/@logbrew
    for manifest in js/logbrew-*/package.json; do
        link="js/node_modules/$(jq -r .name "$manifest")"
        [[ -e "$link" ]] && continue
        ln -s "../../$(basename "$(dirname "$manifest")")" "$link"
        linked+=("$link")
    done
}

check_manifest() { # $1: package dir
    local dir="$1" name dep expected actual entry
    name="$(jq -r .name "$dir/package.json")"
    if [[ "$(jq -r .name "$dir/jsr.json")" != "$name" ]]; then
        echo "$dir/jsr.json must name $name, as package.json does" >&2
        return 1
    fi
    while IFS=$'\t' read -r dep actual; do
        [[ -n "$dep" ]] || continue
        expected="$(jq -r --arg d "$dep" '((.dependencies // {}) + (.peerDependencies // {}))[$d] // empty' "$dir/package.json")"
        if [[ -z "$expected" ]]; then
            echo "$dir/jsr.json imports $dep, which is not in $dir/package.json" >&2
            return 1
        fi
        if [[ "$actual" != "npm:$dep@$expected" ]]; then
            echo "$dir/jsr.json imports $dep as $actual, expected npm:$dep@$expected to match package.json" >&2
            return 1
        fi
    done < <(jq -r '(.imports // {}) | to_entries[] | select(.key | startswith("@logbrew/")) | "\(.key)\t\(.value)"' "$dir/jsr.json")
    while IFS= read -r entry; do
        [[ -n "$entry" ]] || continue
        if grep -Eq '(from|import)[[:space:]]+["'\''][^"'\'']+\.c(js|ts)["'\'']' "$entry"; then
            echo "$entry imports a CommonJS module, which JSR rejects on publish" >&2
            return 1
        fi
    done < <(find "$dir" -maxdepth 2 -type f \( -name '*.js' -o -name '*.mjs' \) ! -path "$dir/test/*" ! -path "$dir/examples/*")
}

jsr_package_ready() { # $1: scoped package name (@scope/pkg)
    local name="$1" scope pkg tmp code
    scope="${name#@}"
    scope="${scope%%/*}"
    pkg="${name#*/}"
    tmp="$(mktemp)"
    code="$(curl -sS -o "$tmp" -w '%{http_code}' "$jsr_api_url/scopes/$scope/packages/$pkg")"
    if [[ "$code" == 404 ]]; then
        rm -f "$tmp"
        echo "::warning::$name has no JSR package page yet. Create it under @$scope on jsr.io and link it to LogBrewCo/sdk."
        return 1
    fi
    if [[ "$code" != 200 ]]; then
        echo "$name: JSR API returned HTTP $code for /scopes/$scope/packages/$pkg" >&2
        rm -f "$tmp"
        return 2
    fi
    if [[ "$(jq -r '.githubRepository == null' "$tmp")" == true ]]; then
        rm -f "$tmp"
        echo "::warning::$name is not linked to a GitHub repository on jsr.io yet. Link it to LogBrewCo/sdk in its JSR settings."
        return 1
    fi
    rm -f "$tmp"
}

run_jsr() { # $1: package dir; the rest go to jsr publish
    local dir="$1"
    shift
    check_manifest "$dir" || return 1
    (cd "$dir" && bun "../../$jsr_cli" publish --set-version "$(jq -r .version package.json)" "$@")
}

# The JSR server rejects these top-level forms with "modifying global types is
# not allowed" (globalTypeAugmentation), and a local dry run does not report
# them. declare module with a bare name stays allowed.
global_type_change='^[[:space:]]*(export[[:space:]]+)?declare[[:space:]]+(global([^[:alnum:]_$]|$)|module[[:space:]]*["'\''])|^[[:space:]]*export[[:space:]]+(as[[:space:]]+namespace[[:space:]]|=[^=>])'

check_global_types() { # $1: package dir; $2: dry-run output
    local dir="$1" files file found status=0
    files="$(sed -nE 's|^[[:space:]]*file://([^[:space:]]+)[[:space:]]+\(.*$|\1|p' <<<"$2")"
    if [[ -z "$files" ]]; then
        echo "$dir failed JSR check: the dry run listed no files to scan for global type changes" >&2
        return 1
    fi
    while IFS= read -r file; do
        case "$file" in *.ts | *.mts | *.cts | *.tsx) ;; *) continue ;; esac
        if [[ ! -r "$file" ]]; then
            echo "$dir failed JSR check: cannot read $file from the dry run file list" >&2
            status=1
            continue
        fi
        if found="$(grep -nE "$global_type_change" "$file")"; then
            sed "s|^|$file:|; s|\$| (JSR rejects global type changes; keep them out of the files JSR publishes)|" <<<"$found" >&2
            status=1
        fi
    done <<<"$files"
    return "$status"
}

check_all() {
    local manifest dir output
    for manifest in js/*/jsr.json; do
        dir="$(dirname "$manifest")"
        output="$(run_jsr "$dir" --dry-run --allow-dirty 2>&1)" || { printf '%s\n' "$output" >&2; return 1; }
        printf '%s\n' "$output"
        if grep -q 'warning\[' <<<"$output"; then
            echo "$dir failed JSR check: slow-type warning detected" >&2
            return 1
        fi
        check_global_types "$dir" "$output" || return 1
    done
}

publish_if_ready() { # $1: package dir
    local dir="$1" name ready_status=0
    name="$(jq -r .name "$dir/package.json")"
    jsr_package_ready "$name" || ready_status=$?
    if (( ready_status == 1 )); then
        return 0
    elif (( ready_status != 0 )); then
        return "$ready_status"
    fi
    run_jsr "$dir"
}

publish_all() {
    local manifest
    for manifest in js/*/jsr.json; do
        publish_if_ready "$(dirname "$manifest")"
    done
}

publish() {
    local manifest dir release
    for release in "$@"; do
        for manifest in js/*/jsr.json; do
            dir="$(dirname "$manifest")"
            [[ "$release" == "$(jq -r '.name + "=" + .version' "$dir/package.json")" ]] || continue
            publish_if_ready "$dir"
        done
    done
}

case "${1:-}" in
    check) link_local_packages; check_all ;;
    publish-all) link_local_packages; publish_all ;;
    publish) shift; link_local_packages; publish "$@" ;;
    *) echo "usage: jsr_publish.sh check | publish-all | publish NAME=VERSION..." >&2; exit 2 ;;
esac
