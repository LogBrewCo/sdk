# frozen_string_literal: true

module LogBrew
  # The user, breadcrumbs, and visit source of one request. LogBrew::RackMiddleware
  # opens a fresh scope for each request, so one request's state never reaches another.
  module RequestScope
    KEY = :logbrew_request_scope
    State = Struct.new(:subject, :breadcrumbs, :truncated, :source)
    CAMPAIGN_KEYS = %w[utm_source utm_medium utm_campaign].freeze
    MAX_SOURCE_VALUE = 100
    private_constant :KEY, :State, :CAMPAIGN_KEYS, :MAX_SOURCE_VALUE

    module_function

    def open
      previous = Thread.current[KEY]
      Thread.current[KEY] = State.new(nil, [], false, nil)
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

    # Record where the request came from, with the browser package rules: the
    # utm_source, utm_medium, and utm_campaign query values and the host name of
    # a Referer header from another site. No other query value, no referrer path,
    # and no value over 100 characters.
    def set_source(env)
      state = Thread.current[KEY]
      tags = source_tags(env)
      return false if state.nil? || tags.empty?

      state.source = TelemetryContext.create.with_tags(tags).build
      true
    end

    # Add the request's visit source under context, so tags the app sets win.
    def with_source(context)
      source = Thread.current[KEY]&.source
      source.nil? ? context : TelemetryContext.merge(source, context)
    rescue SdkError
      context
    end

    def source_tags(env)
      tags = campaign_tags(env["QUERY_STRING"])
      domain = referrer_domain(env["HTTP_REFERER"])
      tags["referrer_domain"] = domain unless domain.nil? || domain == request_host(env)
      tags
    end

    def campaign_tags(query)
      pairs = URI.decode_www_form(query.to_s)
      CAMPAIGN_KEYS.each_with_object({}) do |key, tags|
        value = source_value(pairs.assoc(key)&.last)
        tags[key] = value unless value.nil?
      end
    rescue ArgumentError
      {}
    end

    def referrer_domain(referer)
      uri = URI.parse(referer.to_s)
      %w[http https].include?(uri.scheme.to_s.downcase) ? source_value(uri.host.to_s.delete("[]").downcase) : nil
    rescue URI::Error
      nil
    end

    def request_host(env)
      host = env["HTTP_HOST"].to_s
      host = env["SERVER_NAME"].to_s if host.empty?
      host = host.start_with?("[") ? host[/\A\[[^\]]*\]/].to_s : host.split(":", 2).first.to_s
      host.delete("[]").downcase
    end

    def source_value(value)
      text = value.to_s.strip
      return nil if text.empty? || !text.valid_encoding? || text.length > MAX_SOURCE_VALUE

      text.match?(/[[:cntrl:]]/) ? nil : text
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
