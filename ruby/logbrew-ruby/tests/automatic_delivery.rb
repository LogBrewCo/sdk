# frozen_string_literal: true

require "digest"
require "json"
require "socket"
require "tmpdir"
require_relative "../lib/logbrew"
require_relative "blocking_transport"
require_relative "test_helpers"
include SdkTestHelpers

def wait_for_automatic(message, timeout: 3)
  deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + timeout
  until yield
    raise message if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline

    sleep(0.005)
  end
end

def automatic_ids(body)
  JSON.parse(body).fetch("events").map { |event| event.fetch("id") }
end

def automatic_log(client, id, message = "automatic event")
  client.log(id, "2026-07-18T10:00:00Z", message: message, level: "info")
end

def automatic_client(transport:, **options)
  LogBrew::Client.create_automatic(
    api_key: "LOGBREW_API_KEY",
    sdk_name: "logbrew-ruby-automatic",
    sdk_version: "0.1.0",
    transport: transport,
    max_retries: 0,
    flush_interval: 0.05,
    flush_threshold: 2,
    retry_base_delay: 0.02,
    retry_max_delay: 0.02,
    **options
  )
end

class AutomaticScriptedTransport
  attr_reader :sent_bodies

  def initialize(statuses = [202], &before_response)
    @statuses = statuses.dup
    @before_response = before_response
    @sent_bodies = []
    @mutex = Mutex.new
  end

  def send(_api_key, body)
    index = nil
    status = @mutex.synchronize do
      @sent_bodies << body
      index = @sent_bodies.length - 1
      @statuses.empty? ? 202 : @statuses.shift
    end
    @before_response&.call(index, body)
    raise status if status.is_a?(LogBrew::TransportError)
    return status if status.is_a?(LogBrew::TransportResponse)

    LogBrew::TransportResponse.new(status, 1)
  end
end

automatic_tests = 0

manual = LogBrew::Client.create(
  api_key: "LOGBREW_API_KEY",
  sdk_name: "logbrew-ruby-manual",
  sdk_version: "0.1.0"
)
manual_health = manual.delivery_health
assert(manual_health.state == "manual", "manual clients must keep manual delivery")
assert(manual_health.to_h.fetch("state") == "manual", "manual health must be JSON serializable")
transport = AutomaticScriptedTransport.new
lazy_client = automatic_client(transport: transport, flush_interval: 60)
assert(lazy_client.delivery_health.state == "idle", "automatic clients must start without a worker")
assert(
  Thread.list.none? { |thread| thread.name == "logbrew-delivery" },
  "automatic delivery must create its worker lazily"
)
lazy_client.stop_automatic_delivery
automatic_tests += 1

thread_singleton = Thread.singleton_class
original_thread_new = Thread.method(:new)
thread_singleton.send(:define_method, :new) do |*_arguments, &_block|
  raise ThreadError, "private scheduler allocation detail"
end
begin
  transport = AutomaticScriptedTransport.new
  unavailable_worker_client = automatic_client(transport: transport, flush_interval: 60)
  automatic_log(unavailable_worker_client, "evt_worker_unavailable")
  unavailable_health = unavailable_worker_client.delivery_health
  assert(unavailable_worker_client.pending_events == 1, "scheduler failure must retain queued work")
  assert(transport.sent_bodies.empty?, "scheduler failure must not create another delivery path")
  assert(unavailable_health.state == "stopped", "scheduler failure must stop automatic delivery")
  assert(unavailable_health.last_outcome == "terminal_failure", "scheduler failure outcome changed")
  assert(unavailable_health.pause_reason == "nonretryable", "scheduler failure reason changed")
  assert(
    !JSON.generate(unavailable_health.to_h).include?("private scheduler allocation detail"),
    "scheduler failure leaked exception text"
  )
ensure
  thread_singleton.send(:define_method, :new, original_thread_new)
end
unavailable_worker_client.stop_automatic_delivery
automatic_tests += 1

empty_shutdown_client = automatic_client(transport: AutomaticScriptedTransport.new, flush_interval: 60)
empty_shutdown_response = empty_shutdown_client.shutdown
empty_shutdown_health = empty_shutdown_client.delivery_health
assert(empty_shutdown_response.status_code == 204, "empty shutdown response changed")
assert(empty_shutdown_health.state == "closed", "empty shutdown must close delivery")
assert(empty_shutdown_health.last_outcome == "empty", "empty shutdown must not report accepted work")
assert(empty_shutdown_health.successful_flushes.zero?, "empty shutdown must not count a successful batch")
automatic_tests += 1

transport = AutomaticScriptedTransport.new
threshold_client = automatic_client(transport: transport, flush_interval: 60)
automatic_log(threshold_client, "evt_threshold_1")
sleep(0.02)
assert(transport.sent_bodies.empty?, "a partial queue must wait for its interval")
automatic_log(threshold_client, "evt_threshold_2")
wait_for_automatic("threshold delivery did not run") { transport.sent_bodies.length == 1 }
assert(
  automatic_ids(transport.sent_bodies.fetch(0)) == %w[evt_threshold_1 evt_threshold_2],
  "threshold delivery must preserve queue order"
)
threshold_client.shutdown
automatic_tests += 1

transport = AutomaticScriptedTransport.new
interval_client = automatic_client(transport: transport, flush_interval: 0.03, flush_threshold: 10)
started_at = Process.clock_gettime(Process::CLOCK_MONOTONIC)
automatic_log(interval_client, "evt_interval")
wait_for_automatic("interval delivery did not run") { transport.sent_bodies.length == 1 }
elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - started_at
assert(elapsed >= 0.02, "interval delivery must not hot-loop")
assert(automatic_ids(transport.sent_bodies.fetch(0)) == ["evt_interval"], "interval delivery lost work")
interval_client.shutdown
automatic_tests += 1

attempt_times = []
transport = AutomaticScriptedTransport.new([503, 202, 202]) do |_index, _body|
  attempt_times << Process.clock_gettime(Process::CLOCK_MONOTONIC)
end
backoff_client = automatic_client(
  transport: transport,
  flush_interval: 0.005,
  flush_threshold: 1,
  retry_base_delay: 0.1,
  retry_max_delay: 0.1
)
automatic_log(backoff_client, "evt_backoff_original")
wait_for_automatic("backoff failure did not run") { transport.sent_bodies.length == 1 }
automatic_log(backoff_client, "evt_backoff_later")
sleep(0.03)
assert(transport.sent_bodies.length == 1, "later capture must not bypass retry backoff")
wait_for_automatic("bounded backoff retry did not drain") { transport.sent_bodies.length == 3 }
assert(attempt_times[1] - attempt_times[0] >= 0.045, "equal-jitter retry ran before its safety floor")
assert(transport.sent_bodies[0] == transport.sent_bodies[1], "retry body must be byte-identical")
assert(
  transport.sent_bodies.map { |body| automatic_ids(body) } == [
    ["evt_backoff_original"],
    ["evt_backoff_original"],
    ["evt_backoff_later"]
  ],
  "later capture must remain behind the failed prefix"
)
assert(backoff_client.delivery_health.last_outcome == "accepted", "retry success must update health")
assert(backoff_client.delivery_health.retry_delay_ms.zero?, "accepted retry must clear health delay")
backoff_client.shutdown
automatic_tests += 1

terminal_entered = Queue.new
terminal_release = Queue.new
transport = AutomaticScriptedTransport.new([401, 202, 202]) do |index, _body|
  next unless index.zero?

  terminal_entered << true
  terminal_release.pop
end
stale_terminal_client = automatic_client(
  transport: transport,
  flush_threshold: 2,
  flush_interval: 60,
  retry_max_delay: 30
)
automatic_log(stale_terminal_client, "evt_terminal_inflight")
automatic_log(stale_terminal_client, "evt_terminal_inflight_2")
terminal_entered.pop
automatic_log(stale_terminal_client, "evt_terminal_during_io")
terminal_release << true
wait_for_automatic("in-flight terminal response did not pause") do
  stale_terminal_client.delivery_health.state == "paused"
end
assert(transport.sent_bodies.length == 1, "stale wake must not bypass a terminal pause")
stale_terminal_client.recover_automatic_delivery
sleep(0.03)
assert(stale_terminal_client.delivery_health.last_outcome == "accepted", "stale wake overwrote recovery health")
assert(stale_terminal_client.pending_events.zero?, "explicit recovery did not drain later capture")
recovery_request_count = transport.sent_bodies.length
automatic_log(stale_terminal_client, "evt_terminal_after_recovery_1")
sleep(0.03)
assert(
  transport.sent_bodies.length == recovery_request_count,
  "successful recovery must clear the stale in-flight wake"
)
automatic_log(stale_terminal_client, "evt_terminal_after_recovery_2")
wait_for_automatic("threshold delivery after terminal recovery did not run") do
  transport.sent_bodies.length == recovery_request_count + 1
end
assert(
  automatic_ids(transport.sent_bodies.last) == %w[
    evt_terminal_after_recovery_1 evt_terminal_after_recovery_2
  ],
  "post-recovery threshold delivery must preserve order"
)
stale_terminal_client.shutdown
automatic_tests += 1

transport = BlockingTransport.new(block_requests: 1)
coalesced_client = automatic_client(transport: transport, flush_threshold: 1, flush_interval: 60)
automatic_log(coalesced_client, "evt_inflight")
transport.wait_until_entered
automatic_log(coalesced_client, "evt_later_1")
automatic_log(coalesced_client, "evt_later_2")
transport.release
wait_for_automatic("coalesced delivery did not drain") { transport.sent_bodies.length == 2 }
assert(
  transport.sent_bodies.map { |body| automatic_ids(body) } == [
    ["evt_inflight"],
    %w[evt_later_1 evt_later_2]
  ],
  "duplicate wakeups must coalesce without clearing later work"
)
coalesced_client.shutdown
automatic_tests += 1

{
  401 => "authentication",
  429 => "quota",
  400 => "validation"
}.each do |status, reason|
  transport = AutomaticScriptedTransport.new([status, 202, 202])
  client = automatic_client(transport: transport, flush_threshold: 1, retry_max_delay: 30)
  automatic_log(client, "evt_terminal_#{status}")
  wait_for_automatic("terminal response did not pause") { client.delivery_health.state == "paused" }
  automatic_log(client, "evt_terminal_later_#{status}")
  sleep(0.05)
  assert(transport.sent_bodies.length == 1, "paused delivery must not send newer work")
  assert(client.delivery_health.pause_reason == reason, "terminal pause reason changed")
  client.recover_automatic_delivery
  assert(client.delivery_health.state == "idle", "explicit recovery must resume automatic delivery")
  automatic_log(client, "evt_terminal_recovered_#{status}")
  wait_for_automatic("recovered automatic delivery did not run") { transport.sent_bodies.length == 4 }
  client.shutdown
end
automatic_tests += 1

transport = AutomaticScriptedTransport.new([403, 202, 202])
probe_client = automatic_client(transport: transport, flush_threshold: 1, flush_interval: 60, retry_max_delay: 0.2)
automatic_log(probe_client, "evt_forbidden_probe")
wait_for_automatic("403 did not pause") { probe_client.delivery_health.state == "paused" }
paused_health = probe_client.delivery_health
automatic_log(probe_client, "evt_forbidden_probe_later")
wait_for_automatic("a 403 pause did not probe on its own") { probe_client.pending_events.zero? }
assert(paused_health.pause_reason == "authentication", "403 pause reason changed")
assert(paused_health.retry_delay_ms.between?(100, 200), "a pause must report its next probe delay")
assert(
  transport.sent_bodies.map { |body| automatic_ids(body) } == [
    ["evt_forbidden_probe"], ["evt_forbidden_probe"], ["evt_forbidden_probe_later"]
  ],
  "the probe must resend the paused batch, and pause captures must wait for it"
)
assert(transport.sent_bodies[0] == transport.sent_bodies[1], "probe body must be byte-identical")
resumed_health = probe_client.delivery_health
assert(resumed_health.state == "idle", "an accepted probe must resume automatic delivery")
assert(resumed_health.pause_reason.nil?, "an accepted probe must clear the pause reason")
probe_client.shutdown
automatic_tests += 1

transport = AutomaticScriptedTransport.new([503, 503, 503, 202])
outage_client = automatic_client(transport: transport, flush_threshold: 1, max_retries: 2, retry_max_delay: 0.2)
automatic_log(outage_client, "evt_outage")
wait_for_automatic("an outage that used up its retries did not resume") { outage_client.pending_events.zero? }
assert(transport.sent_bodies.length == 4, "an outage must send one more request after its retries")
assert(outage_client.delivery_health.state == "idle", "outage recovery must resume automatic delivery")
outage_client.shutdown
automatic_tests += 1

storage_error = LogBrew::SdkError.new("persistent_queue_error", "persistent queue could not acknowledge events")
transport = AutomaticScriptedTransport.new { |index, _body| raise storage_error if index.zero? }
storage_client = automatic_client(transport: transport, flush_threshold: 1, retry_max_delay: 0.05)
automatic_log(storage_client, "evt_storage_pause")
wait_for_automatic("a storage failure did not pause") { storage_client.delivery_health.state == "paused" }
sleep(0.15)
assert(transport.sent_bodies.length == 1, "a storage pause must wait for explicit recovery")
assert(storage_client.delivery_health.retry_delay_ms.zero?, "a storage pause must not report a probe")
storage_client.recover_automatic_delivery
assert(storage_client.pending_events.zero?, "storage pause recovery did not send")
storage_client.shutdown
automatic_tests += 1

probe_delay = LogBrew.const_get(:AutomaticDelivery).method(:pause_probe_delay)
assert(probe_delay.call(30.0, 1, 1.0) == 30.0, "the first probe must wait up to retry_max_delay")
assert(probe_delay.call(30.0, 1, 0.0) == 15.0, "probe jitter must keep half the ceiling")
assert(probe_delay.call(30.0, 3, 1.0) == 120.0, "each failed probe must double the wait")
assert(probe_delay.call(30.0, 9, 1.0) == 300.0, "probe waits must stop at 5 minutes")
assert(probe_delay.call(30.0, (2**63) - 1, 1.0) == 300.0, "a large failure count must not overflow")
assert(probe_delay.call(600.0, 4, 1.0) == 600.0, "a longer retry_max_delay must cap the probe wait")
automatic_tests += 1

transport = BlockingTransport.new(block_requests: 1)
serialized_client = automatic_client(transport: transport, flush_threshold: 1, flush_interval: 60)
automatic_log(serialized_client, "evt_serialized")
transport.wait_until_entered
manual_transport = AutomaticScriptedTransport.new
manual_result = Queue.new
manual_thread = Thread.new do
  manual_result << serialized_client.flush(manual_transport)
end
sleep(0.02)
assert(manual_thread.alive?, "manual flush must serialize behind automatic delivery")
transport.release
manual_thread.join
assert(manual_result.pop.status_code == 204, "serialized manual flush must observe the accepted prefix")
assert(manual_transport.sent_bodies.empty?, "serialized manual flush must not duplicate accepted work")
serialized_client.shutdown
automatic_tests += 1

owned_transport = AutomaticScriptedTransport.new
stale_manual_client = automatic_client(
  transport: owned_transport,
  flush_threshold: 100,
  flush_interval: 60
)
automatic_log(stale_manual_client, "evt_manual_before_stop")
manual_race_transport = BlockingTransport.new(block_requests: 1)
manual_race_result = Queue.new
manual_race_thread = Thread.new do
  manual_race_result << stale_manual_client.flush(manual_race_transport)
end
manual_race_transport.wait_until_entered
stale_manual_client.stop_automatic_delivery
assert(stale_manual_client.delivery_health.state == "stopped", "explicit stop did not stop delivery")
manual_race_transport.release
manual_race_thread.join
assert(manual_race_result.pop.status_code == 202, "in-flight manual flush response changed")
assert(
  stale_manual_client.delivery_health.state == "stopped",
  "stale manual completion must not overwrite explicit stop"
)
assert(owned_transport.sent_bodies.empty?, "explicit stop must not create a replacement send")
automatic_tests += 1

transport = BlockingTransport.new(block_requests: 1)
shutdown_client = automatic_client(transport: transport, flush_threshold: 1, flush_interval: 60)
automatic_log(shutdown_client, "evt_shutdown")
transport.wait_until_entered
shutdown_result = Queue.new
shutdown_thread = Thread.new do
  begin
    shutdown_result << shutdown_client.shutdown
  rescue StandardError => error
    shutdown_result << error
  end
end
sleep(0.02)
assert(shutdown_thread.alive?, "shutdown must wait for the in-flight automatic flush")
begin
  shutdown_client.shutdown
  raise "overlapping shutdown must fail"
rescue LogBrew::SdkError => error
  assert(error.code == "shutdown_error", "overlapping shutdown classification changed")
end
transport.release
shutdown_thread.join
assert(shutdown_result.pop.is_a?(LogBrew::TransportResponse), "shutdown must preserve the response")
assert(shutdown_client.delivery_health.state == "closed", "shutdown must close health")
begin
  automatic_log(shutdown_client, "evt_after_shutdown")
  raise "post-shutdown capture must fail"
rescue LogBrew::SdkError => error
  assert(error.code == "shutdown_error", "post-shutdown capture classification changed")
end
assert(
  Thread.list.none? { |thread| thread.name == "logbrew-delivery" && thread.alive? },
  "shutdown must terminate the automatic worker"
)
automatic_tests += 1

transport = AutomaticScriptedTransport.new([500, 202])
failed_shutdown_client = automatic_client(transport: transport, flush_interval: 0.02, flush_threshold: 100)
automatic_log(failed_shutdown_client, "evt_failed_shutdown")
begin
  failed_shutdown_client.shutdown
  raise "failed shutdown must raise"
rescue LogBrew::SdkError => error
  assert(error.code == "transport_error", "failed shutdown must preserve transport classification")
end
wait_for_automatic("failed shutdown did not recover automatic delivery") do
  transport.sent_bodies.length == 2 && failed_shutdown_client.pending_events.zero?
end
assert(transport.sent_bodies[0] == transport.sent_bodies[1], "failed shutdown retry bytes changed")
failed_shutdown_client.shutdown
automatic_tests += 1

transport = AutomaticScriptedTransport.new([401, 202])
terminal_shutdown_client = automatic_client(transport: transport, flush_interval: 0.01, flush_threshold: 100)
automatic_log(terminal_shutdown_client, "evt_terminal_shutdown")
begin
  terminal_shutdown_client.shutdown
  raise "terminal shutdown must raise"
rescue LogBrew::SdkError => error
  assert(error.code == "unauthenticated", "terminal shutdown classification changed")
end
terminal_shutdown_health = terminal_shutdown_client.delivery_health
assert(terminal_shutdown_health.state == "paused", "terminal shutdown must reopen paused")
assert(terminal_shutdown_health.pause_reason == "authentication", "terminal shutdown pause reason changed")
sleep(0.03)
assert(transport.sent_bodies.length == 1, "terminal shutdown must not schedule an automatic retry")
terminal_shutdown_client.recover_automatic_delivery
terminal_shutdown_client.shutdown
automatic_tests += 1

transport = AutomaticScriptedTransport.new([401])
lifecycle_client = automatic_client(transport: transport, flush_threshold: 1, flush_interval: 60, retry_max_delay: 60)
automatic_log(lifecycle_client, "evt_lifecycle")
wait_for_automatic("401 did not pause") { lifecycle_client.delivery_health.state == "paused" }
paused_health = lifecycle_client.delivery_health
assert(paused_health.pause_reason == "authentication", "pause reason changed")
assert(paused_health.retry_delay_ms.positive?, "a pause must report its probe delay")
2.times { lifecycle_client.stop_automatic_delivery }
stopped_health = lifecycle_client.delivery_health
assert(
  [stopped_health.state, stopped_health.pause_reason, stopped_health.retry_delay_ms, stopped_health.last_outcome] ==
    ["stopped", "authentication", 0, "stopped"],
  "stopping a paused delivery must keep its reason and drop its probe"
)
assert(lifecycle_client.flush.status_code == 202, "manual flush after stop must deliver queued work")
assert(lifecycle_client.delivery_health.state == "stopped", "manual flush must not restart stopped delivery")
assert(lifecycle_client.shutdown.status_code == 204, "shutdown after the manual flush has nothing left")
expect_sdk_error("shutdown_error", "already shutting down") { lifecycle_client.shutdown }
lifecycle_client.stop_automatic_delivery
closed_health = lifecycle_client.delivery_health
assert(
  [closed_health.state, closed_health.pause_reason, closed_health.retry_delay_ms, closed_health.last_outcome] ==
    ["closed", nil, 0, "empty"],

  "closed delivery must stay closed and clear the pause"
)
assert(transport.sent_bodies.length == 2, "stop and repeated shutdown must not send again")
automatic_tests += 1

transport = AutomaticScriptedTransport.new([503])
purged_retry_client = automatic_client(
  transport: transport,
  flush_threshold: 1,
  flush_interval: 60,
  retry_base_delay: 30,
  retry_max_delay: 60
)
automatic_log(purged_retry_client, "evt_purged_retry")
wait_for_automatic("503 did not start a retry wait") { purged_retry_client.delivery_health.state == "retrying" }
assert(purged_retry_client.purge_pending_events == 1, "purge must discard the retried event")
assert(purged_retry_client.delivery_health.state == "idle", "a purged retry wait must end")
automatic_log(purged_retry_client, "evt_after_purge")
wait_for_automatic("capture after a purged retry wait was not delivered") { transport.sent_bodies.length == 2 }
assert(automatic_ids(transport.sent_bodies.fetch(1)) == ["evt_after_purge"], "purged retry wait resent old work")
purged_retry_client.shutdown
automatic_tests += 1


if Process.respond_to?(:fork)
  transport = AutomaticScriptedTransport.new
  fork_client = automatic_client(transport: transport, flush_interval: 60, flush_threshold: 2)
  reader, writer = IO.pipe
  child_pid = fork do
    reader.close
    codes = []
    [
      -> { automatic_log(fork_client, "evt_inherited_child") },
      -> { fork_client.flush },
      -> { fork_client.stop_automatic_delivery },
      -> { fork_client.purge_pending_events },
      -> { fork_client.shutdown }
    ].each do |operation|
      begin
        operation.call
        codes << "missing_error"
      rescue LogBrew::SdkError => error
        codes << error.code
      end
    end
    writer.write(JSON.generate(codes))
    writer.close
    exit! 0
  end
  writer.close
  child_codes = JSON.parse(reader.read)
  reader.close
  _, child_status = Process.wait2(child_pid)
  assert(child_status.success?, "fork ownership child failed")
  assert(
    child_codes == %w[
      process_ownership_error process_ownership_error process_ownership_error
      process_ownership_error process_ownership_error
    ],
    "inherited automatic clients must fail closed in the child"
  )
  automatic_log(fork_client, "evt_parent_1")
  automatic_log(fork_client, "evt_parent_2")
  wait_for_automatic("parent automatic owner stopped after fork") { transport.sent_bodies.length == 1 }
  assert(
    automatic_ids(transport.sent_bodies.fetch(0)) == %w[evt_parent_1 evt_parent_2],
    "parent owner must remain deterministic after fork"
  )
  fork_client.shutdown
  automatic_tests += 1
end

if Process.respond_to?(:fork)
  Dir.mktmpdir("logbrew-ruby-automatic-") do |directory|
    queue_path = File.join(directory, "queue")
    reader, writer = IO.pipe
    seed_pid = fork do
      reader.close
      client = automatic_client(
        transport: AutomaticScriptedTransport.new,
        persistent_queue_path: queue_path,
        flush_interval: 60,
        flush_threshold: 100
      )
      automatic_log(client, "evt_persisted_1")
      automatic_log(client, "evt_persisted_2")
      writer.write(Digest::SHA256.hexdigest(client.preview_json))
      writer.close
      exit! 0
    end
    writer.close
    preview_digest = reader.read
    reader.close
    _, seed_status = Process.wait2(seed_pid)
    assert(seed_status.success?, "persistent seed process failed")

    transport = AutomaticScriptedTransport.new
    recovered = automatic_client(
      transport: transport,
      persistent_queue_path: queue_path,
      flush_interval: 60,
      flush_threshold: 100
    )
    assert(recovered.delivery_health.queued_events == 2, "health must include hydrated queue work")
    wait_for_automatic("hydrated queue was not delivered automatically") { transport.sent_bodies.length == 1 }
    assert(
      Digest::SHA256.hexdigest(JSON.pretty_generate(JSON.parse(transport.sent_bodies.fetch(0)))) == preview_digest,
      "persistent recovery bytes must match the pre-exit preview"
    )
    assert(automatic_ids(transport.sent_bodies.fetch(0)) == %w[evt_persisted_1 evt_persisted_2], "restart order changed")
    recovered.shutdown
  end
  automatic_tests += 1
end

transport = AutomaticScriptedTransport.new([401])
privacy_client = automatic_client(transport: transport, flush_threshold: 1)
automatic_log(privacy_client, "evt_health_sentinel_7f3c", "health-payload-sentinel-7f3c")
wait_for_automatic("privacy client did not pause") { privacy_client.delivery_health.state == "paused" }
health = privacy_client.delivery_health
health_json = JSON.generate(health.to_h)
assert(health.frozen?, "health snapshot must be immutable")
assert(
  health.to_h.keys.sort == %w[
    consecutive_failures dropped_events failed_flushes in_flight last_outcome
    pause_reason queued_bytes queued_events retry_delay_ms state successful_flushes
  ],
  "health schema must stay fixed"
)
%w[LOGBREW_API_KEY evt_health_sentinel_7f3c health-payload-sentinel-7f3c].each do |unsafe|
  assert(!health_json.downcase.include?(unsafe.downcase), "health leaked #{unsafe}")
end
privacy_client.stop_automatic_delivery
automatic_tests += 1

def default_interval_client(transport)
  LogBrew::Client.create_automatic(
    api_key: "LOGBREW_API_KEY",
    sdk_name: "logbrew-ruby-automatic",
    sdk_version: "0.1.0",
    transport: transport
  )
end

burst_transport = AutomaticScriptedTransport.new
burst_client = default_interval_client(burst_transport)
burst_started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
20.times { |index| automatic_log(burst_client, format("evt_burst_%03d", index)) }
wait_for_automatic("burst must be delivered within 1.5 s", timeout: 1.5) { !burst_transport.sent_bodies.empty? }
burst_elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - burst_started
assert(burst_elapsed >= 0.9, "first event must wait for its batch window")
assert(automatic_ids(burst_transport.sent_bodies.first).length == 20, "burst must go out as one request")
burst_client.stop_automatic_delivery
automatic_tests += 1

# Serves scripted 429 responses with Retry-After headers and JSON bodies, then 202.
class RateLimitIntake
  attr_reader :endpoint

  def initialize(responses)
    @responses = responses.dup
    @server = TCPServer.new("127.0.0.1", 0)
    @endpoint = "http://127.0.0.1:#{@server.addr[1]}/v1/events"
    @thread = Thread.new { serve_all }
  end

  def close
    @server.close
    @thread.join(2)
  end

  private

  def serve_all
    loop { serve(@server.accept) }
  rescue IOError, Errno::EBADF
    nil
  end

  def serve(socket)
    length = 0
    while (line = socket.gets) && line != "\r\n"
      length = line.split(":", 2)[1].to_i if line.downcase.start_with?("content-length:")
    end
    socket.read(length)
    status, retry_after, body = @responses.shift || [202, nil, ""]
    head = "HTTP/1.1 #{status} Status\r\nContent-Length: #{body.bytesize}\r\nConnection: close\r\n"
    head += "Retry-After: #{retry_after}\r\n" unless retry_after.nil?
    socket.write("#{head}\r\n#{body}")
  rescue Errno::EPIPE, Errno::ECONNRESET
    nil
  ensure
    socket.close
  end
end

def rate_limit_response(retry_after: nil, code: nil)
  LogBrew::TransportResponse.new(429, 1, retry_after: retry_after, code: code)
end

transport = AutomaticScriptedTransport.new([rate_limit_response(retry_after: 1), 202, 202])
rate_limited_client = automatic_client(transport: transport, flush_threshold: 1, flush_interval: 60)
automatic_log(rate_limited_client, "evt_rate_limited")
wait_for_automatic("Retry-After did not schedule a wait") { rate_limited_client.delivery_health.state == "retrying" }
first_send_seen = Process.clock_gettime(Process::CLOCK_MONOTONIC)
rate_limited_health = rate_limited_client.delivery_health
assert(rate_limited_health.pause_reason.nil?, "Retry-After wait must not pause")
assert(rate_limited_health.last_outcome == "retryable_failure", "Retry-After wait outcome changed")
assert(rate_limited_health.retry_delay_ms.between?(1000, 1100), "Retry-After wait delay out of range")
automatic_log(rate_limited_client, "evt_rate_limited_later")
sleep(0.5)
assert(transport.sent_bodies.length == 1, "capture must not cut the rate limit wait short")
wait_for_automatic("rate limit wait did not resume on its own") { transport.sent_bodies.length >= 2 }
assert(Process.clock_gettime(Process::CLOCK_MONOTONIC) - first_send_seen >= 0.9, "Retry-After wait was not honored")
assert(transport.sent_bodies[0] == transport.sent_bodies[1], "rate limited batch must be resent unchanged")
wait_for_automatic("rate limit wait did not drain") { rate_limited_client.pending_events.zero? }
assert(transport.sent_bodies.last.include?("evt_rate_limited_later"), "later capture was not retained")
rate_limited_client.shutdown
automatic_tests += 1

transport = AutomaticScriptedTransport.new([rate_limit_response(code: "rate_limited"), 202])
code_client = automatic_client(transport: transport, flush_threshold: 1, flush_interval: 60)
automatic_log(code_client, "evt_rate_limited_code")
wait_for_automatic("rate_limited did not schedule a wait") { code_client.delivery_health.state == "retrying" }
assert(code_client.delivery_health.retry_delay_ms.between?(1000, 1100), "rate_limited backoff must be raised to 1 s")
assert(transport.sent_bodies.length == 1, "rate_limited must not retry in the same send")
code_client.stop_automatic_delivery
flush_client = automatic_client(transport: AutomaticScriptedTransport.new, flush_threshold: 10, flush_interval: 60)
automatic_log(flush_client, "evt_rate_limited_flush")
expect_sdk_error("transport_error") do
  flush_client.flush(AutomaticScriptedTransport.new([rate_limit_response(code: "rate_limited")]))
end
assert(flush_client.delivery_health.state == "retrying", "rate_limited flush must schedule a timed wait")
flush_client.stop_automatic_delivery
automatic_tests += 1

transport = AutomaticScriptedTransport.new([rate_limit_response(retry_after: 1, code: "usage_limit_exceeded"), 202])
usage_client = automatic_client(transport: transport, flush_threshold: 1, flush_interval: 60, retry_max_delay: 30)
automatic_log(usage_client, "evt_usage_limit")
wait_for_automatic("usage_limit_exceeded did not pause") { usage_client.delivery_health.state == "paused" }
assert(usage_client.delivery_health.pause_reason == "quota", "usage_limit_exceeded pause reason changed")
sleep(1.3)
assert(transport.sent_bodies.length == 1, "usage_limit_exceeded must not follow Retry-After")
usage_client.recover_automatic_delivery
assert(usage_client.pending_events.zero?, "usage limit recovery did not send")
usage_client.shutdown
automatic_tests += 1

[[0, 1000, 1100], [7200, 3_600_000, 3_600_000]].each do |retry_after, minimum, maximum|
  bounds_client = automatic_client(
    transport: AutomaticScriptedTransport.new([rate_limit_response(retry_after: retry_after)]),
    flush_threshold: 1,
    flush_interval: 60
  )
  automatic_log(bounds_client, "evt_rate_limit_bounds")
  wait_for_automatic("bounded Retry-After did not wait") { bounds_client.delivery_health.state == "retrying" }
  assert(
    bounds_client.delivery_health.retry_delay_ms.between?(minimum, maximum),
    "Retry-After #{retry_after} must be kept between 1 s and 1 h"
  )
  bounds_client.stop_automatic_delivery
end
automatic_tests += 1

intake = RateLimitIntake.new(
  [
    [429, (Time.now + 300).httpdate, '{"detail":{"items":[1,true,null,"x"]},"code":"rate_limited"}'],
    [429, "Tue, 02 Jun 2026 09:59:00 GMT", ""],
    [429, "7200", '{"code":"usage_limit_exceeded"}'],
    [429, nil, %({"code":"rate_limited","pad":"#{"x" * 5000}"})],
    [429, "soon", "code=rate_limited"],
    [503, nil, '{"code":"rate_limited"}']
  ]
)
http_transport = LogBrew::HttpTransport.new(endpoint: intake.endpoint, timeout: 5)
dated, past, seconds, oversized, unreadable, server_error = Array.new(6) { http_transport.send("LOGBREW_API_KEY", "{}") }
intake.close
assert(dated.retry_after > 240 && dated.code == "rate_limited", "GMT Retry-After or bounded code was not read")
assert(past.retry_after.zero? && past.code.nil?, "past Retry-After date must count as zero")
assert(seconds.retry_after == 3600 && seconds.code == "usage_limit_exceeded", "delta-seconds Retry-After was not read")
assert(oversized.retry_after.nil? && oversized.code.nil?, "a body over 4 KiB must not be read")
assert(unreadable.retry_after.nil? && unreadable.code.nil?, "unreadable Retry-After or body was accepted")
assert(server_error.status_code == 503 && server_error.code.nil?, "a non-429 body must not be read")
automatic_tests += 1

puts "ruby automatic delivery tests ok (#{automatic_tests} tests)"
