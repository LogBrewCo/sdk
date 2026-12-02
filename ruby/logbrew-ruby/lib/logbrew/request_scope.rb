# frozen_string_literal: true

module LogBrew
  # The user and breadcrumbs of one request. LogBrew::RackMiddleware opens a
  # fresh scope for each request, so one request's state never reaches another.
  module RequestScope
    KEY = :logbrew_request_scope
    State = Struct.new(:subject, :breadcrumbs, :truncated)
    private_constant :KEY, :State

    module_function

    def open
      previous = Thread.current[KEY]
      Thread.current[KEY] = State.new(nil, [], false)
      yield
    ensure
      Thread.current[KEY] = previous
    end

    def set_user(id, kind)
      subject = TelemetryContext.create.with_subject(id: id, kind: kind).build
      state = Thread.current[KEY]
      return false if state.nil?

      state.subject = subject
      true
    end

    def add_breadcrumb(**breadcrumb)
      state = Thread.current[KEY]
      return false if state.nil?

      state.breadcrumbs << IssueDiagnostics.breadcrumb(timestamp: Time.now.utc.iso8601(3), **breadcrumb)
      if state.breadcrumbs.length > IssueDiagnostics::MAX_BREADCRUMBS
        state.breadcrumbs.shift
        state.truncated = true
      end
      true
    rescue SdkError
      false
    end

    def subject_context
      Thread.current[KEY]&.subject
    end

    def with_breadcrumbs(issue)
      state = Thread.current[KEY]
      return issue if state.nil? || state.breadcrumbs.empty? || issue.key?("breadcrumbs")

      issue["breadcrumbs"] = state.breadcrumbs.map(&:dup)
      issue["breadcrumbsTruncated"] = true if state.truncated
      issue
    end
  end

  # Attach an opaque, app-owned user ID to every event of the current request.
  # Pass an ID, never an email address or a name. Outside a request the call
  # does nothing and returns false. An invalid ID raises SdkError.
  def self.set_user(id, kind: "user")
    RequestScope.set_user(id, kind)
  end

  # Record one breadcrumb for the issue of the current request. Outside a
  # request, or for an invalid breadcrumb, the call does nothing and returns false.
  def self.add_breadcrumb(category:, type: nil, level: nil, message: nil, data: nil)
    RequestScope.add_breadcrumb(category: category, type: type, level: level, message: message, data: data)
  end
end
