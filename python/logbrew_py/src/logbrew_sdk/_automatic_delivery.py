"""Client-owned scheduling and fixed health policy for automatic delivery."""

from __future__ import annotations

import atexit
import email.utils
import json
import math
import os
import random
import threading
import time
import weakref
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Literal, Protocol, TypeAlias

from logbrew_sdk._errors import SdkError

DeliveryLifecycle = Literal["idle", "scheduled", "delivering", "paused", "shutting_down", "closed"]
DeliveryOutcome = Literal["none", "accepted", "no_work", "retry_scheduled", "paused", "failed"]
PauseCause = Literal["authentication", "quota", "nonretryable", "storage", "ownership", "internal"]
DeliveryPauseReason = Literal["none", PauseCause]

MAX_HEALTH_COUNTER = (1 << 63) - 1
MAX_RETRY_AFTER_MS = 300_000
# A rate-limited send waits from 1 second to 1 hour before the same batch is sent again.
MIN_RATE_LIMIT_WAIT_MS = 1_000
MAX_RATE_LIMIT_WAIT_MS = 3_600_000
RATE_LIMIT_BODY_LIMIT_BYTES = 4096
RATE_LIMIT_CODES = frozenset({"rate_limited", "usage_limit_exceeded"})
MAX_RETRY_DELAY_SECONDS = 300.0
BASE_RETRY_DELAY_SECONDS = 1.0
MAX_PAUSE_PROBE_DELAY_SECONDS = 300.0
# Storage, ownership, and internal pauses are local faults that a resend cannot fix.
PROBED_PAUSE_REASONS: frozenset[PauseCause] = frozenset({"authentication", "quota", "nonretryable"})
MIN_DELIVERY_INTERVAL_SECONDS = 0.01
# One second matches the OpenTelemetry log processor default, so a lone event becomes readable quickly.
DEFAULT_DELIVERY_INTERVAL_SECONDS = 1.0
DEFAULT_DELIVERY_QUEUE_THRESHOLD = 50
MAX_DELIVERY_INTERVAL_SECONDS = 3600.0
# Matches the process-error flush bound: enough for one intake round trip, short enough to keep exit prompt.
EXIT_FLUSH_TIMEOUT_SECONDS = 2.0


class Lifecycle(Enum):
    """Shutdown lifecycle shared by a client and its delivery controller."""

    OPEN = "open"
    SHUTTING_DOWN = "shutting_down"
    CLOSED = "closed"


@dataclass(frozen=True, slots=True)
class _Waiting:
    """No failure is pending; the next send is due at ``due_at`` once one is scheduled."""

    due_at: float | None = None


@dataclass(frozen=True, slots=True)
class _RetryScheduled:
    """A retryable failure resends the same batch at ``due_at``."""

    due_at: float


@dataclass(frozen=True, slots=True)
class _Paused:
    """Delivery stopped for ``reason``; only a scheduled probe at ``probe_at`` resends."""

    reason: PauseCause
    probe_at: float | None = None


_Schedule: TypeAlias = _Waiting | _RetryScheduled | _Paused


class DeliveryResponse(Protocol):
    """Minimal response surface consumed by delivery retry policy."""

    @property
    def status_code(self) -> int: ...

    @property
    def retry_after_ms(self) -> int | None: ...


@dataclass(frozen=True, slots=True)
class AutomaticDeliveryOptions:
    """Validated automatic-delivery settings resolved from client creation."""

    enabled: bool
    interval_seconds: float
    queue_threshold: int


@dataclass(frozen=True, slots=True)
class DeliveryAttemptResult:
    """Successful bounded send result independent of the public response type."""

    status_code: int
    attempts: int


@dataclass(frozen=True, slots=True)
class DeliveryHealthSnapshot:
    """Content-free point-in-time state for one client's delivery lifecycle."""

    lifecycle: DeliveryLifecycle
    automatic_delivery: bool
    pending_events: int
    pending_event_bytes: int
    dropped_events: int
    delivery_in_flight: bool
    wake_coalesced: bool
    last_outcome: DeliveryOutcome
    pause_reason: DeliveryPauseReason
    consecutive_failures: int
    retry_delay_ms: int
    delivery_attempts: int
    accepted_events: int


@dataclass(frozen=True, slots=True)
class DeliveryPrefix:
    """One immutable request body tied to the exact queue prefix it owns."""

    through_sequence: int
    event_count: int
    body: str
    reported_drops: tuple[tuple[str, int], ...] = ()


class DeliverySendError(SdkError):
    """Internal delivery classification retaining the stable public SDK error surface."""

    retryable: bool
    retry_after_ms: int | None
    pause_reason: PauseCause
    rate_limited: bool

    def __init__(
        self,
        code: str,
        message: str,
        *,
        retryable: bool,
        retry_after_ms: int | None = None,
        pause_reason: PauseCause = "nonretryable",
        rate_limited: bool = False,
    ) -> None:
        super().__init__(code=code, message=message)
        self.retryable = retryable
        self.rate_limited = rate_limited
        self.retry_after_ms = (
            _bounded_rate_limit_ms(retry_after_ms) if rate_limited else _bounded_retry_after_ms(retry_after_ms)
        )
        self.pause_reason = pause_reason


class AutomaticDeliveryController:
    """Own one lazy daemon and fixed scheduling/health state for a client."""

    def __init__(
        self,
        *,
        enabled: bool,
        interval_seconds: float,
        queue_threshold: int,
        deliver: Callable[[], tuple[int, int]],
    ) -> None:
        self._enabled = enabled
        self._interval_seconds = interval_seconds
        self._queue_threshold = queue_threshold
        self._deliver = deliver
        self._condition = threading.Condition()
        self._thread: threading.Thread | None = None
        self._restart_after_abort = False
        self._lifecycle = Lifecycle.OPEN
        self._schedule: _Schedule = _Waiting()
        self._has_pending = False
        self._delivery_in_flight = False
        self._wake_coalesced = False
        self._last_outcome: DeliveryOutcome = "none"
        self._consecutive_failures = 0
        self._delivery_attempts = 0
        self._accepted_events = 0
        self._exit_hook: Callable[[], None] | None = None
        if enabled:
            self._exit_hook = _drain_at_exit(weakref.ref(self), os.getpid())
            atexit.register(self._exit_hook)

    @property
    def enabled(self) -> bool:
        return self._enabled

    def event_retained(self, pending_events: int) -> None:
        if not self._enabled:
            return
        with self._condition:
            if self._lifecycle is not Lifecycle.OPEN:
                return
            self._has_pending = pending_events > 0
            now = time.monotonic()
            if isinstance(self._schedule, _Paused) and self._schedule.probe_at is None:
                self._schedule_pause_probe_locked(now)
            self._ensure_worker_locked(now)
            schedule = self._schedule
            if isinstance(schedule, _Paused):
                self._condition.notify_all()
                return
            if self._delivery_in_flight:
                self._wake_coalesced = True
            if isinstance(schedule, _Waiting):
                if pending_events >= self._queue_threshold:
                    self._schedule = _Waiting(now)
                elif schedule.due_at is None:
                    self._schedule = _Waiting(now + self._interval_seconds)
            self._condition.notify_all()

    def queue_changed(self, pending_events: int) -> None:
        with self._condition:
            self._has_pending = pending_events > 0
            if not self._has_pending:
                self._cancel_timers_locked()
                self._wake_coalesced = False
            self._condition.notify_all()

    def record_transport_attempt(self) -> None:
        with self._condition:
            self._delivery_attempts = _saturating_add(self._delivery_attempts, 1)

    def record_accepted_events(self, count: int) -> None:
        with self._condition:
            self._accepted_events = _saturating_add(self._accepted_events, count)

    def manual_delivery_started(self) -> None:
        with self._condition:
            self._delivery_in_flight = True

    def manual_delivery_finished(self) -> None:
        with self._condition:
            self._delivery_in_flight = False
            self._condition.notify_all()

    def manual_delivery_succeeded(self, *, accepted_events: int, pending_events: int, owned: bool) -> None:
        with self._condition:
            self._has_pending = pending_events > 0
            self._last_outcome = "accepted" if accepted_events else "no_work"
            if owned:
                self._consecutive_failures = 0
                wake = self._enabled and self._has_pending
                now = time.monotonic()
                self._schedule = _Waiting(now if wake else None)
                if wake:
                    self._ensure_worker_locked(now)
            self._condition.notify_all()

    def manual_delivery_failed(self, error: BaseException, *, pending_events: int | None, owned: bool) -> None:
        if not owned:
            with self._condition:
                self._last_outcome = "failed"
            return
        with self._condition:
            if pending_events is not None:
                self._has_pending = pending_events > 0
            self._apply_failure_locked(error, time.monotonic())
            self._condition.notify_all()

    def drain(self, timeout_seconds: float) -> None:
        """Wake the worker and wait at most ``timeout_seconds`` until no event is pending."""
        deadline = time.monotonic() + timeout_seconds
        with self._condition:
            if not self._enabled or self._lifecycle is not Lifecycle.OPEN:
                return
            self._ensure_worker_locked(time.monotonic())
            while (self._has_pending or self._delivery_in_flight) and not isinstance(self._schedule, _Paused):
                now = time.monotonic()
                remaining = deadline - now
                if remaining <= 0 or self._thread is None:
                    return
                if isinstance(self._schedule, _Waiting):
                    self._schedule = _Waiting(now)
                self._condition.notify_all()
                self._condition.wait(timeout=remaining)

    def begin_shutdown(self) -> threading.Thread | None:
        with self._condition:
            self._lifecycle = Lifecycle.SHUTTING_DOWN
            self._cancel_timers_locked()
            self._condition.notify_all()
            return self._thread

    def abort_shutdown(self, pending_events: int) -> None:
        with self._condition:
            self._lifecycle = Lifecycle.OPEN
            if self._thread is not None and self._thread.is_alive():
                self._restart_after_abort = True
            else:
                self._thread = None
            self._has_pending = pending_events > 0
            if self._enabled and self._has_pending and self._sends_automatically_locked():
                now = time.monotonic()
                if isinstance(self._schedule, _Waiting):
                    self._schedule = _Waiting(now + self._interval_seconds)
                self._ensure_worker_locked(now)
            self._condition.notify_all()

    def mark_closed(self) -> None:
        if self._exit_hook is not None:
            atexit.unregister(self._exit_hook)
        with self._condition:
            self._lifecycle = Lifecycle.CLOSED
            self._has_pending = False
            self._delivery_in_flight = False
            self._wake_coalesced = False
            self._cancel_timers_locked()
            self._condition.notify_all()

    def snapshot(
        self,
        *,
        pending_events: int,
        pending_event_bytes: int,
        dropped_events: int,
    ) -> DeliveryHealthSnapshot:
        with self._condition:
            now = time.monotonic()
            schedule = self._schedule
            retry_due_at: float | None = None
            if isinstance(schedule, _RetryScheduled):
                retry_due_at = schedule.due_at
            elif isinstance(schedule, _Paused):
                retry_due_at = schedule.probe_at
            retry_delay_ms = 0
            if retry_due_at is not None:
                retry_delay_ms = min(MAX_RATE_LIMIT_WAIT_MS, max(0, math.ceil((retry_due_at - now) * 1000)))
            return DeliveryHealthSnapshot(
                lifecycle=self._lifecycle_locked(),
                automatic_delivery=self._enabled,
                pending_events=pending_events,
                pending_event_bytes=pending_event_bytes,
                dropped_events=dropped_events,
                delivery_in_flight=self._delivery_in_flight,
                wake_coalesced=self._wake_coalesced,
                last_outcome=self._last_outcome,
                pause_reason=schedule.reason if isinstance(schedule, _Paused) else "none",
                consecutive_failures=self._consecutive_failures,
                retry_delay_ms=retry_delay_ms,
                delivery_attempts=self._delivery_attempts,
                accepted_events=self._accepted_events,
            )

    def _ensure_worker_locked(self, now: float) -> None:
        if not self._enabled or self._lifecycle is not Lifecycle.OPEN or not self._sends_automatically_locked():
            return
        if self._thread is not None and self._thread.is_alive():
            return
        if self._has_pending and self._schedule == _Waiting():
            self._schedule = _Waiting(now + self._interval_seconds)
        worker = threading.Thread(
            target=self._worker,
            name="logbrew-automatic-delivery",
            daemon=True,
        )
        try:
            worker.start()
        except Exception:
            self._thread = None
            self._last_outcome = "paused"
            self._schedule = _Paused("internal")
            self._consecutive_failures = _saturating_add(self._consecutive_failures, 1)
            self._wake_coalesced = False
        else:
            self._thread = worker

    def _worker(self) -> None:
        try:
            self._run_worker()
        finally:
            with self._condition:
                self._thread = None
                restart = self._restart_after_abort
                self._restart_after_abort = False
                if restart:
                    self._ensure_worker_locked(time.monotonic())

    def _run_worker(self) -> None:
        while True:
            with self._condition:
                while True:
                    if self._lifecycle is not Lifecycle.OPEN:
                        return
                    schedule = self._schedule
                    due_at = schedule.probe_at if isinstance(schedule, _Paused) else schedule.due_at
                    if not self._has_pending or (due_at is None and isinstance(schedule, _Paused)):
                        self._condition.wait()
                        continue
                    if due_at is None:
                        due_at = time.monotonic() + self._interval_seconds
                        self._schedule = _Waiting(due_at)
                    remaining = due_at - time.monotonic()
                    if remaining > 0:
                        self._condition.wait(timeout=remaining)
                        continue
                    self._wake_coalesced = False
                    self._delivery_in_flight = True
                    break

            try:
                accepted_events, pending_events = self._deliver()
            except BaseException as error:
                with self._condition:
                    self._delivery_in_flight = False
                    self._apply_failure_locked(error, time.monotonic())
                    self._condition.notify_all()
                if not isinstance(error, Exception):
                    raise
            else:
                with self._condition:
                    now = time.monotonic()
                    self._delivery_in_flight = False
                    self._has_pending = pending_events > 0
                    self._last_outcome = "accepted" if accepted_events else "no_work"
                    self._consecutive_failures = 0
                    if self._has_pending:
                        self._schedule = _Waiting(now if self._wake_coalesced else now + self._interval_seconds)
                    else:
                        self._schedule = _Waiting()
                        self._wake_coalesced = False
                    self._condition.notify_all()

    def _apply_failure_locked(self, error: BaseException, now: float) -> None:
        self._consecutive_failures = _saturating_add(self._consecutive_failures, 1)
        if isinstance(error, DeliverySendError) and error.retryable:
            if error.rate_limited:
                delay = _rate_limit_delay_seconds(self._consecutive_failures, error.retry_after_ms)
            else:
                delay = _retry_delay_seconds(self._consecutive_failures, error.retry_after_ms)
            self._schedule = _RetryScheduled(now + delay)
            self._last_outcome = "retry_scheduled"
            return

        self._wake_coalesced = False
        self._last_outcome = "paused"
        self._schedule = _Paused(_pause_reason(error))
        self._schedule_pause_probe_locked(now)

    def _schedule_pause_probe_locked(self, now: float) -> None:
        schedule = self._schedule
        if self._enabled and isinstance(schedule, _Paused) and schedule.reason in PROBED_PAUSE_REASONS:
            self._schedule = _Paused(schedule.reason, now + _pause_probe_delay_seconds(self._consecutive_failures))

    def _cancel_timers_locked(self) -> None:
        schedule = self._schedule
        self._schedule = _Paused(schedule.reason) if isinstance(schedule, _Paused) else _Waiting()

    def _sends_automatically_locked(self) -> bool:
        # A paused delivery sends only its scheduled probe of the same batch.
        return not isinstance(self._schedule, _Paused) or self._schedule.probe_at is not None

    def _lifecycle_locked(self) -> DeliveryLifecycle:
        if self._lifecycle is Lifecycle.CLOSED:
            return "closed"
        if self._lifecycle is Lifecycle.SHUTTING_DOWN:
            return "shutting_down"
        if isinstance(self._schedule, _Paused):
            return "paused"
        if self._delivery_in_flight:
            return "delivering"
        if self._enabled and self._has_pending:
            return "scheduled"
        return "idle"


def _drain_at_exit(controller_ref: weakref.ref[AutomaticDeliveryController], owner_pid: int) -> Callable[[], None]:
    """Build the exit hook that gives automatic delivery a bounded last chance to send."""

    def drain_at_exit() -> None:
        controller = controller_ref()
        # A forked child inherits the hook but not the parent's queue ownership.
        if controller is not None and os.getpid() == owner_pid:
            controller.drain(EXIT_FLUSH_TIMEOUT_SECONDS)

    return drain_at_exit


def resolve_automatic_delivery_options(
    *,
    has_owned_transport: bool,
    automatic_delivery: object,
    interval_seconds: object,
    queue_threshold: object,
    max_queue_size: int,
) -> AutomaticDeliveryOptions:
    if (
        isinstance(interval_seconds, bool)
        or not isinstance(interval_seconds, (int, float))
        or not math.isfinite(interval_seconds)
        or interval_seconds < MIN_DELIVERY_INTERVAL_SECONDS
        or interval_seconds > MAX_DELIVERY_INTERVAL_SECONDS
    ):
        raise SdkError(
            "configuration_error",
            "delivery_interval_seconds must be from 0.01 through 3600 seconds",
        )
    threshold = min(DEFAULT_DELIVERY_QUEUE_THRESHOLD, max_queue_size)
    if queue_threshold is not None:
        if isinstance(queue_threshold, bool) or not isinstance(queue_threshold, int) or queue_threshold <= 0:
            raise SdkError("configuration_error", "delivery_queue_threshold must be a positive integer")
        if queue_threshold > max_queue_size:
            raise SdkError("configuration_error", "delivery_queue_threshold cannot exceed max_queue_size")
        threshold = queue_threshold
    enabled = has_owned_transport if automatic_delivery is None else automatic_delivery
    if not isinstance(enabled, bool):
        raise SdkError("configuration_error", "automatic_delivery must be a boolean")
    if enabled and not has_owned_transport:
        raise SdkError("configuration_error", "automatic delivery requires an owned transport")
    return AutomaticDeliveryOptions(
        enabled=enabled,
        interval_seconds=float(interval_seconds),
        queue_threshold=threshold,
    )


def send_with_retry_policy(
    send_once: Callable[[], DeliveryResponse],
    *,
    max_retries: int,
) -> DeliveryAttemptResult:
    max_attempts = max_retries + 1
    attempts = 0
    while attempts < max_attempts:
        attempts += 1
        try:
            response = send_once()
        except DeliverySendError as error:
            if error.retryable and attempts < max_attempts:
                continue
            raise
        if response.status_code == 401:
            raise DeliverySendError(
                "unauthenticated",
                "transport rejected the API key",
                retryable=False,
                pause_reason="authentication",
            )
        if response.status_code == 429:
            error_code = getattr(response, "error_code", None)
            if error_code != "usage_limit_exceeded" and (
                response.retry_after_ms is not None or error_code == "rate_limited"
            ):
                raise DeliverySendError(
                    "rate_limited",
                    "transport rate limited delivery",
                    retryable=True,
                    retry_after_ms=response.retry_after_ms,
                    rate_limited=True,
                )
            raise DeliverySendError(
                "rate_limited",
                "transport rejected delivery because quota is unavailable",
                retryable=False,
                pause_reason="quota",
            )
        if 200 <= response.status_code < 300:
            return DeliveryAttemptResult(status_code=response.status_code, attempts=attempts)
        if response.status_code == 408 or response.status_code >= 500:
            if attempts < max_attempts:
                continue
            raise DeliverySendError(
                "transport_error",
                f"unexpected transport status {response.status_code}",
                retryable=True,
                retry_after_ms=response.retry_after_ms,
            )
        raise DeliverySendError(
            "transport_error",
            f"unexpected transport status {response.status_code}",
            retryable=False,
        )
    raise DeliverySendError("transport_error", "exhausted retries", retryable=True)


def parse_retry_after_ms(headers: Any) -> int | None:
    if not isinstance(headers, Mapping):
        get_value = getattr(headers, "get", None)
        if not callable(get_value):
            return None
    else:
        get_value = headers.get
    try:
        raw_value = get_value("retry-after-ms")
    except Exception:
        return None
    if not isinstance(raw_value, str) or not raw_value or len(raw_value) > 6:
        return None
    if not raw_value.isascii() or not all("0" <= character <= "9" for character in raw_value):
        return None
    value = int(raw_value)
    return value if value <= MAX_RETRY_AFTER_MS else None


def parse_rate_limit_retry_after_ms(headers: Any, now: datetime | None = None) -> int | None:
    """Read one ``Retry-After`` value as delta-seconds or an HTTP date, capped at one hour."""
    raw_value = _single_retry_after(headers)
    if raw_value is None:
        return None
    if raw_value.isascii() and raw_value.isdigit():
        return MAX_RATE_LIMIT_WAIT_MS if len(raw_value) > 16 else min(MAX_RATE_LIMIT_WAIT_MS, int(raw_value) * 1000)
    try:
        date = email.utils.parsedate_to_datetime(raw_value)
    except (TypeError, ValueError, IndexError):
        return None
    if date.tzinfo is None:
        return None
    delay_ms = math.ceil((date - (now or datetime.now(timezone.utc))).total_seconds() * 1000)
    return min(MAX_RATE_LIMIT_WAIT_MS, max(0, delay_ms))


def _single_retry_after(headers: Any) -> str | None:
    get_all = getattr(headers, "get_all", None)
    try:
        if callable(get_all):
            values = get_all("retry-after") or []
        elif isinstance(headers, Mapping):
            values = [item for name, item in headers.items() if str(name).lower() == "retry-after"]
        else:
            return None
    except Exception:
        return None
    if len(values) != 1 or not isinstance(values[0], str):
        return None
    return values[0].strip()


def read_rate_limit_code(body: Any) -> str | None:
    """Read at most 4 KiB of a 429 body only to find a known ``code`` value."""
    read = getattr(body, "read", None)
    if not callable(read):
        return None
    try:
        data = read(RATE_LIMIT_BODY_LIMIT_BYTES + 1)
        if not isinstance(data, bytes) or len(data) > RATE_LIMIT_BODY_LIMIT_BYTES:
            return None
        parsed = json.loads(data)
    except Exception:
        return None
    code = parsed.get("code") if isinstance(parsed, dict) else None
    return code if code in RATE_LIMIT_CODES else None


def _rate_limit_delay_seconds(consecutive_failures: int, retry_after_ms: int | None) -> float:
    base_ms = _retry_delay_seconds(consecutive_failures, None) * 1000 if retry_after_ms is None else retry_after_ms
    base_ms = min(MAX_RATE_LIMIT_WAIT_MS, max(MIN_RATE_LIMIT_WAIT_MS, base_ms))
    return min(MAX_RATE_LIMIT_WAIT_MS, base_ms + random.uniform(0, base_ms / 10)) / 1000


def _bounded_rate_limit_ms(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return min(value, MAX_RATE_LIMIT_WAIT_MS)


def _retry_delay_seconds(consecutive_failures: int, retry_after_ms: int | None) -> float:
    bounded_hint = _bounded_retry_after_ms(retry_after_ms)
    if bounded_hint is not None:
        return bounded_hint / 1000
    exponent = min(max(consecutive_failures - 1, 0), 30)
    ceiling = min(MAX_RETRY_DELAY_SECONDS, BASE_RETRY_DELAY_SECONDS * (2**exponent))
    return random.uniform(ceiling / 2, ceiling)


def _pause_probe_delay_seconds(consecutive_failures: int) -> float:
    """Double from the max retry delay per failure up to 5 minutes, or that delay when longer, with jitter."""
    exponent = min(max(consecutive_failures - 1, 0), 30)
    maximum = max(MAX_RETRY_DELAY_SECONDS, MAX_PAUSE_PROBE_DELAY_SECONDS)
    ceiling = min(maximum, MAX_RETRY_DELAY_SECONDS * (2**exponent))
    return random.uniform(ceiling / 2, ceiling)


def _bounded_retry_after_ms(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    if value < 0 or value > MAX_RETRY_AFTER_MS:
        return None
    return value


def _pause_reason(error: BaseException) -> PauseCause:
    if isinstance(error, DeliverySendError):
        return error.pause_reason
    if isinstance(error, SdkError):
        if error.code == "process_ownership_error":
            return "ownership"
        if error.code.startswith("persistent_") or error.code.startswith("persistence_"):
            return "storage"
    return "internal"


def _saturating_add(value: int, increment: int) -> int:
    return min(MAX_HEALTH_COUNTER, value + max(0, increment))
