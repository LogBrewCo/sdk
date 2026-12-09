# frozen_string_literal: true

require "json"
require_relative "../lib/logbrew"
require_relative "../lib/logbrew/rails_integration"
require_relative "test_helpers"
include SdkTestHelpers

runtime = LogBrew::Rails::Runtime.new(
  LogBrew::Rails::Configuration.from_environment(
    { "LOGBREW_SERVER_API_KEY" => "installed-rails-key", "LOGBREW_FLUSH_INTERVAL_MS" => "60000" },
    application_name: "circulate",
    rails_environment: "test",
    rails_version: "8.1.3.1"
  ),
  transport_factory: ->(_config) { LogBrew::RecordingTransport.always_accept }
)
client = runtime.client
app_tag = LogBrew::TelemetryContext.create.with_tag("utm_campaign", "app-campaign").build
app = lambda do |environment|
  environment["action_dispatch.route_uri_pattern"] = "/carts/:id(.:format)"
  path = environment.fetch("PATH_INFO")
  client.log("#{path}_log", "2026-06-02T10:00:03Z", message: "checkout started", level: "info", logger: "checkout")
  LogBrew::Telemetry.with_context(app_tag) do
    client.log("#{path}_tagged_log", "2026-06-02T10:00:04Z", message: "campaign tag set", level: "info", logger: "checkout")
  end
  raise "payment declined" if environment.fetch("REQUEST_METHOD") == "POST"

  [200, {}, []]
end
middleware = LogBrew::Rails::RequestMiddleware.new(app, runtime: runtime)
begin
  middleware.call(
    "REQUEST_METHOD" => "POST",
    "PATH_INFO" => "/carts/campaign",
    "QUERY_STRING" => "utm_source=newsletter&utm_medium=email&utm_campaign=spring&utm_source=second&utm_term=opaque-term&coupon=opaque-coupon",
    "HTTP_HOST" => "shop.example.com:443",
    "HTTP_REFERER" => "https://News.Example.org/issue/12?ref=opaque-ref"
  )
rescue RuntimeError
  nil
end
middleware.call(
  "REQUEST_METHOD" => "GET",
  "PATH_INFO" => "/carts/own-site",
  "QUERY_STRING" => "utm_source=#{"a" * 101}&utm_medium=e%07mail&utm_campaign=%20",
  "HTTP_HOST" => "shop.example.com",
  "HTTP_REFERER" => "https://SHOP.example.com/cart"
)
middleware.call(
  "REQUEST_METHOD" => "GET",
  "PATH_INFO" => "/carts/other-scheme",
  "QUERY_STRING" => "utm_medium=#{"a" * 100}",
  "SERVER_NAME" => "shop.example.com",
  "HTTP_REFERER" => "ftp://files.example.net/list"
)
client.log("outside_log", "2026-06-02T10:00:05Z", message: "after the requests", level: "info", logger: "checkout")

events = JSON.parse(client.preview_json).fetch("events").reject { |event| %w[environment release].include?(event.fetch("type")) }
tags_by_request = events.group_by { |event| event.dig("attributes", "context", "trace", "traceId") }.values.map do |request_events|
  request_events.map { |event| [event.fetch("type"), event.fetch("id").end_with?("_tagged_log"), event.dig("attributes", "context", "tags")] }
end
source = { "referrer_domain" => "news.example.org", "utm_campaign" => "spring", "utm_medium" => "email", "utm_source" => "newsletter" }
assert_values("expected the visit source on every event of its request only, with app tags winning", tags_by_request, [
  [["log", false, source], ["log", true, source.merge("utm_campaign" => "app-campaign")], ["issue", false, source], ["span", false, source]],
  [["log", false, nil], ["log", true, { "utm_campaign" => "app-campaign" }], ["span", false, nil]],
  [["log", false, { "utm_medium" => "a" * 100 }], ["log", true, { "utm_campaign" => "app-campaign", "utm_medium" => "a" * 100 }], ["span", false, { "utm_medium" => "a" * 100 }]],
  [["log", false, nil]]
])
%w[opaque-term opaque-coupon opaque-ref issue/12 second].each do |forbidden|
  assert(!client.preview_json.include?(forbidden), "expected the visit source to omit #{forbidden}")
end

puts "ruby request source tests passed"
