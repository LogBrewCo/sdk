#!/usr/bin/env bash
set -Eeuo pipefail

# shellcheck source=ruby_smoke_package.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ruby_smoke_package.sh"
ruby_smoke_create_tmp_dir
ruby_smoke_prepare_package
source "$repo_root/scripts/native_verifier.sh"

find "$package_dir" -name '*.rb' -not -path '*/.bundle/*' -print0 | while IFS= read -r -d '' file; do
  ruby -w -c "$file" >/dev/null
done

(cd "$package_dir" && ruby tests/run.rb)
(cd "$package_dir" && ruby tests/server_api_key.rb)
(cd "$package_dir" && ruby tests/issue_diagnostics.rb)
(cd "$package_dir" && ruby tests/telemetry_context.rb)
(cd "$package_dir" && ruby tests/rails_integration.rb)
(cd "$package_dir" && ruby tests/request_source.rb)
test -f "$package_dir/tests/http_client_tracing_support.rb"
rdoc --quiet --op "$tmp_dir/rdoc" "$package_dir/lib/logbrew.rb" "$package_dir/lib/logbrew/automatic_delivery.rb" "$package_dir/lib/logbrew/http_client_tracing.rb" "$package_dir/lib/logbrew/issue_diagnostics.rb" "$package_dir/lib/logbrew/queue_carrier.rb" "$package_dir/lib/logbrew/rails.rb" "$package_dir/lib/logbrew/rails_integration.rb" "$package_dir/lib/logbrew/sidekiq.rb" "$package_dir/lib/logbrew/support_ticket.rb" "$package_dir/lib/logbrew/telemetry.rb" "$package_dir/lib/logbrew/telemetry_context.rb" "$package_dir/lib/logbrew/telemetry_resource.rb" "$package_dir/lib/logbrew/worker_lifecycle.rb"
for page in Client Logger RackMiddleware RailsErrorSubscriber RailsRailtie HttpTransport RecordingTransport \
  SdkError SupportTicketDraft WorkerLifecycle WorkerDeliveryFailure DeliveryHealth HttpClientTracing \
  IssueDiagnostics Telemetry TelemetryContext TelemetryResource NetHttpTracingClient; do
  test -f "$tmp_dir/rdoc/LogBrew/$page.html"
done
for page in Configuration Runtime RequestMiddleware ErrorReporter; do
  test -f "$tmp_dir/rdoc/LogBrew/Rails/$page.html"
done
test -f "$tmp_dir/rdoc/LogBrew/Sidekiq/Instrumentation.html"

test -f "$tmp_dir/logbrew-sdk-${package_version}.gem"
gem specification "$tmp_dir/logbrew-sdk-${package_version}.gem" --yaml > "$tmp_dir/spec.yaml"
grep -q '^name: logbrew-sdk$' "$tmp_dir/spec.yaml"
grep -q '^version: !ruby/object:Gem::Version$' "$tmp_dir/spec.yaml"
grep -Eq '^summary: "?LogBrew Ruby and Rails SDK for error tracking, logs, traces, and metrics"?$' "$tmp_dir/spec.yaml"

gem unpack "$tmp_dir/logbrew-sdk-${package_version}.gem" --target "$tmp_dir/unpacked" >/dev/null
unpacked_dir="$tmp_dir/unpacked/logbrew-sdk-${package_version}"
for path in README.md lib/logbrew{,-sdk}.rb \
  lib/logbrew/{version,rails,rails_integration,request_scope,bounded_event_queue,event_batcher,persistent_event_store,trace,support_ticket,worker_lifecycle,automatic_delivery,http_client_tracing,issue_diagnostics,queue_carrier,telemetry,telemetry_context,telemetry_context_value,telemetry_resource,faraday_tracing,sidekiq}.rb \
  examples/{readme_example,real_user_smoke,http_trace_correlation,issue_diagnostics,persistent_worker_delivery,automatic_delivery,sidekiq_tracing}.rb examples/Makefile; do
  test -f "$unpacked_dir/$path"
done
grep -q 'gem install logbrew-sdk' "$unpacked_dir/README.md"
grep -q 'LOGBREW_API_KEY.*not Rails aliases' "$unpacked_dir/README.md"
grep -q 'Rails Quick Start' "$unpacked_dir/README.md"
grep -q 'LOGBREW_SERVER_API_KEY' "$unpacked_dir/README.md"
grep -q 'LOGBREW_CAPTURE_RAILS_LOGS' "$unpacked_dir/README.md"
grep -q 'logbrew projects create rails-service' "$unpacked_dir/README.md"
grep -q 'logbrew doctor --project' "$unpacked_dir/README.md"
grep -q 'logbrew traces --project' "$unpacked_dir/README.md"
grep -q 'preview_json' "$unpacked_dir/README.md"
grep -q 'client.metric' "$unpacked_dir/README.md"
grep -q 'Metric' "$unpacked_dir/README.md"
grep -q 'LogBrew::HttpTransport' "$unpacked_dir/README.md"
grep -q 'Bounded Delivery' "$unpacked_dir/README.md"
grep -q 'max_queue_bytes' "$unpacked_dir/README.md"
grep -q 'max_batch_size' "$unpacked_dir/README.md"
grep -q 'max_batch_bytes' "$unpacked_dir/README.md"
grep -q 'response.batches' "$unpacked_dir/README.md"
grep -q 'on_event_dropped' "$unpacked_dir/README.md"
grep -q 'Net::HTTP' "$unpacked_dir/README.md"
grep -q 'LogBrew::Logger' "$unpacked_dir/README.md"
grep -q 'LogBrew::Trace.current' "$unpacked_dir/README.md"
grep -q 'HTTP Request Trace Correlation' "$unpacked_dir/README.md"
grep -q 'LogBrew::RackMiddleware' "$unpacked_dir/README.md"
grep -q 'Rack And Rails Middleware' "$unpacked_dir/README.md"
grep -q 'LogBrew::RailsErrorSubscriber' "$unpacked_dir/README.md"
grep -q 'Rails Error Subscriber' "$unpacked_dir/README.md"
grep -q 'Rails.error.subscribe' "$unpacked_dir/README.md"
grep -q 'Support Ticket Draft Diagnostics' "$unpacked_dir/README.md"
grep -q 'LogBrew::SupportTicketDraft.create' "$unpacked_dir/README.md"
grep -q 'logbrew support create' "$unpacked_dir/README.md"
grep -q 'copyable snippets' "$unpacked_dir/README.md"
grep -q 'Serialized Worker Lifecycle' "$unpacked_dir/README.md"
grep -q 'LogBrew::WorkerLifecycle.create' "$unpacked_dir/README.md"
grep -q 'inside each child process after' "$unpacked_dir/README.md"
grep -q 'Persistent Worker Delivery' "$unpacked_dir/README.md"
grep -q 'persistent_queue_path' "$unpacked_dir/README.md"
grep -q 'purge_pending_events' "$unpacked_dir/README.md"
grep -q 'at-least-once' "$unpacked_dir/README.md"
grep -q 'Automatic Delivery' "$unpacked_dir/README.md"
grep -q 'LogBrew::DeliveryHealth' "$unpacked_dir/README.md"
grep -q 'recover_automatic_delivery' "$unpacked_dir/README.md"
grep -q 'Outbound HTTP Tracing' "$unpacked_dir/README.md"
grep -q 'LogBrew::HttpClientTracing.wrap_net_http' "$unpacked_dir/README.md"
grep -q 'Typed Issue Diagnostics' "$unpacked_dir/README.md"
grep -q 'LogBrew::IssueDiagnostics.from_exception' "$unpacked_dir/README.md"
grep -q 'Shared Telemetry Context' "$unpacked_dir/README.md"
grep -q 'LogBrew::TelemetryContext' "$unpacked_dir/README.md"
grep -q 'LogBrew::Telemetry.with_context' "$unpacked_dir/README.md"
grep -q 'capture_runtime_context: false' "$unpacked_dir/README.md"
grep -q 'LogBrew::FaradayTracingMiddleware' "$unpacked_dir/README.md"
grep -q 'Sidekiq Tracing' "$unpacked_dir/README.md"
grep -q 'LogBrew::Sidekiq::Instrumentation.create' "$unpacked_dir/README.md"
grep -q 'config.on(:quiet)' "$unpacked_dir/README.md"

ruby -I "$unpacked_dir/lib" -e '
  require "logbrew-sdk"
  abort "package require shim did not load core" unless LogBrew::VERSION == ARGV.fetch(0)
  abort "package require shim loaded Rails unexpectedly" if defined?(::LogBrew::RailsRailtie)
  abort "package is missing telemetry context" unless LogBrew::TelemetryContext.respond_to?(:create)
  abort "package is missing telemetry resource" unless LogBrew::TelemetryResource.respond_to?(:create)
  abort "package is missing telemetry scope" unless LogBrew::Telemetry.respond_to?(:with_context)
' "$package_version"

ruby -I "$package_dir/lib" "$package_dir/examples/readme_example.rb" > "$tmp_dir/readme-example.stdout.json" 2> "$tmp_dir/readme-example.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/readme-example.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$repo_root/fixtures/valid-batch.json" "$tmp_dir/readme-example.stdout.json" >/dev/null
grep -q '"ok":true' "$tmp_dir/readme-example.stderr.json"
grep -q '"events":6' "$tmp_dir/readme-example.stderr.json"

ruby -I "$package_dir/lib" "$package_dir/examples/real_user_smoke.rb" > "$tmp_dir/real-user-smoke.stdout.json" 2> "$tmp_dir/real-user-smoke.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/real-user-smoke.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$repo_root/fixtures/valid-batch.json" "$tmp_dir/real-user-smoke.stdout.json" >/dev/null
grep -q '"retryAttempts":2' "$tmp_dir/real-user-smoke.stderr.json"
grep -q '"supportDraftRedacted":true' "$tmp_dir/real-user-smoke.stderr.json"
grep -q '"supportDraftTrace":"4bf92f3577b34da6a3ce929d0e0e4736"' "$tmp_dir/real-user-smoke.stderr.json"

ruby -I "$package_dir/lib" "$package_dir/examples/http_trace_correlation.rb" > "$tmp_dir/http-trace.stdout.json" 2> "$tmp_dir/http-trace.stderr.json"
python3 "$repo_root/scripts/check_ruby_http_trace_payload.py" "$tmp_dir/http-trace.stdout.json" "$tmp_dir/http-trace.stderr.json" >/dev/null

ruby -I "$package_dir/lib" "$package_dir/examples/issue_diagnostics.rb" > "$tmp_dir/issue-diagnostics.stdout.json" 2> "$tmp_dir/issue-diagnostics.stderr.json"
python3 "$repo_root/scripts/check_ruby_issue_diagnostics_payload.py" "$tmp_dir/issue-diagnostics.stdout.json" "$tmp_dir/issue-diagnostics.stderr.json" >/dev/null

LOGBREW_PERSISTENT_QUEUE_PATH="$tmp_dir/persistent-example-queue" \
  ruby -I "$package_dir/lib" "$package_dir/examples/persistent_worker_delivery.rb" > "$tmp_dir/persistent-example.json"
grep -q '"ok":true' "$tmp_dir/persistent-example.json"
grep -q '"batches":1' "$tmp_dir/persistent-example.json"
test -f "$tmp_dir/persistent-example-queue/.ack"
test -f "$tmp_dir/persistent-example-queue/.lock"
test -z "$(find "$tmp_dir/persistent-example-queue" -name '*.event' -print -quit)"

LOGBREW_SERVER_API_KEY="package-example-key" \
  ruby -I "$package_dir/lib" "$package_dir/examples/automatic_delivery.rb" > "$tmp_dir/automatic-example.json"
grep -q '"ok":true' "$tmp_dir/automatic-example.json"
grep -q '"state":"closed"' "$tmp_dir/automatic-example.json"
grep -q '"sentBodies":1' "$tmp_dir/automatic-example.json"

make -C "$package_dir/examples" > "$tmp_dir/examples-help.txt"
grep -qx 'run-readme-example -> make run-readme-example' "$tmp_dir/examples-help.txt"
grep -qx 'run (real-user-smoke) -> make run' "$tmp_dir/examples-help.txt"
grep -qx 'run-real-user-smoke -> make run-real-user-smoke' "$tmp_dir/examples-help.txt"
grep -qx 'run-first-useful-telemetry -> make run-first-useful-telemetry' "$tmp_dir/examples-help.txt"
grep -qx 'run-issue-diagnostics -> make run-issue-diagnostics' "$tmp_dir/examples-help.txt"
grep -qx 'run-http-trace-correlation -> make run-http-trace-correlation' "$tmp_dir/examples-help.txt"
grep -qx 'run-persistent-worker-delivery -> make run-persistent-worker-delivery' "$tmp_dir/examples-help.txt"
grep -qx 'run-automatic-delivery -> make run-automatic-delivery' "$tmp_dir/examples-help.txt"
grep -qx 'run-sidekiq-tracing -> make run-sidekiq-tracing' "$tmp_dir/examples-help.txt"

bash "$repo_root/scripts/real_user_ruby_sidekiq_smoke.sh" | tee "$tmp_dir/sidekiq-smoke.out"
grep -Eq '^ruby Sidekiq installed smoke ok version=[^ ]+ sidekiq=8\.1\.6 sha256:[0-9a-f]{64} requests=1 spans=5 issues=1$' "$tmp_dir/sidekiq-smoke.out"

bash "$repo_root/scripts/real_user_ruby_rails_smoke.sh" | tee "$tmp_dir/rails-smoke.out"
grep -Eq '^ruby Rails installed smoke ok version=[^ ]+ rails=8\.1\.3\.1 sha256:[0-9a-f]{64} requests=3 operations=3 jobs=4 outbound=1 app_logs=1 issues=3 environments=1$' "$tmp_dir/rails-smoke.out"

echo "ruby package checks passed"
