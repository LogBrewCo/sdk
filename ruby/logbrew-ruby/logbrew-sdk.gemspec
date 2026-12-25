require_relative "lib/logbrew/version"

Gem::Specification.new("logbrew-sdk", LogBrew::VERSION) do |spec|
  spec.summary = "LogBrew Ruby and Rails SDK for error tracking, logs, traces, and metrics"
  spec.description = "LogBrew Ruby and Rails SDK for error tracking, structured logs, distributed tracing, metrics, Sidekiq jobs, and standard-library delivery."
  spec.authors = ["LogBrew"]
  spec.license = "MIT"
  spec.required_ruby_version = ">= 2.6"
  spec.homepage = "https://logbrew.co"
  spec.metadata = {
    "source_code_uri" => "https://github.com/LogBrewCo/sdk",
    "documentation_uri" => "https://docs.logbrew.co/guides/ruby",
    "bug_tracker_uri" => "https://github.com/LogBrewCo/sdk/issues"
  }
  spec.files = Dir[
    "README.md",
    "lib/**/*.rb",
    "examples/**/*.rb",
    "examples/Makefile"
  ]
  spec.require_paths = ["lib"]
  spec.add_dependency "logger", "~> 1.3"
end
