# frozen_string_literal: true

module LogBrew
  class DeliveryHealth
    FIELDS = %i[
      state queued_events queued_bytes dropped_events in_flight last_outcome
      consecutive_failures pause_reason successful_flushes failed_flushes retry_delay_ms
    ].freeze

    attr_reader(*FIELDS)

    def initialize(**values)
      FIELDS.each { |field| instance_variable_set("@#{field}", values.fetch(field)) }
      freeze
    end

    def to_h
      FIELDS.each_with_object({}) do |field, result|
        result[field.to_s] = public_send(field)
      end
    end
  end

  class AutomaticDelivery
    COUNTER_MAX = (2**63) - 1
    OUTCOMES = %w[none empty accepted retryable_failure terminal_failure stopped].freeze
    PAUSE_REASONS = %w[authentication quota validation nonretryable].freeze
    RATE_LIMIT_MIN_WAIT = 1.0
    RATE_LIMIT_MAX_WAIT = 3600.0
    PAUSE_PROBE_MAX_WAIT = 300.0
    STORAGE_ERROR_CODES = %w[persistent_queue_error persistence_commit_error].freeze

    # One immutable delivery state. Each constructor takes only the fields its phase can hold: a
    # pause always has a reason, a retry timer exists only while retrying or paused, and a stop
    # request is the phase itself.
    class State
      STOP_PHASES = %w[stopped closing closed].freeze

      attr_reader :phase, :pause_reason, :retry_delay, :retry_deadline

      def self.idle
        new("idle", nil, nil, nil)
      end

      # An explicit flush that starts during a pause shows the pause reason until it settles.
      def self.running(resume_reason)
        new("running", resume_reason, nil, nil)
      end

      # Without a timer, the retry attempt is in flight.
      def self.retrying(retry_delay = nil, retry_deadline = nil)
        new("retrying", nil, retry_delay, retry_deadline)
      end

      # Without a timer, the probe is in flight or the pause waits for explicit recovery.
      def self.paused(reason, retry_delay = nil, retry_deadline = nil)
        raise ArgumentError, "a paused delivery needs a pause reason" if reason.nil?

        new("paused", reason, retry_delay, retry_deadline)
      end

      def self.stopped(reason)
        new("stopped", reason, nil, nil)
      end

      def self.closing(reason)
        new("closing", reason, nil, nil)
      end

      def self.closed
        new("closed", nil, nil, nil)
      end

      def initialize(phase, pause_reason, retry_delay, retry_deadline)
        unless pause_reason.nil? || PAUSE_REASONS.include?(pause_reason)
          raise ArgumentError, "unknown pause reason"
        end
        raise ArgumentError, "a retry delay needs its deadline" unless retry_delay.nil? == retry_deadline.nil?

        @phase = phase
        @pause_reason = pause_reason
        @retry_delay = retry_delay
        @retry_deadline = retry_deadline
        freeze
      end
      private_class_method :new

      def stop_requested?
        STOP_PHASES.include?(@phase)
      end
    end
    private_constant :State

    attr_reader :transport

    def self.validate!(
      transport:,
      flush_interval:,
      flush_threshold:,
      retry_base_delay:,
      retry_max_delay:,
      max_queue_size:
    )
      unless transport.respond_to?(:send)
        raise SdkError.new("validation_error", "automatic transport must respond to send")
      end
      validate_positive_number("flush_interval", flush_interval)
      validate_positive_integer("flush_threshold", flush_threshold)
      if flush_threshold > max_queue_size
        raise SdkError.new("validation_error", "flush_threshold must not exceed max_queue_size")
      end
      validate_positive_number("retry_base_delay", retry_base_delay)
      validate_positive_number("retry_max_delay", retry_max_delay)
      if retry_base_delay > retry_max_delay
        raise SdkError.new("validation_error", "retry_base_delay must not exceed retry_max_delay")
      end
    end

    def self.validate_positive_number(label, value)
      valid = (value.is_a?(Integer) || value.is_a?(Float)) && value.positive?
      valid &&= !value.is_a?(Float) || (!value.nan? && !value.infinite?)
      raise SdkError.new("validation_error", "#{label} must be a positive finite number") unless valid
    end
    private_class_method :validate_positive_number

    def self.validate_positive_integer(label, value)
      return if value.is_a?(Integer) && value.positive?

      raise SdkError.new("validation_error", "#{label} must be a positive integer")
    end
    private_class_method :validate_positive_integer

    # Doubles from retry_max_delay with each consecutive failure up to 5 minutes, or up to
    # retry_max_delay when it is longer, then keeps half to all of that ceiling as jitter.
    def self.pause_probe_delay(retry_max_delay, failures, jitter = Random.rand)
      maximum = [retry_max_delay, PAUSE_PROBE_MAX_WAIT].max
      ceiling = [retry_max_delay * (2.0**[failures - 1, 0].max), maximum].min
      (ceiling / 2.0) + (ceiling / 2.0 * jitter)
    end

    def initialize(
      client:,
      transport:,
      flush_interval:,
      flush_threshold:,
      retry_base_delay:,
      retry_max_delay:
    )
      @client = client
      @transport = transport
      @flush_interval = flush_interval.to_f
      @flush_threshold = flush_threshold
      @retry_base_delay = retry_base_delay.to_f
      @retry_max_delay = retry_max_delay.to_f
      @owner_process_id = current_process_id
      @mutex = Mutex.new
      @condition = ConditionVariable.new
      @worker = nil
      @generation = 0
      @state = State.idle
      @last_outcome = "none"
      @in_flight = false
      @consecutive_failures = 0
      @successful_flushes = 0
      @failed_flushes = 0
      @next_interval_deadline = nil
      @wake_requested = false
      @observed_queue_count = live_queue_metrics.fetch(:queued_events)
      activate_recovered_work if @observed_queue_count.positive?
    end

    def assert_process_ownership!
      return if current_process_id == @owner_process_id

      raise SdkError.new(
        "process_ownership_error",
        "automatic delivery client must be created in the current process"
      )
    end

    def notify_capture
      assert_process_ownership!
      @mutex.synchronize do
        update_queue_count(live_queue_metrics)
        return if @state.stop_requested? || @state.phase == "paused"

        return unless ensure_worker
        return if @state.phase == "retrying"

        @next_interval_deadline ||= monotonic_time + @flush_interval
        @wake_requested = true if @observed_queue_count >= @flush_threshold
        @condition.signal
      end
    end

    def queue_changed
      assert_process_ownership!
      @mutex.synchronize do
        update_queue_count(live_queue_metrics)
        if @observed_queue_count.zero?
          @wake_requested = false
          @next_interval_deadline = nil
          # Nothing is left to retry, so later captures schedule a send again.
          @state = State.idle if @state.phase == "retrying"
        end
        @condition.signal
      end
    end

    def begin_explicit_flush
      assert_process_ownership!
      @mutex.synchronize do
        @generation += 1
        previous = [@state, @generation]
        unless @state.stop_requested?
          @state = State.running(@state.pause_reason)
          @in_flight = true
        end
        previous
      end
    end

    def complete_explicit_flush(previous, response)
      @mutex.synchronize do
        @in_flight = false
        update_queue_count(live_queue_metrics)
        previous_state, generation = previous
        return unless generation == @generation
        return if previous_state.stop_requested?

        record_success(response)
        return if @observed_queue_count.positive? && !ensure_worker

        schedule_pending_work
      end
    end

    def fail_explicit_flush(previous, error)
      @mutex.synchronize do
        @in_flight = false
        update_queue_count(live_queue_metrics)
        previous_state, generation = previous
        return unless generation == @generation

        @failed_flushes = increment(@failed_flushes)
        @last_outcome = retryable_failure?(error) ? "retryable_failure" : "terminal_failure"
        if previous_state.phase == "paused"
          @wake_requested = false
          @next_interval_deadline = nil
          pause(previous_state.pause_reason, error)
        elsif previous_state.stop_requested?
          @wake_requested = false
        else
          record_failure(error)
          ensure_worker if retryable_failure?(error) && @observed_queue_count.positive?
        end
      end
    end

    def complete_automatic_flush(generation, response)
      @mutex.synchronize do
        @in_flight = false
        update_queue_count(live_queue_metrics)
        return unless generation == @generation
        return if @state.stop_requested?

        record_success(response)
        schedule_pending_work
      end
    end

    def fail_automatic_flush(generation, error)
      @mutex.synchronize do
        @in_flight = false
        update_queue_count(live_queue_metrics)
        return unless generation == @generation
        return if @state.stop_requested?

        @failed_flushes = increment(@failed_flushes)
        @last_outcome = retryable_failure?(error) ? "retryable_failure" : "terminal_failure"
        record_failure(error)
      end
    end

    def prepare_shutdown
      assert_process_ownership!
      worker = @mutex.synchronize do
        if @state.phase == "closing" || @state.phase == "closed"
          raise SdkError.new("shutdown_error", "automatic delivery is already shutting down")
        end

        @generation += 1
        @state = State.closing(@state.pause_reason)
        @wake_requested = false
        @condition.broadcast
        @worker
      end
      join_worker(worker)
    end

    def complete_shutdown(response)
      @mutex.synchronize do
        @in_flight = false
        queue_metrics = live_queue_metrics
        update_queue_count(queue_metrics)
        record_success(response)
        @state = State.closed
        @worker = nil
      end
    end

    def resume_after_failed_shutdown(error)
      @mutex.synchronize do
        queue_metrics = live_queue_metrics
        update_queue_count(queue_metrics)
        @failed_flushes = increment(@failed_flushes)
        @consecutive_failures = increment(@consecutive_failures)
        @worker = nil
        if retryable_failure?(error)
          @state = retry_after(failure_retry_delay(error))
          @last_outcome = "retryable_failure"
          ensure_worker if @observed_queue_count.positive?
          @condition.signal
        else
          @state = State.paused(pause_reason(error))
          @last_outcome = "terminal_failure"
        end
      end
    end

    def stop
      assert_process_ownership!
      worker = @mutex.synchronize do
        return if @state.phase == "stopped" || @state.phase == "closed"

        @generation += 1
        @state = State.stopped(@state.pause_reason)
        @last_outcome = "stopped"
        @wake_requested = false
        @condition.broadcast
        @worker
      end
      join_worker(worker)
      @mutex.synchronize do
        @worker = nil
        @in_flight = false
      end
      nil
    end

    def snapshot
      assert_process_ownership!
      @mutex.synchronize do
        queue_metrics = live_queue_metrics
        DeliveryHealth.new(
          state: @state.phase,
          queued_events: queue_metrics.fetch(:queued_events),
          queued_bytes: queue_metrics.fetch(:queued_bytes),
          dropped_events: queue_metrics.fetch(:dropped_events),
          in_flight: @in_flight,
          last_outcome: @last_outcome,
          consecutive_failures: @consecutive_failures,
          pause_reason: @state.pause_reason,
          successful_flushes: @successful_flushes,
          failed_flushes: @failed_flushes,
          retry_delay_ms: @state.retry_delay.nil? ? 0 : bounded_milliseconds(@state.retry_delay)
        )
      end
    end

    private

    def activate_recovered_work
      @mutex.synchronize do
        return unless ensure_worker

        @wake_requested = true
        @condition.signal
      end
    end

    def ensure_worker
      return false if @state.stop_requested? || @state.phase == "paused"
      return true if @worker&.alive?

      @worker = Thread.new { run }
      @worker.name = "logbrew-delivery" if @worker.respond_to?(:name=)
      @worker.report_on_exception = false if @worker.respond_to?(:report_on_exception=)
      true
    rescue ThreadError
      @worker = nil
      @state = State.stopped("nonretryable")
      @last_outcome = "terminal_failure"
      false
    end

    def run
      loop do
        generation = wait_for_wake
        return if generation.nil?

        @client.send(:perform_automatic_flush, self, generation, @transport)
      end
    rescue StandardError
      @mutex.synchronize do
        @in_flight = false
        @state = State.stopped("nonretryable") unless @state.phase == "closed"
        @last_outcome = "terminal_failure"
      end
    end

    def wait_for_wake
      @mutex.synchronize do
        loop do
          return nil if @state.stop_requested?

          now = monotonic_time
          retry_deadline = @state.retry_deadline
          retry_ready = !retry_deadline.nil? && now >= retry_deadline
          interval_ready = !@next_interval_deadline.nil? && now >= @next_interval_deadline
          paused = @state.phase == "paused"
          if retry_ready || (!paused && (@wake_requested || interval_ready))
            @wake_requested = false
            @next_interval_deadline = nil
            @state = if paused
                       State.paused(@state.pause_reason)
                     elsif retry_ready
                       State.retrying
                     else
                       State.running(@state.pause_reason)
                     end
            @in_flight = true
            return @generation
          end

          deadline = [retry_deadline, @next_interval_deadline].compact.min
          timeout = deadline.nil? ? nil : [deadline - now, 0].max
          @condition.wait(@mutex, timeout)
        end
      end
    end

    def record_success(response)
      @consecutive_failures = 0
      @last_outcome = response.batches.zero? ? "empty" : "accepted"
      @successful_flushes = increment(@successful_flushes) if response.batches.positive?
      @state = State.idle
    end

    def record_failure(error)
      @consecutive_failures = increment(@consecutive_failures)
      @wake_requested = false
      @next_interval_deadline = nil
      if retryable_failure?(error)
        @state = retry_after(failure_retry_delay(error))
        @condition.signal
      else
        pause(pause_reason(error), error)
      end
    end

    def retry_after(delay)
      State.retrying(delay, monotonic_time + delay)
    end

    # A paused delivery resends its batch on its own; a storage failure waits for explicit recovery,
    # because another send could lose or repeat persisted events.
    def pause(reason, error)
      if error.is_a?(SdkError) && STORAGE_ERROR_CODES.include?(error.code)
        @state = State.paused(reason)
      else
        delay = self.class.pause_probe_delay(@retry_max_delay, @consecutive_failures)
        @state = State.paused(reason, delay, monotonic_time + delay)
      end
      @condition.signal
    end


    def schedule_pending_work
      if @observed_queue_count.zero?
        @wake_requested = false
        @next_interval_deadline = nil
      elsif @observed_queue_count >= @flush_threshold
        @wake_requested = true
        @next_interval_deadline = nil
        @condition.signal
      else
        @wake_requested = false
        @next_interval_deadline = monotonic_time + @flush_interval
        @condition.signal
      end
    end

    def update_queue_count(queue_metrics)
      @observed_queue_count = queue_metrics.fetch(:queued_events)
    end

    def live_queue_metrics
      @client.send(:queue_metrics)
    end

    def retryable_failure?(error)
      error.respond_to?(:automatic_retryable?) && error.automatic_retryable?
    end

    def pause_reason(error)
      reason = error.respond_to?(:automatic_pause_reason) ? error.automatic_pause_reason : nil
      return reason if PAUSE_REASONS.include?(reason)
      return "authentication" if error.is_a?(SdkError) && error.code == "unauthenticated"
      return "quota" if error.is_a?(SdkError) && error.code == "rate_limited"
      return "validation" if error.is_a?(SdkError) && error.code == "validation_error"

      "nonretryable"
    end

    # A rate limit waits for Retry-After, or the usual backoff, kept within 1 s and 1 h plus up to 10% jitter.
    def failure_retry_delay(error)
      wait = error.respond_to?(:automatic_rate_limit) ? error.automatic_rate_limit : nil
      return bounded_retry_delay if wait.nil?

      delay = (wait.is_a?(Numeric) ? wait.to_f : bounded_retry_delay).clamp(RATE_LIMIT_MIN_WAIT, RATE_LIMIT_MAX_WAIT)
      [delay + (Random.rand * delay * 0.1), RATE_LIMIT_MAX_WAIT].min
    end

    def bounded_retry_delay
      exponent = [[@consecutive_failures - 1, 0].max, 30].min
      cap = [@retry_base_delay * (2**exponent), @retry_max_delay].min
      half = cap / 2.0
      half + (Random.rand * half)
    end

    def bounded_milliseconds(seconds)
      [[(seconds * 1000).ceil, 0].max, (COUNTER_MAX)].min
    end

    def increment(value)
      value >= COUNTER_MAX ? COUNTER_MAX : value + 1
    end

    def join_worker(worker)
      return if worker.nil? || worker == Thread.current

      worker.join
    end

    def current_process_id
      process_id = Process.pid
      unless process_id.is_a?(Integer) && process_id.positive?
        raise SdkError.new("process_ownership_error", "automatic delivery process identity is unavailable")
      end

      process_id
    end

    def monotonic_time
      Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end
  end
  private_constant :AutomaticDelivery
end
