#!/usr/bin/env bash
set -Eeuo pipefail

package_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo_root="$(cd "$package_root/../.." && pwd)"

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local message="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    printf '%s\n' "$message" >&2
    exit 1
  fi
}

run_command() {
  local cwd="$1"
  shift

  local stdout_file
  local stderr_file
  stdout_file="$(mktemp)"
  stderr_file="$(mktemp)"
  if ! (cd "$cwd" && "$@" >"$stdout_file" 2>"$stderr_file"); then
    cat "$stderr_file" >&2
    rm -f "$stdout_file" "$stderr_file"
    printf 'expected command to succeed: %s\n' "$*" >&2
    exit 1
  fi

  cat "$stdout_file"
  printf '\n__LOGBREW_STDERR_SPLIT__\n'
  cat "$stderr_file"
  rm -f "$stdout_file" "$stderr_file"
}

split_output() {
  local combined="$1"
  local stdout_part="${combined%%$'\n'__LOGBREW_STDERR_SPLIT__$'\n'*}"
  local stderr_part="${combined#*$'\n'__LOGBREW_STDERR_SPLIT__$'\n'}"
  printf '%s\n__LOGBREW_STDERR_SPLIT__\n%s' "$stdout_part" "$stderr_part"
}

validate_six_event_output() {
  local stdout_part="$1"
  local stderr_part="$2"
  local label="$3"
  for event_type in release environment issue log span action; do
    assert_contains "$stdout_part" "\"type\": \"$event_type\"" "expected $event_type event in Rust $label output"
  done
  assert_contains "$stderr_part" '"ok":true' "expected success status in Rust $label stderr"
  assert_contains "$stderr_part" '"events":6' "expected event count in Rust $label stderr"
}

validate_issue_diagnostics_output() {
  local stdout_part="$1"
  local stderr_part="$2"
  local payload_file
  payload_file="$(mktemp)"
  printf '%s\n' "$stdout_part" >"$payload_file"
  PYTHONDONTWRITEBYTECODE=1 python3 "$repo_root/scripts/check_rust_issue_diagnostics_payload.py" "$payload_file" >/dev/null
  "${LOGBREW_TOOLCHAIN_PROBE_BIN:?}" event-batch-check "$repo_root/spec/event-batch.schema.json" "$payload_file" >/dev/null
  rm -f "$payload_file"
  assert_contains "$stderr_part" '"ok":true' 'expected success status in Rust issue diagnostics stderr'
  assert_contains "$stderr_part" '"issues":2' 'expected issue count in Rust issue diagnostics stderr'
}

for target in run-readme-example run; do
  combined="$(run_command "$package_root/examples" make "$target")"
  split="$(split_output "$combined")"
  stdout_part="${split%%$'\n'__LOGBREW_STDERR_SPLIT__$'\n'*}"
  stderr_part="${split#*$'\n'__LOGBREW_STDERR_SPLIT__$'\n'}"
  validate_six_event_output "$stdout_part" "$stderr_part" "make $target"
done

issue_diagnostics_combined="$(run_command "$package_root/examples" make run-issue-diagnostics)"
issue_diagnostics_split="$(split_output "$issue_diagnostics_combined")"
issue_diagnostics_stdout="${issue_diagnostics_split%%$'\n'__LOGBREW_STDERR_SPLIT__$'\n'*}"
issue_diagnostics_stderr="${issue_diagnostics_split#*$'\n'__LOGBREW_STDERR_SPLIT__$'\n'}"
validate_issue_diagnostics_output "$issue_diagnostics_stdout" "$issue_diagnostics_stderr"

bash "$repo_root/scripts/real_user_rust_automatic_delivery_smoke.sh"

printf 'rust sdk checkout checks passed\n'
