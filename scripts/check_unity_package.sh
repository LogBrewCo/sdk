#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/native_verifier.sh"
package_dir="$repo_root/unity/logbrew-unity"
tmp_dir="$(mktemp -d)"
lock_dir="${TMPDIR:-/tmp}/logbrewco-sdk-unity-checks.lock"
lock_pid_file="$lock_dir/pid"

acquire_lock() {
  if mkdir "$lock_dir" 2>/dev/null; then
    printf '%s\n' "$$" > "$lock_pid_file"
    return 0
  fi

  local existing_pid=""
  if [[ -f "$lock_pid_file" ]]; then
    existing_pid="$(tr -d '[:space:]' < "$lock_pid_file")"
  fi

  if [[ -n "$existing_pid" ]] && kill -0 "$existing_pid" 2>/dev/null; then
    return 1
  fi

  rm -rf "$lock_dir"
  mkdir "$lock_dir"
  printf '%s\n' "$$" > "$lock_pid_file"
}

clean_generated_artifacts() {
  find "$package_dir" -type d \( -name bin -o -name obj \) -prune -exec rm -rf {} + 2>/dev/null || true
}

clean_after_run() {
  rm -rf "$tmp_dir"
  clean_generated_artifacts
  rmdir "$lock_dir" 2>/dev/null || true
}

trap clean_after_run EXIT

if ! acquire_lock; then
  echo "another Unity SDK verifier run is already in progress" >&2
  exit 1
fi

python3 - "$package_dir/package.json" <<'PY'
import json
import sys
from pathlib import Path

manifest = json.loads(Path(sys.argv[1]).read_text())
expected = {
    "name": "co.logbrew.unity",
    "version": "0.2.2",
    "displayName": "LogBrew Unity SDK",
    "unity": "2021.3",
    "license": "MIT",
}
for key, value in expected.items():
    if manifest.get(key) != value:
        raise SystemExit(f"unexpected package.json {key}: {manifest.get(key)!r}")
repository = manifest.get("repository", {})
if repository.get("type") != "git":
    raise SystemExit(f"unexpected package.json repository.type: {repository.get('type')!r}")
if repository.get("url") != "git+https://github.com/LogBrewCo/sdk.git":
    raise SystemExit(f"unexpected package.json repository.url: {repository.get('url')!r}")
samples = {sample["path"] for sample in manifest.get("samples", [])}
if samples != {"Samples~/ReadmeExample", "Samples~/RealUserSmoke"}:
    raise SystemExit(f"unexpected sample paths: {sorted(samples)}")
PY

dotnet run --project "$package_dir/tests/LogBrew.Unity.Tests/LogBrew.Unity.Tests.csproj" --configuration Release
dotnet build "$package_dir/tests/LogBrew.Unity.Compatibility/LogBrew.Unity.Compatibility.csproj" --configuration Release --nologo

package_tgz="$tmp_dir/co.logbrew.unity-0.2.2.tgz"
(cd "$package_dir" && tar -czf "$package_tgz" \
  package.json \
  README.md \
  Runtime \
  Samples~ \
  examples \
  tests/LogBrew.Unity.Compatibility/LogBrew.Unity.Compatibility.csproj)
tar -tzf "$package_tgz" > "$tmp_dir/package-contents.txt"
grep -qx 'package.json' "$tmp_dir/package-contents.txt"
grep -qx 'README.md' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/LogBrew.Unity.asmdef' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/PublicTypes.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/LogBrewClient.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/LogBrewTrace.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/UnityCoroutineTrace.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/UnityLifecycleTracker.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/UnityRequestTrace.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/JsonSupport.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/UnityHelpers.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/TelemetryContext.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/TelemetryResource.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/UnityRuntimeContext.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/IssueDiagnostics.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/IssueExceptionChain.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/MetricAttributes.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Runtime/SpanEvidence.cs' "$tmp_dir/package-contents.txt"
grep -qx 'tests/LogBrew.Unity.Compatibility/LogBrew.Unity.Compatibility.csproj' "$tmp_dir/package-contents.txt"
grep -qx 'Samples~/ReadmeExample/ReadmeExample.cs' "$tmp_dir/package-contents.txt"
grep -qx 'Samples~/RealUserSmoke/RealUserSmoke.cs' "$tmp_dir/package-contents.txt"
grep -qx 'examples/Makefile' "$tmp_dir/package-contents.txt"
grep -qx 'examples/trace_correlation/TraceCorrelation.cs' "$tmp_dir/package-contents.txt"
grep -qx 'examples/lifecycle_spans/LifecycleSpans.cs' "$tmp_dir/package-contents.txt"
grep -qx 'examples/lifecycle_tracker/LifecycleTracker.cs' "$tmp_dir/package-contents.txt"
grep -qx 'examples/request_tracker/RequestTracker.cs' "$tmp_dir/package-contents.txt"
grep -qx 'examples/coroutine_tracker/CoroutineTracker.cs' "$tmp_dir/package-contents.txt"

python3 - "$package_tgz" <<'PY'
import json
import sys
import tarfile
from pathlib import Path

package_tgz = Path(sys.argv[1])
with tarfile.open(package_tgz, "r:gz") as archive:
    manifest = json.loads(archive.extractfile("package.json").read().decode())
    readme = archive.extractfile("README.md").read().decode()
if manifest["name"] != "co.logbrew.unity":
    raise SystemExit("wrong package name")
for needle in ("LOGBREW_API_KEY", "LogBrewUnity.CreateClient", "TelemetryContext", "MetricAttributes", "IssueBreadcrumb", "IssueStackFrame", "SpanEventSummary", "SpanLinkSummary", "HttpTransport", "LogBrewTrace", "UnityLifecycleTracker", "UnityRequestTracker", "UnityRequestTimings", "UnityCoroutineTracker", "TraceCoroutine", "StartRequestSpan", "CaptureRequestSpan", "traceparent", "https://api.logbrew.co/v1/events", "sample source"):
    if needle not in readme:
        raise SystemExit(f"missing README guidance: {needle}")
PY

run_sample() {
  local project_name="$1"
  local include_real_user="$2"
  local stdout_path="$3"
  local stderr_path="$4"
  local app_dir="$tmp_dir/$project_name"
  mkdir -p "$app_dir"
  if [[ "$include_real_user" == true ]]; then
    cat > "$app_dir/$project_name.csproj" <<EOF
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <RollForward>Major</RollForward>
    <Nullable>enable</Nullable>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
    <StartupObject>RealUserSmoke</StartupObject>
  </PropertyGroup>
  <ItemGroup>
    <Compile Include="$package_dir/Runtime/*.cs" />
    <Compile Include="$package_dir/Samples~/ReadmeExample/ReadmeExample.cs" />
    <Compile Include="$package_dir/Samples~/RealUserSmoke/RealUserSmoke.cs" />
  </ItemGroup>
</Project>
EOF
  else
    cat > "$app_dir/$project_name.csproj" <<EOF
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <RollForward>Major</RollForward>
    <Nullable>enable</Nullable>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
  </PropertyGroup>
  <ItemGroup>
    <Compile Include="$package_dir/Runtime/*.cs" />
    <Compile Include="$package_dir/Samples~/ReadmeExample/ReadmeExample.cs" />
  </ItemGroup>
</Project>
EOF
  fi
  dotnet run --project "$app_dir/$project_name.csproj" --configuration Release > "$stdout_path" 2> "$stderr_path"
}

run_sample ReadmeSample false "$tmp_dir/readme-sample.stdout.json" "$tmp_dir/readme-sample.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/readme-sample.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" --allow-additive-context "$repo_root/fixtures/valid-batch.json" "$tmp_dir/readme-sample.stdout.json" >/dev/null
grep -q '"ok":true' "$tmp_dir/readme-sample.stderr.json"

run_sample RealUserSample true "$tmp_dir/real-user-sample.stdout.json" "$tmp_dir/real-user-sample.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/real-user-sample.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" --allow-additive-context "$repo_root/fixtures/valid-batch.json" "$tmp_dir/real-user-sample.stdout.json" >/dev/null
grep -q '"retryAttempts":2' "$tmp_dir/real-user-sample.stderr.json"
grep -q '"unityHelperEvents":3' "$tmp_dir/real-user-sample.stderr.json"
grep -q '"richContextEvents":3' "$tmp_dir/real-user-sample.stderr.json"
grep -q '"metricEvents":1' "$tmp_dir/real-user-sample.stderr.json"
grep -q '"httpAttempts":1' "$tmp_dir/real-user-sample.stderr.json"

make --no-print-directory -C "$package_dir/examples" run-trace-correlation > "$tmp_dir/trace-correlation.stdout.json" 2> "$tmp_dir/trace-correlation.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/trace-correlation.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_unity_trace_correlation_payload.py" "$tmp_dir/trace-correlation.stdout.json" "$tmp_dir/trace-correlation.stderr.json"

make --no-print-directory -C "$package_dir/examples" run-lifecycle-spans > "$tmp_dir/lifecycle-spans.stdout.json" 2> "$tmp_dir/lifecycle-spans.stderr.json"
test ! -s "$tmp_dir/lifecycle-spans.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/lifecycle-spans.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_unity_lifecycle_payload.py" "$tmp_dir/lifecycle-spans.stdout.json"

make --no-print-directory -C "$package_dir/examples" run-lifecycle-tracker > "$tmp_dir/lifecycle-tracker.stdout.json" 2> "$tmp_dir/lifecycle-tracker.stderr.json"
test ! -s "$tmp_dir/lifecycle-tracker.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/lifecycle-tracker.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_unity_lifecycle_payload.py" "$tmp_dir/lifecycle-tracker.stdout.json"

make --no-print-directory -C "$package_dir/examples" run-request-tracker > "$tmp_dir/request-tracker.stdout.json" 2> "$tmp_dir/request-tracker.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/request-tracker.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_unity_request_tracker_payload.py" "$tmp_dir/request-tracker.stdout.json" "$tmp_dir/request-tracker.stderr.json"

make --no-print-directory -C "$package_dir/examples" run-coroutine-tracker > "$tmp_dir/coroutine-tracker.stdout.json" 2> "$tmp_dir/coroutine-tracker.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/coroutine-tracker.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_unity_coroutine_tracker_payload.py" "$tmp_dir/coroutine-tracker.stdout.json" "$tmp_dir/coroutine-tracker.stderr.json"

make --no-print-directory -C "$package_dir/examples" > "$tmp_dir/examples-help.txt"
grep -qx 'run-readme-example -> make run-readme-example' "$tmp_dir/examples-help.txt"
grep -qx 'run (real-user-smoke) -> make run' "$tmp_dir/examples-help.txt"
grep -qx 'run-real-user-smoke -> make run-real-user-smoke' "$tmp_dir/examples-help.txt"
grep -qx 'run-trace-correlation -> make run-trace-correlation' "$tmp_dir/examples-help.txt"
grep -qx 'run-lifecycle-spans -> make run-lifecycle-spans' "$tmp_dir/examples-help.txt"
grep -qx 'run-lifecycle-tracker -> make run-lifecycle-tracker' "$tmp_dir/examples-help.txt"
grep -qx 'run-request-tracker -> make run-request-tracker' "$tmp_dir/examples-help.txt"
grep -qx 'run-coroutine-tracker -> make run-coroutine-tracker' "$tmp_dir/examples-help.txt"

echo "unity package checks passed"
