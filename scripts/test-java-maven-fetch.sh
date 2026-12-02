#!/usr/bin/env bash
#
# test-java-maven-fetch.sh
# Proves that fetch_maven_jar in scripts/java_logback_deps.sh rides out rate
# limiting: the repository answers 429 Too Many Requests to the jar and to its
# checksum before it serves them, and the download still succeeds and passes
# its checksum. A missing .sha256 file still falls back to .sha1 at once, and a
# jar the repository does not have fails after one request.

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
server_pid=""
cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "test-java-maven-fetch: $*" >&2
  exit 1
}

artifact="org/example/demo/1.0.0/demo-1.0.0"
mkdir -p "$work/repo/$(dirname "$artifact")"
printf 'demo jar bytes\n' >"$work/repo/$artifact.jar"
shasum -a 1 "$work/repo/$artifact.jar" | awk '{ print $1 }' >"$work/repo/$artifact.jar.sha1"

python3 - "$work/repo" "$work/port" "$work/requests.log" <<'PY' &
import http.server
import os
import sys

root, port_file, log_file = sys.argv[1:]
limited = {}


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = os.path.join(root, self.path.lstrip("/"))
        with open(log_file, "a") as log:
            log.write(self.path + "\n")
        if not os.path.isfile(path):
            self.send_response(404)
            self.end_headers()
            return
        if limited.get(self.path, 0) < 2:
            limited[self.path] = limited.get(self.path, 0) + 1
            self.send_response(429)
            self.send_header("Retry-After", "1")
            self.end_headers()
            return
        with open(path, "rb") as body:
            data = body.read()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(port_file + ".tmp", "w") as port:
    port.write(str(server.server_address[1]))
os.rename(port_file + ".tmp", port_file)
server.serve_forever()
PY
server_pid=$!

for _ in $(seq 50); do
  [[ -f "$work/port" ]] && break
  sleep 0.1
done
[[ -f "$work/port" ]] || fail "the stub repository did not start"

# shellcheck source=scripts/java_logback_deps.sh
source "$root/scripts/java_logback_deps.sh"
LOGBREW_MAVEN_REMOTE_URL="http://127.0.0.1:$(<"$work/port")"
export LOGBREW_MAVEN_REMOTE_URL
export LOGBREW_MAVEN_REPO="$work/empty-local-repository"
mkdir -p "$work/deps"

fetch_maven_jar "$artifact" "$work/deps" || fail "fetch_maven_jar gave up on 429 answers"
cmp -s "$work/repo/$artifact.jar" "$work/deps/demo-1.0.0.jar" || fail "the downloaded jar differs from the served jar"

jar_requests="$(grep -c "^/$artifact.jar$" "$work/requests.log")"
sha256_requests="$(grep -c "^/$artifact.jar.sha256$" "$work/requests.log")"
[[ "$jar_requests" == 3 ]] || fail "expected 3 jar requests (2 limited, 1 served), saw $jar_requests"
[[ "$sha256_requests" == 1 ]] || fail "a missing .sha256 file was requested $sha256_requests times, expected 1"

missing="org/example/missing/1.0.0/missing-1.0.0"
if fetch_maven_jar "$missing" "$work/deps"; then
  fail "fetch_maven_jar passed for a jar the repository does not have"
fi
missing_requests="$(grep -c "^/$missing.jar$" "$work/requests.log" || true)"
[[ "$missing_requests" == 1 ]] || fail "a missing jar was requested $missing_requests times, expected 1"

echo "test-java-maven-fetch: ok"
