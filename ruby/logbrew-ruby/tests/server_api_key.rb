# frozen_string_literal: true

require_relative "../lib/logbrew"
require_relative "local_http_intake"
require_relative "test_helpers"
include SdkTestHelpers

def with_server_api_key(value)
  previous = ENV.fetch("LOGBREW_SERVER_API_KEY", nil)
  ENV["LOGBREW_SERVER_API_KEY"] = value
  yield
ensure
  ENV["LOGBREW_SERVER_API_KEY"] = previous
end

def sent_authorizations(server_api_key, **options)
  client = with_server_api_key(server_api_key) do
    LogBrew::Client.create(sdk_name: "logbrew-ruby-test", sdk_version: "1.0.0", **options)
  end
  client.log("evt_server_key_001", "2026-11-27T10:00:00Z", message: "first event", level: "info")
  intake = LocalHttpIntake.new([202])
  begin
    response = client.flush(LogBrew::HttpTransport.new(endpoint: intake.endpoint, timeout: 2))
    assert_values("loopback intake status", response.status_code, 202)
    [intake.last_authorization]
  ensure
    intake.close
  end
end

assert_values(
  "client without key sends the trimmed LOGBREW_SERVER_API_KEY",
  sent_authorizations(" env-server-key\n"),
  ["Bearer env-server-key"]
)
assert_values("explicit key wins", sent_authorizations("env-server-key", api_key: "explicit-key"), ["Bearer explicit-key"])

with_server_api_key(" ") do
  expect_sdk_error("configuration_error", "LOGBREW_SERVER_API_KEY") do
    LogBrew::Client.create(sdk_name: "logbrew-ruby-test", sdk_version: "1.0.0")
  end
end

puts "ruby server API key tests passed (3 tests)"
