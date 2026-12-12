<?php

declare(strict_types=1);

namespace LogBrew;

/**
 * Public PHP client for building, validating, previewing, and flushing LogBrew event batches.
 * ReleaseAttributes describes the public payload fields for a release event.
 * EnvironmentAttributes describes the public payload fields for an environment event.
 * IssueAttributes describes the public payload fields for an issue event.
 * LogAttributes describes the public payload fields for a log event.
 * SpanAttributes describes the public payload fields for a span event.
 * MetricAttributes describes the public payload fields for an explicit metric event.
 * ActionAttributes describes the public payload fields for an action event.
 *
 * @phpstan-type MetadataValue string|int|float|bool|null
 * @phpstan-type Metadata array<string, MetadataValue>
 * @phpstan-type Severity 'info'|'warning'|'error'|'critical'
 * @phpstan-type SeverityAlias 'trace'|'debug'|'warn'|'fatal'
 * @phpstan-type ReleaseAttributes array{
 *   version: string,
 *   commit?: string,
 *   notes?: string,
 *   metadata?: Metadata,
 *   context?: TelemetryContext
 * }
 * @phpstan-type EnvironmentAttributes array{
 *   name: string,
 *   region?: string,
 *   metadata?: Metadata,
 *   context?: TelemetryContext
 * }
 * @phpstan-type IssueAttributes array{
 *   title: string,
 *   level: Severity|SeverityAlias,
 *   message?: string,
 *   exception?: array{type: string, mechanism?: array{type: string, handled: bool}},
 *   exceptionChain?: array{
 *     entries: non-empty-list<array{
 *       id: int,
 *       parentId?: int,
 *       relationship: 'reported'|'cause'|'context'|'aggregate_member'|'suppressed',
 *       type: string,
 *       message?: string,
 *       messageState: 'captured'|'truncated'|'redacted'|'not_captured',
 *       module?: string,
 *       mechanism?: array{type: string, handled: bool},
 *       stackFrames?: list<array<string, mixed>>,
 *       stackFramesState: 'captured'|'truncated'|'not_captured'
 *     }>,
 *     truncated: bool
 *   },
 *   stackFrames?: list<array{
 *     filename: string,
 *     line: int,
 *     column: int,
 *     function?: string,
 *     module?: string,
 *     inApp?: bool,
 *     debugId?: string
 *   }>,
 *   breadcrumbs?: list<array{
 *     timestamp: string,
 *     category: string,
 *     type?: string,
 *     level?: string,
 *     message?: string,
 *     data?: array<string, MetadataValue>
 *   }>,
 *   breadcrumbsTruncated?: bool,
 *   metadata?: Metadata,
 *   context?: TelemetryContext
 * }
 * @phpstan-type LogAttributes array{
 *   message: string,
 *   level: Severity|SeverityAlias,
 *   logger?: string,
 *   metadata?: Metadata,
 *   context?: TelemetryContext
 * }
 * @phpstan-type SpanAttributes array{
 *   name: string,
 *   traceId: string,
 *   spanId: string,
 *   parentSpanId?: string,
 *   status: 'ok'|'error',
 *   durationMs?: int|float,
 *   metadata?: Metadata,
 *   context?: TelemetryContext
 * }
 * @phpstan-type MetricAttributes array{
 *   name: string,
 *   description?: string,
 *   kind: 'counter'|'gauge'|'histogram',
 *   value: int|float,
 *   unit: string,
 *   temporality: 'delta'|'cumulative'|'instant',
 *   metadata?: Metadata,
 *   context?: TelemetryContext
 * }
 * @phpstan-type ActionAttributes array{
 *   name: string,
 *   status: 'queued'|'running'|'success'|'failure',
 *   metadata?: Metadata,
 *   context?: TelemetryContext
 * }
 */
final class LogBrewClient
{
    public const SERVER_API_KEY_VARIABLE = 'LOGBREW_SERVER_API_KEY';
    private const DEFAULT_MAX_QUEUE_SIZE = 1_000;
    private const DEFAULT_MAX_QUEUE_BYTES = 4_194_304;
    private const DEFAULT_MAX_BATCH_EVENTS = 100;
    private const DEFAULT_MAX_BATCH_BYTES = 262_144;
    private const BATCH_SUFFIX = ']}';
    private const SEVERITY_VALUES = ['trace', 'debug', 'info', 'warn', 'warning', 'error', 'fatal', 'critical'];
    private const SPAN_STATUSES = ['ok', 'error'];
    private const ACTION_STATUSES = ['queued', 'running', 'success', 'failure'];
    private const METRIC_KINDS = ['counter', 'gauge', 'histogram'];
    private const DELTA_CUMULATIVE_TEMPORALITIES = ['delta', 'cumulative'];
    private const INSTANT_TEMPORALITY = ['instant'];
    private const NON_NEGATIVE_METRIC_KINDS = ['counter', 'histogram'];
    private const MAX_METRIC_DESCRIPTION_LENGTH = 1_024;
    private const MAX_CLIENT_REPORT_REASONS = 16;
    private const MAX_CLIENT_REPORT_COUNT = 1_000_000_000;

    /** @var list<array<string, mixed>> */
    private array $events = [];

    /** @var list<string> */
    private array $serializedEvents = [];

    /** @var list<int> */
    private array $serializedEventBytes = [];

    /** @var list<int|null> */
    private array $storedEventSequences = [];

    private int $pendingEventBytes = 0;

    private ?string $retryBatchBody = null;

    private int $retryBatchEvents = 0;

    private bool $retryBatchCarriesReport = false;

    private int $droppedEvents = 0;

    /**
     * Drops not yet sent to LogBrew; they ride in the next request as a client report.
     *
     * @var array<string, int>
     */
    private array $unreportedDrops = [];

    /**
     * Drops frozen under one report ID until a 2xx acknowledges a request that carried them.
     *
     * @var array{id:string, json:string, drops:array<string, int>}|null
     */
    private ?array $pendingReport = null;

    /** Last saved drop counts, so an unchanged state is not written again. */
    private ?string $savedReport = null;

    private ?int $reportSavedAt = null;

    /** Minimum nanoseconds between drop count saves during a drop burst. */
    private int $reportSaveInterval = 1_000_000_000;

    private bool $closed = false;

    private bool $closing = false;

    private bool $flushing = false;

    private string $batchPrefix;

    private int $batchPrefixBytes;

    /** @param array{name:string, language:string, version:string} $sdk */
    private function __construct(
        private readonly string $apiKey,
        private readonly array $sdk,
        private readonly int $maxRetries,
        private readonly int $maxQueueSize,
        private readonly int $maxQueueBytes,
        private readonly ?\Closure $onEventDropped,
        private readonly int $maxBatchEvents,
        private readonly int $maxBatchBytes,
        private readonly ?EncryptedFileEventStore $eventStore,
        private readonly ?TelemetryContext $context
    ) {
        try {
            $sdkJson = json_encode($sdk, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new SdkError('validation_error', 'sdk identity must be JSON serializable');
        }
        $this->batchPrefix = '{"sdk":' . $sdkJson . ',"events":[';
        $this->batchPrefixBytes = strlen($this->batchPrefix);
        if ($this->eventStore !== null) {
            $this->recoverPersistedEvents();
        }
    }

    /**
     * Create a client from public SDK identity, retry, and API key settings.
     * A null or blank $apiKey reads LOGBREW_SERVER_API_KEY.
     */
    public static function create(
        ?string $apiKey,
        string $sdkName,
        string $sdkVersion,
        int $maxRetries = 2,
        int $maxQueueSize = self::DEFAULT_MAX_QUEUE_SIZE,
        int $maxQueueBytes = self::DEFAULT_MAX_QUEUE_BYTES,
        ?callable $onEventDropped = null,
        int $maxBatchEvents = self::DEFAULT_MAX_BATCH_EVENTS,
        int $maxBatchBytes = self::DEFAULT_MAX_BATCH_BYTES,
        ?EncryptedFileEventStore $eventStore = null,
        ?TelemetryContext $context = null,
        bool $captureRuntimeContext = true
    ): self {
        $apiKey = self::resolveServerApiKey($apiKey);
        self::requireNonEmpty('sdk_name', $sdkName);
        self::requireNonEmpty('sdk_version', $sdkVersion);
        if ($maxRetries < 0) {
            throw new SdkError('validation_error', 'maxRetries must be non-negative');
        }
        if ($maxQueueSize <= 0) {
            throw new SdkError('validation_error', 'maxQueueSize must be greater than zero');
        }
        if ($maxQueueBytes <= 0) {
            throw new SdkError('validation_error', 'maxQueueBytes must be greater than zero');
        }
        if ($maxBatchEvents <= 0) {
            throw new SdkError('validation_error', 'maxBatchEvents must be greater than zero');
        }
        if ($maxBatchBytes <= 0) {
            throw new SdkError('validation_error', 'maxBatchBytes must be greater than zero');
        }

        $resolvedContext = TelemetryContext::merge(self::environmentContext(), $context);
        if ($captureRuntimeContext) {
            $resolvedContext = TelemetryContext::merge(TelemetryContext::runtimeDefaults(), $resolvedContext);
        }

        return new self(
            $apiKey,
            [
                'name' => $sdkName,
                'language' => 'php',
                'version' => $sdkVersion,
            ],
            $maxRetries,
            $maxQueueSize,
            $maxQueueBytes,
            $onEventDropped === null ? null : \Closure::fromCallable($onEventDropped),
            $maxBatchEvents,
            $maxBatchBytes,
            $eventStore,
            $resolvedContext
        );
    }

    /**
     * Return the queued event count currently buffered in memory.
     */
    public function pendingEvents(): int
    {
        return count($this->events);
    }

    /**
     * Return the compact serialized bytes currently retained for queued events.
     */
    public function pendingEventBytes(): int
    {
        return $this->pendingEventBytes;
    }

    /**
     * Return the cumulative number of events rejected by queue pressure.
     */
    public function droppedEvents(): int
    {
        return $this->droppedEvents;
    }

    /**
     * Explicitly discard current in-memory and persisted events without sending them.
     */
    public function purgePersistedEvents(): void
    {
        if ($this->eventStore === null) {
            throw new SdkError('persistent_queue_error', 'client has no persistent event store');
        }
        if ($this->closed || $this->closing || $this->flushing) {
            throw new SdkError('shutdown_error', 'client cannot purge persistent events in its current state');
        }
        $this->eventStore->purge();
        $this->events = [];
        $this->serializedEvents = [];
        $this->serializedEventBytes = [];
        $this->storedEventSequences = [];
        $this->pendingEventBytes = 0;
        $this->retryBatchBody = null;
        $this->retryBatchEvents = 0;
    }

    /**
     * Return the queued event batch as stable, pretty-printed JSON.
     */
    public function previewJson(): string
    {
        $payload = json_encode(['sdk' => $this->sdk, 'events' => $this->events], JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR);
        return $payload;
    }

    /** @param ReleaseAttributes $attributes */
    public function release(string $id, string $timestamp, array $attributes): void
    {
        $this->pushEvent('release', $id, $timestamp, $this->validateRelease($attributes), self::eventContext($attributes));
    }

    /** @param EnvironmentAttributes $attributes */
    public function environment(string $id, string $timestamp, array $attributes): void
    {
        $this->pushEvent('environment', $id, $timestamp, $this->validateEnvironment($attributes), self::eventContext($attributes));
    }

    /** @param IssueAttributes $attributes */
    public function issue(string $id, string $timestamp, array $attributes): void
    {
        $this->pushEvent(
            'issue',
            $id,
            $timestamp,
            LogBrewTrace::issueAttributesWithBreadcrumbs($this->validateIssue($attributes)),
            self::eventContext($attributes)
        );
    }

    /** @param LogAttributes $attributes */
    public function log(string $id, string $timestamp, array $attributes): void
    {
        $validated = $this->validateLog($attributes);
        $this->pushEvent('log', $id, $timestamp, $validated, self::eventContext($attributes));
        LogBrewTrace::recordLogBreadcrumb($timestamp, $validated);
    }

    /** @param SpanAttributes $attributes */
    public function span(string $id, string $timestamp, array $attributes): void
    {
        $this->pushEvent('span', $id, $timestamp, $this->validateSpan($attributes), self::eventContext($attributes));
    }

    /** @param MetricAttributes $attributes */
    public function metric(string $id, string $timestamp, array $attributes): void
    {
        $this->pushEvent('metric', $id, $timestamp, $this->validateMetric($attributes), self::eventContext($attributes));
    }

    /** @param ActionAttributes $attributes */
    public function action(string $id, string $timestamp, array $attributes): void
    {
        $this->pushEvent('action', $id, $timestamp, $this->validateAction($attributes), self::eventContext($attributes));
    }

    /**
     * Flush queued events through a transport while preserving retry semantics.
     */
    public function flush(Transport $transport): TransportResponse
    {
        if ($this->closed) {
            throw new SdkError('shutdown_error', 'client is already shut down');
        }
        if ($this->closing) {
            throw new SdkError('shutdown_error', 'client is shutting down');
        }
        if ($this->flushing) {
            throw new SdkError('flush_error', 'flush is already in progress');
        }

        $this->flushing = true;
        try {
            return $this->flushInternal($transport);
        } finally {
            $this->flushing = false;
        }
    }

    /**
     * Flush queued events, then mark the client closed so later writes fail.
     */
    public function shutdown(Transport $transport): TransportResponse
    {
        if ($this->closed) {
            throw new SdkError('shutdown_error', 'client is already shut down');
        }
        if ($this->closing) {
            throw new SdkError('shutdown_error', 'client is shutting down');
        }
        if ($this->flushing) {
            throw new SdkError('flush_error', 'flush is already in progress');
        }

        $this->closing = true;
        $this->flushing = true;
        try {
            try {
                $response = $this->flushInternal($transport);
            } finally {
                $this->saveClientReport(true);
            }
            $this->eventStore?->close();
            $this->closed = true;
            return $response;
        } finally {
            $this->flushing = false;
            $this->closing = false;
        }
    }

    /** @param array<string, mixed> $attributes */
    private function pushEvent(
        string $type,
        string $id,
        string $timestamp,
        array $attributes,
        ?TelemetryContext $eventContext
    ): void
    {
        if ($this->closed) {
            throw new SdkError('shutdown_error', 'client is already shut down');
        }
        if ($this->closing) {
            throw new SdkError('shutdown_error', 'client is shutting down');
        }
        self::requireNonEmpty('event id', $id);
        self::requireTimestamp($timestamp);
        $ambientContext = LogBrewTelemetry::currentContext();
        $activeTrace = LogBrewTrace::current();
        if ($activeTrace !== null) {
            $ambientContext = TelemetryContext::withTrace($ambientContext, $activeTrace);
        }
        $mergedContext = LogBrewTrace::withRequestSource(TelemetryContext::merge(
            TelemetryContext::merge($this->context, $ambientContext),
            $eventContext
        ));
        if ($mergedContext !== null) {
            $attributes['context'] = $mergedContext->toArray();
        }
        $event = [
            'type' => $type,
            'id' => $id,
            'timestamp' => $timestamp,
            'attributes' => $attributes,
        ];
        $fatal = self::isFatalEvent($event);
        if (!$fatal && count($this->events) >= $this->maxQueueSize) {
            $this->recordDroppedEvent($id, $type, 'queue_overflow');
            return;
        }

        try {
            $eventJson = json_encode($event, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new SdkError('validation_error', 'event must be JSON serializable');
        }
        $eventBytes = strlen($eventJson);
        if (
            $eventBytes > $this->maxQueueBytes
            || $this->batchPrefixBytes + $eventBytes + strlen(self::BATCH_SUFFIX) > $this->maxBatchBytes
        ) {
            $this->recordDroppedEvent($id, $type, 'event_too_large');
            return;
        }
        $evictable = [];
        if ($this->overflows(count($this->events), $this->pendingEventBytes + $eventBytes)) {
            $evictable = $fatal ? $this->fatalEvictionIndexes($eventBytes) : [];
            if ($evictable === []) {
                $this->recordDroppedEvent($id, $type, 'queue_overflow');
                return;
            }
        }

        $evicted = [];
        try {
            if ($this->eventStore !== null && $evictable !== []) {
                $this->replacePersistedEvents($evictable, $event, $eventJson, $evicted);
                return;
            }
            foreach (array_reverse($evictable) as $index) {
                array_unshift($evicted, $this->removeQueuedEvent($index));
            }
            $storedSequence = $this->eventStore?->append($eventJson);
            $this->events[] = $event;
            $this->serializedEvents[] = $eventJson;
            $this->serializedEventBytes[] = $eventBytes;
            $this->storedEventSequences[] = $storedSequence;
            $this->pendingEventBytes += $eventBytes;
        } finally {
            // Report evictions only after admission so drop callbacks cannot refill the freed room.
            foreach ($evicted as $evictedEvent) {
                $this->recordDroppedEvent($evictedEvent['id'], $evictedEvent['type'], 'evicted_for_fatal');
            }
        }
    }

    private function overflows(int $events, int $bytes): bool
    {
        return $events >= $this->maxQueueSize || $bytes > $this->maxQueueBytes;
    }

    /** @param array<string, mixed> $event */
    private static function isFatalEvent(array $event): bool
    {
        $attributes = $event['attributes'] ?? null;
        return ($event['type'] ?? null) === 'issue' && is_array($attributes) && ($attributes['level'] ?? null) === 'critical';
    }

    /** @param array<string, mixed> $event */
    private static function eventField(array $event, string $field): string
    {
        $value = $event[$field] ?? null;
        return is_string($value) ? $value : '';
    }

    /**
     * Returns the oldest events that are not crash reports and are not in the batch being sent or
     * retried, only when removing them makes room.
     *
     * @return list<int>
     */
    private function fatalEvictionIndexes(int $eventBytes): array
    {
        $indexes = [];
        $events = count($this->events);
        $bytes = $this->pendingEventBytes + $eventBytes;
        for ($index = $this->retryBatchEvents; $index < count($this->events) && $this->overflows($events, $bytes); $index++) {
            if (!self::isFatalEvent($this->events[$index])) {
                $indexes[] = $index;
                $events--;
                $bytes -= $this->serializedEventBytes[$index];
            }
        }
        return $this->overflows($events, $bytes) ? [] : $indexes;
    }

    /**
     * Remove the newer evicted events first, then atomically overwrite the oldest one with the crash
     * report, so the stored queue stays within its bounds if the process stops at any step.
     *
     * @param non-empty-list<int> $indexes
     * @param array<string, mixed> $event
     * @param list<array{type:string, id:string}> $evicted
     */
    private function replacePersistedEvents(array $indexes, array $event, string $eventJson, array &$evicted): void
    {
        $oldest = $indexes[0];
        foreach (array_reverse(array_slice($indexes, 1)) as $index) {
            $this->eventStore?->remove($this->persistedSequence($index));
            array_unshift($evicted, $this->removeQueuedEvent($index));
        }
        $this->eventStore?->replace($this->persistedSequence($oldest), $eventJson);
        array_unshift($evicted, self::eventIdentity($this->events[$oldest]));
        $this->pendingEventBytes += strlen($eventJson) - $this->serializedEventBytes[$oldest];
        array_splice($this->events, $oldest, 1, [$event]);
        array_splice($this->serializedEvents, $oldest, 1, [$eventJson]);
        array_splice($this->serializedEventBytes, $oldest, 1, [strlen($eventJson)]);
    }

    private function persistedSequence(int $index): int
    {
        return $this->storedEventSequences[$index]
            ?? throw new SdkError('persistent_queue_error', 'persistent event sequence is unavailable');
    }

    /** @return array{type:string, id:string} */
    private function removeQueuedEvent(int $index): array
    {
        $identity = self::eventIdentity($this->events[$index]);
        $this->pendingEventBytes -= $this->serializedEventBytes[$index];
        array_splice($this->events, $index, 1);
        array_splice($this->serializedEvents, $index, 1);
        array_splice($this->serializedEventBytes, $index, 1);
        array_splice($this->storedEventSequences, $index, 1);
        return $identity;
    }

    /**
     * @param array<string, mixed> $event
     * @return array{type:string, id:string}
     */
    private static function eventIdentity(array $event): array
    {
        return ['type' => self::eventField($event, 'type'), 'id' => self::eventField($event, 'id')];
    }

    private function recordDroppedEvent(string $eventId, string $eventType, string $reason): void
    {
        if ($this->droppedEvents < PHP_INT_MAX) {
            $this->droppedEvents++;
        }
        $firstOfReason = !isset($this->unreportedDrops[$reason]);
        $this->unreportedDrops[$reason] = min(self::MAX_CLIENT_REPORT_COUNT, ($this->unreportedDrops[$reason] ?? 0) + 1);
        $this->saveClientReport($firstOfReason);
        if ($this->onEventDropped === null) {
            return;
        }

        try {
            ($this->onEventDropped)(new DroppedEvent(
                $eventId,
                $eventType,
                $reason,
                $this->droppedEvents,
                count($this->events),
                $this->pendingEventBytes
            ));
        } catch (\Throwable) {
            // Application callbacks must not affect telemetry capture or app behavior.
        }
    }

    private function flushInternal(Transport $transport): TransportResponse
    {
        $this->eventStore?->assertUsableByCurrentProcess();
        if ($this->events === []) {
            return new TransportResponse(204, 0, 0);
        }

        $remainingEvents = count($this->events);
        $attempts = 0;
        $batches = 0;
        $statusCode = 204;

        $retryBatchBody = $this->retryBatchBody;
        if ($retryBatchBody !== null) {
            $this->stagePersistentBatch($this->retryBatchEvents, $retryBatchBody);
            $response = $this->sendBatch($transport, $retryBatchBody);
            $retryBatchEvents = $this->retryBatchEvents;
            $this->acknowledge($retryBatchEvents);
            $this->retryBatchBody = null;
            $this->retryBatchEvents = 0;
            $this->clearReportAfterAcknowledgement();
            $remainingEvents -= $retryBatchEvents;
            $attempts += $response->attempts;
            $batches++;
            $statusCode = $response->statusCode;
        }

        while ($remainingEvents > 0) {
            $batch = $this->nextBatch(min($remainingEvents, $this->maxBatchEvents));
            $this->stagePersistentBatch($batch['events'], $batch['body']);
            // Record the batch before sending so a failed send retries it and fatal eviction skips it.
            $this->retryBatchBody = $batch['body'];
            $this->retryBatchEvents = $batch['events'];
            $this->retryBatchCarriesReport = $batch['report'];
            $response = $this->sendBatch($transport, $batch['body']);
            $this->acknowledge($batch['events']);
            $this->retryBatchBody = null;
            $this->retryBatchEvents = 0;
            $this->clearReportAfterAcknowledgement();
            $remainingEvents -= $batch['events'];
            $attempts += $response->attempts;
            $batches++;
            $statusCode = $response->statusCode;
        }

        return new TransportResponse($statusCode, $attempts, $batches);
    }

    private function stagePersistentBatch(int $events, string $body): void
    {
        if ($this->eventStore === null) {
            return;
        }
        $sequences = array_slice($this->storedEventSequences, 0, $events);
        if (in_array(null, $sequences, true)) {
            throw new SdkError('persistent_queue_error', 'persistent event sequence is unavailable');
        }
        /** @var list<int> $sequences */
        $this->eventStore->stageBatch($sequences, $body);
    }

    /** @return array{body:string, events:int, report:bool} */
    private function nextBatch(int $maxEvents): array
    {
        $report = $this->pendingClientReport();
        if ($report !== null) {
            $suffix = '],"client_report":' . $report . '}';
            $events = $this->fitBatch($maxEvents, $suffix);
            if ($events > 0) {
                // A report never pushes a request over maxBatchBytes; it waits for a request with room.
                return ['body' => $this->batchBody($events, $suffix), 'events' => $events, 'report' => true];
            }
        }
        $events = $this->fitBatch($maxEvents, self::BATCH_SUFFIX);
        if ($events === 0) {
            throw new SdkError('transport_error', 'queued event cannot fit the configured batch byte limit');
        }

        return ['body' => $this->batchBody($events, self::BATCH_SUFFIX), 'events' => $events, 'report' => false];
    }

    private function fitBatch(int $maxEvents, string $suffix): int
    {
        $bodyBytes = $this->batchPrefixBytes + strlen($suffix);
        $events = 0;
        for ($index = 0; $index < $maxEvents; $index++) {
            $separatorBytes = $events === 0 ? 0 : 1;
            $nextBodyBytes = $bodyBytes + $separatorBytes + $this->serializedEventBytes[$index];
            if ($nextBodyBytes > $this->maxBatchBytes) {
                break;
            }
            $bodyBytes = $nextBodyBytes;
            $events++;
        }
        return $events;
    }

    private function batchBody(int $events, string $suffix): string
    {
        return $this->batchPrefix . implode(',', array_slice($this->serializedEvents, 0, $events)) . $suffix;
    }

    /**
     * Freeze unreported drops under one stable report ID, so every resend of them is counted once.
     */
    private function pendingClientReport(): ?string
    {
        if ($this->pendingReport === null && $this->unreportedDrops !== []) {
            $drops = array_slice($this->unreportedDrops, 0, self::MAX_CLIENT_REPORT_REASONS, true);
            $this->unreportedDrops = array_diff_key($this->unreportedDrops, $drops);
            $id = bin2hex(random_bytes(16));
            $this->pendingReport = [
                'id' => $id,
                'json' => json_encode(['report_id' => $id, 'dropped_events' => $drops], JSON_THROW_ON_ERROR),
                'drops' => $drops,
            ];
            // Saved before the request is stored, so a stop in between can undercount but never count twice.
            $this->saveClientReport(true);
        }
        return $this->pendingReport['json'] ?? null;
    }

    private function clearReportAfterAcknowledgement(): void
    {
        // Drops recorded while the request was in flight stay unreported and get a new report ID.
        if ($this->retryBatchCarriesReport) {
            $this->pendingReport = null;
            $this->retryBatchCarriesReport = false;
            $this->saveClientReport(true);
        }
    }

    /**
     * Keep drop counts across restarts: at once for a new reason or report, otherwise at most once a second.
     */
    private function saveClientReport(bool $immediately): void
    {
        if ($this->eventStore === null) {
            return;
        }
        $now = (int) hrtime(true);
        if (!$immediately && $this->reportSavedAt !== null && $now - $this->reportSavedAt < $this->reportSaveInterval) {
            return;
        }
        $this->reportSavedAt = $now;
        $state = [];
        if ($this->pendingReport !== null) {
            $state['pending'] = ['report_id' => $this->pendingReport['id'], 'dropped_events' => $this->pendingReport['drops']];
        }
        if ($this->unreportedDrops !== []) {
            $state['unreported'] = $this->unreportedDrops;
        }
        try {
            $encoded = $state === [] ? null : json_encode($state, JSON_THROW_ON_ERROR);
            if ($encoded !== $this->savedReport) {
                $this->eventStore->saveClientReport($encoded);
                $this->savedReport = $encoded;
            }
        } catch (\Throwable) {
            // Drop counts are advisory: a failed save keeps them in memory and never blocks capture.
        }
    }

    private function loadClientReport(EncryptedFileEventStore $eventStore): void
    {
        try {
            $saved = $eventStore->loadClientReport();
            $state = $saved === null ? null : json_decode($saved, true, 8, JSON_THROW_ON_ERROR);
        } catch (\Throwable) {
            // Unreadable saved counts are ignored, never fatal.
            return;
        }
        $this->savedReport = $saved;
        if (!is_array($state)) {
            return;
        }
        $this->unreportedDrops = self::validClientReportCounts($state['unreported'] ?? null);
        $pending = $state['pending'] ?? null;
        $drops = self::validClientReportCounts(is_array($pending) ? ($pending['dropped_events'] ?? null) : null);
        $id = is_array($pending) ? ($pending['report_id'] ?? null) : null;
        if (is_string($id) && preg_match('/^[A-Za-z0-9_-]{16,64}$/D', $id) === 1 && $drops !== []) {
            $this->pendingReport = [
                'id' => $id,
                'json' => json_encode(['report_id' => $id, 'dropped_events' => $drops], JSON_THROW_ON_ERROR),
                'drops' => $drops,
            ];
            $this->retryBatchCarriesReport = $this->retryBatchBody !== null
                && str_contains($this->retryBatchBody, '"report_id":"' . $id . '"');
        }
    }

    /** @return array<string, int> */
    private static function validClientReportCounts(mixed $counts): array
    {
        if (!is_array($counts)) {
            return [];
        }
        $valid = [];
        foreach ($counts as $reason => $count) {
            if (
                is_string($reason)
                && preg_match('/^[a-z][a-z0-9_]{0,63}$/D', $reason) === 1
                && is_int($count)
                && $count >= 1
                && $count <= self::MAX_CLIENT_REPORT_COUNT
            ) {
                $valid[$reason] = $count;
            }
        }

        return array_slice($valid, 0, self::MAX_CLIENT_REPORT_REASONS, true);
    }

    private function acknowledge(int $events): void
    {
        if ($this->eventStore !== null) {
            $sequences = array_slice($this->storedEventSequences, 0, $events);
            if (in_array(null, $sequences, true)) {
                throw new SdkError('persistent_queue_error', 'persistent event sequence is unavailable');
            }
            /** @var list<int> $sequences */
            $this->eventStore->acknowledge($sequences);
        }
        $acknowledgedBytes = array_sum(array_slice($this->serializedEventBytes, 0, $events));
        array_splice($this->events, 0, $events);
        array_splice($this->serializedEvents, 0, $events);
        array_splice($this->serializedEventBytes, 0, $events);
        array_splice($this->storedEventSequences, 0, $events);
        $this->pendingEventBytes -= $acknowledgedBytes;
    }

    private function recoverPersistedEvents(): void
    {
        if ($this->eventStore === null) {
            return;
        }
        $snapshot = $this->eventStore->recover($this->maxQueueSize, $this->maxQueueBytes);
        foreach ($snapshot['events'] as $record) {
            $event = $this->decodePersistedEvent($record['json']);
            $eventBytes = strlen($record['json']);
            $this->events[] = $event;
            $this->serializedEvents[] = $record['json'];
            $this->serializedEventBytes[] = $eventBytes;
            $this->storedEventSequences[] = $record['sequence'];
            $this->pendingEventBytes += $eventBytes;
        }
        $retry = $snapshot['retry'];
        if ($retry !== null) {
            $retryEvents = count($retry['sequences']);
            $expectedSequences = array_slice($this->storedEventSequences, 0, $retryEvents);
            if ($expectedSequences !== $retry['sequences']) {
                throw new SdkError('persistent_queue_error', 'persistent retry batch does not match the SDK queue');
            }
            $this->retryBatchBody = $retry['body'];
            $this->retryBatchEvents = $retryEvents;
        }
        $this->loadClientReport($this->eventStore);
    }

    /** @return array<string, mixed> */
    private function decodePersistedEvent(string $eventJson): array
    {
        try {
            $decoded = json_decode($eventJson, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new SdkError('persistent_queue_error', 'persistent event storage contains invalid event JSON');
        }
        if (!is_array($decoded) || array_keys($decoded) !== ['type', 'id', 'timestamp', 'attributes']) {
            throw new SdkError('persistent_queue_error', 'persistent event storage contains invalid events');
        }

        $type = $decoded['type'] ?? null;
        $id = $decoded['id'] ?? null;
        $timestamp = $decoded['timestamp'] ?? null;
        $rawAttributes = $decoded['attributes'] ?? null;
        if (!is_string($type) || !is_string($id) || !is_string($timestamp) || !is_array($rawAttributes)) {
            throw new SdkError('persistent_queue_error', 'persistent event storage contains invalid events');
        }

        $attributes = [];
        foreach ($rawAttributes as $key => $value) {
            if (!is_string($key)) {
                throw new SdkError('persistent_queue_error', 'persistent event storage contains invalid events');
            }
            $attributes[$key] = $value;
        }
        if (!self::persistedAttributesHaveExpectedTypes($type, $attributes)) {
            throw new SdkError('persistent_queue_error', 'persistent event storage contains invalid events');
        }
        try {
            self::requireNonEmpty('event id', $id);
            self::requireTimestamp($timestamp);
            $validatedAttributes = $this->validatePersistedAttributes($type, $attributes);
        } catch (SdkError) {
            throw new SdkError('persistent_queue_error', 'persistent event storage contains invalid events');
        }
        if ($validatedAttributes !== $attributes) {
            throw new SdkError('persistent_queue_error', 'persistent event storage contains invalid events');
        }

        return [
            'type' => $type,
            'id' => $id,
            'timestamp' => $timestamp,
            'attributes' => $validatedAttributes,
        ];
    }

    /** @param array<string, mixed> $attributes */
    private static function persistedAttributesHaveExpectedTypes(string $type, array $attributes): bool
    {
        $stringFields = match ($type) {
            'release' => ['version', 'commit', 'notes'],
            'environment' => ['name', 'region'],
            'issue' => ['title', 'level', 'message'],
            'log' => ['message', 'level', 'logger'],
            'span' => ['name', 'traceId', 'spanId', 'parentSpanId', 'status'],
            'metric' => ['name', 'description', 'kind', 'unit', 'temporality'],
            'action' => ['name', 'status'],
            default => [],
        };
        if ($stringFields === []) {
            return false;
        }
        foreach ($stringFields as $field) {
            if (array_key_exists($field, $attributes) && !is_string($attributes[$field])) {
                return false;
            }
        }
        if (array_key_exists('durationMs', $attributes) && !is_int($attributes['durationMs']) && !is_float($attributes['durationMs'])) {
            return false;
        }
        if (array_key_exists('value', $attributes) && !is_int($attributes['value']) && !is_float($attributes['value'])) {
            return false;
        }
        if (array_key_exists('metadata', $attributes)
            && (!is_array($attributes['metadata']) || !self::metadataHasExpectedTypes($attributes['metadata']))) {
            return false;
        }
        return !array_key_exists('context', $attributes) || is_array($attributes['context']);
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function validatePersistedAttributes(string $type, array $attributes): array
    {
        $context = null;
        if (array_key_exists('context', $attributes)) {
            if (!is_array($attributes['context'])) {
                throw new SdkError('validation_error', 'event context must be an object');
            }
            $context = TelemetryContext::fromArray($attributes['context'])->toArray();
            unset($attributes['context']);
        }

        $validated = match ($type) {
            'release' => $this->validateRelease($attributes),
            'environment' => $this->validateEnvironment($attributes),
            'issue' => $this->validateIssue($attributes),
            'log' => $this->validateLog($attributes),
            'span' => $this->validateSpan($attributes),
            'metric' => $this->validateMetric($attributes),
            'action' => $this->validateAction($attributes),
            default => throw new SdkError('validation_error', 'event type is unsupported'),
        };
        if ($context !== null) {
            $validated['context'] = $context;
        }
        return $validated;
    }

    /** @param array<string, mixed> $attributes */
    private static function eventContext(array $attributes): ?TelemetryContext
    {
        if (!array_key_exists('context', $attributes)) {
            return null;
        }
        if (!$attributes['context'] instanceof TelemetryContext) {
            throw new SdkError('validation_error', 'event context must be a TelemetryContext');
        }
        return $attributes['context'];
    }

    private function sendBatch(Transport $transport, string $body): TransportResponse
    {
        $maxAttempts = $this->maxRetries + 1;

        for ($attempt = 1; $attempt <= $maxAttempts; $attempt++) {
            try {
                $response = $transport->send($this->apiKey, $body);
                if ($response->statusCode === 401) {
                    throw new SdkError('unauthenticated', 'transport rejected the API key');
                }
                if ($response->statusCode >= 200 && $response->statusCode < 300) {
                    return new TransportResponse($response->statusCode, $attempt);
                }
                if ($response->statusCode >= 500 && $attempt < $maxAttempts) {
                    continue;
                }
                throw new SdkError('transport_error', sprintf('unexpected transport status %d', $response->statusCode));
            } catch (TransportError $error) {
                if ($error->retryable && $attempt < $maxAttempts) {
                    continue;
                }
                if ($error->codeName === 'network_failure') {
                    throw new SdkError('network_failure', 'transport network request failed');
                }
                throw new SdkError('transport_error', 'transport request failed');
            }
        }

        throw new SdkError('transport_error', 'exhausted retries');
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function validateRelease(array $attributes): array
    {
        $version = self::requireStringAttribute($attributes, 'version', 'release version');
        $commit = self::optionalStringAttribute($attributes, 'commit', 'release commit', true);
        $notes = self::optionalStringAttribute($attributes, 'notes', 'release notes');

        return $this->withMetadata(array_filter([
            'version' => $version,
            'commit' => $commit,
            'notes' => $notes,
        ], static fn (mixed $value): bool => $value !== null), $attributes['metadata'] ?? null);
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function validateEnvironment(array $attributes): array
    {
        $name = self::requireStringAttribute($attributes, 'name', 'environment name');
        $region = self::optionalStringAttribute($attributes, 'region', 'environment region');
        return $this->withMetadata(array_filter([
            'name' => $name,
            'region' => $region,
        ], static fn (mixed $value): bool => $value !== null), $attributes['metadata'] ?? null);
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function validateIssue(array $attributes): array
    {
        return IssueDiagnostics::validateIssueAttributes($attributes);
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function validateLog(array $attributes): array
    {
        $message = self::requireStringAttribute($attributes, 'message', 'log message');
        $level = self::normalizeSeverity('log level', self::requireStringAttribute($attributes, 'level', 'log level'));
        $logger = self::optionalStringAttribute($attributes, 'logger', 'log logger');
        return $this->withMetadata(array_filter([
            'message' => $message,
            'level' => $level,
            'logger' => $logger,
        ], static fn (mixed $value): bool => $value !== null), $attributes['metadata'] ?? null);
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function validateSpan(array $attributes): array
    {
        $name = self::requireStringAttribute($attributes, 'name', 'span name');
        $traceId = self::requireStringAttribute($attributes, 'traceId', 'span traceId');
        $spanId = self::requireStringAttribute($attributes, 'spanId', 'span spanId');
        $status = self::requireStringAttribute($attributes, 'status', 'span status');
        self::requireAllowedValue('span status', $status, self::SPAN_STATUSES);
        $parentSpanId = self::optionalStringAttribute($attributes, 'parentSpanId', 'span parentSpanId', true);
        $duration = null;
        if (array_key_exists('durationMs', $attributes)) {
            $duration = $attributes['durationMs'];
            if (!is_int($duration) && !is_float($duration)) {
                throw new SdkError('validation_error', 'span durationMs must be non-negative');
            }
            if ($duration < 0) {
                throw new SdkError('validation_error', 'span durationMs must be non-negative');
            }
        }
        return $this->withMetadata(array_filter([
            'name' => $name,
            'traceId' => $traceId,
            'spanId' => $spanId,
            'parentSpanId' => $parentSpanId,
            'status' => $status,
            'durationMs' => $duration,
        ], static fn (mixed $value): bool => $value !== null), $attributes['metadata'] ?? null);
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function validateMetric(array $attributes): array
    {
        $name = self::requireStringAttribute($attributes, 'name', 'metric name');
        $description = array_key_exists('description', $attributes)
            ? self::normalizeMetricDescription($attributes['description'])
            : null;
        $kind = self::requireStringAttribute($attributes, 'kind', 'metric kind');
        self::requireAllowedValue('metric kind', $kind, self::METRIC_KINDS);
        $value = self::requireFiniteNumber('metric value', $attributes['value'] ?? null);
        $unit = self::requireStringAttribute($attributes, 'unit', 'metric unit');
        $temporality = self::requireStringAttribute($attributes, 'temporality', sprintf('metric temporality for %s', $kind));
        self::requireAllowedValue(
            sprintf('metric temporality for %s', $kind),
            $temporality,
            $kind === 'gauge' ? self::INSTANT_TEMPORALITY : self::DELTA_CUMULATIVE_TEMPORALITIES
        );
        if (in_array($kind, self::NON_NEGATIVE_METRIC_KINDS, true) && $value < 0) {
            throw new SdkError('validation_error', sprintf('metric %s value must be non-negative', $kind));
        }

        return $this->withMetadata(array_filter([
            'name' => $name,
            'description' => $description,
            'kind' => $kind,
            'value' => $value,
            'unit' => $unit,
            'temporality' => $temporality,
        ], static fn (mixed $item): bool => $item !== null), $attributes['metadata'] ?? null);
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function validateAction(array $attributes): array
    {
        $name = self::requireStringAttribute($attributes, 'name', 'action name');
        $status = self::requireStringAttribute($attributes, 'status', 'action status');
        self::requireAllowedValue('action status', $status, self::ACTION_STATUSES);
        return $this->withMetadata([
            'name' => $name,
            'status' => $status,
        ], $attributes['metadata'] ?? null);
    }

    /** @param array<string, mixed> $attributes */
    private static function requireStringAttribute(array $attributes, string $field, string $label): string
    {
        $value = $attributes[$field] ?? null;
        if (!is_string($value)) {
            throw new SdkError('validation_error', sprintf('%s must be a string', $label));
        }
        self::requireNonEmpty($label, $value);

        return $value;
    }

    /** @param array<string, mixed> $attributes */
    private static function optionalStringAttribute(
        array $attributes,
        string $field,
        string $label,
        bool $nonEmpty = false
    ): ?string {
        if (!array_key_exists($field, $attributes)) {
            return null;
        }
        $value = $attributes[$field];
        if ($value === null && !$nonEmpty) {
            return null;
        }
        if (!is_string($value)) {
            throw new SdkError('validation_error', sprintf('%s must be a string', $label));
        }
        if ($nonEmpty) {
            self::requireNonEmpty($label, $value);
        }

        return $value;
    }

    /**
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    private function withMetadata(array $attributes, mixed $metadata): array
    {
        if ($metadata === null) {
            return $attributes;
        }
        if (!is_array($metadata)) {
            throw new SdkError('validation_error', 'metadata must be an object');
        }
        if (!self::metadataHasExpectedTypes($metadata)) {
            throw new SdkError('validation_error', 'metadata must contain primitive values with string keys');
        }
        $attributes['metadata'] = $metadata;
        return $attributes;
    }

    /** @param array<mixed> $metadata */
    private static function metadataHasExpectedTypes(array $metadata): bool
    {
        foreach ($metadata as $key => $value) {
            if (!is_string($key) || !self::isMetadataValue($value)) {
                return false;
            }
        }

        return true;
    }

    /**
     * Return the trimmed $apiKey when it is not blank, else the trimmed LOGBREW_SERVER_API_KEY, else null.
     */
    public static function serverApiKey(?string $apiKey): ?string
    {
        $key = $apiKey !== null && trim($apiKey) !== '' ? $apiKey : self::environmentValue(self::SERVER_API_KEY_VARIABLE);

        return $key === null ? null : trim($key);
    }

    private static function resolveServerApiKey(?string $apiKey): string
    {
        $resolved = self::serverApiKey($apiKey);
        if ($resolved === null) {
            throw new SdkError('configuration_error', sprintf('set %s or pass apiKey', self::SERVER_API_KEY_VARIABLE));
        }

        return $resolved;
    }

    /** Service, environment, and release from the LOGBREW_* variables, under any context the app passes. */
    private static function environmentContext(): ?TelemetryContext
    {
        $service = self::environmentValue('LOGBREW_SERVICE_NAME');
        $environment = self::environmentValue('LOGBREW_ENVIRONMENT');
        $release = self::environmentValue('LOGBREW_RELEASE');
        if ($service === null && $environment === null && $release === null) {
            return null;
        }
        $resource = TelemetryResource::create();
        if ($service !== null) {
            $resource->withService(trim($service));
        }
        if ($environment !== null || $release !== null) {
            $resource->withDeployment(
                $environment === null ? null : trim($environment),
                $release === null ? null : trim($release)
            );
        }

        return TelemetryContext::create()->withResource($resource->build())->build();
    }

    private static function environmentValue(string $name): ?string
    {
        foreach ([$_SERVER[$name] ?? null, $_ENV[$name] ?? null, getenv($name)] as $candidate) {
            if (is_string($candidate) && trim($candidate) !== '') {
                return $candidate;
            }
        }

        return null;
    }

    public static function requireNonEmpty(string $label, string $value): void
    {
        if (trim($value) === '') {
            throw new SdkError('validation_error', sprintf('%s must be non-empty', $label));
        }
    }

    private static function normalizeMetricDescription(mixed $value): string
    {
        if (!is_string($value)) {
            throw new SdkError(
                'validation_error',
                'metric description must be a non-blank string of at most 1024 non-control characters'
            );
        }
        $normalized = preg_replace('/^\s+|\s+$/u', '', $value);
        $length = is_string($normalized) ? preg_match_all('/./us', $normalized) : false;
        if (
            !is_string($normalized)
            || $normalized === ''
            || $length === false
            || $length > self::MAX_METRIC_DESCRIPTION_LENGTH
            || preg_match('/[\x{0000}-\x{001F}\x{007F}-\x{009F}\x{2028}\x{2029}]/u', $normalized) === 1
        ) {
            throw new SdkError(
                'validation_error',
                'metric description must be a non-blank string of at most 1024 non-control characters'
            );
        }
        return $normalized;
    }

    /**
     * Copy primitive metadata while omitting arrays, objects, resources, and non-finite floats.
     *
     * @param array<string, mixed> $metadata
     * @return Metadata
     */
    public static function copyPrimitiveMetadata(array $metadata): array
    {
        $copied = [];
        foreach ($metadata as $key => $value) {
            $stringKey = (string) $key;
            if (trim($stringKey) === '' || !self::isMetadataValue($value)) {
                continue;
            }
            $copied[$stringKey] = $value;
        }

        return $copied;
    }

    /** @phpstan-assert-if-true MetadataValue $value */
    public static function isMetadataValue(mixed $value): bool
    {
        if ($value === null || is_string($value) || is_int($value) || is_bool($value)) {
            return true;
        }

        return is_float($value) && is_finite($value);
    }

    /** @param list<string> $allowedValues */
    private static function requireAllowedValue(string $label, string $value, array $allowedValues): void
    {
        self::requireNonEmpty($label, $value);
        if (!in_array($value, $allowedValues, true)) {
            throw new SdkError('validation_error', sprintf('%s must be one of: %s', $label, implode(', ', $allowedValues)));
        }
    }

    private static function normalizeSeverity(string $label, string $value): string
    {
        self::requireAllowedValue($label, $value, self::SEVERITY_VALUES);
        return match ($value) {
            'trace', 'debug', 'info' => 'info',
            'warn', 'warning' => 'warning',
            'error' => 'error',
            'fatal', 'critical' => 'critical',
            default => 'info',
        };
    }

    private static function requireFiniteNumber(string $label, mixed $value): int|float
    {
        if (!is_int($value) && !is_float($value)) {
            throw new SdkError('validation_error', sprintf('%s must be a finite number', $label));
        }
        if (is_float($value) && !is_finite($value)) {
            throw new SdkError('validation_error', sprintf('%s must be a finite number', $label));
        }

        return $value;
    }

    private static function requireTimestamp(string $timestamp): void
    {
        self::requireNonEmpty('timestamp', $timestamp);
        $matches = [];
        if (
            preg_match(
                '/^(?<year>[0-9]{4})-(?<month>0[1-9]|1[0-2])-(?<day>0[1-9]|[12][0-9]|3[01])'
                . 'T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?'
                . '(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/D',
                $timestamp,
                $matches
            ) !== 1
            || !checkdate((int) $matches['month'], (int) $matches['day'], (int) $matches['year'])
        ) {
            throw new SdkError('validation_error', sprintf('timestamp must be a valid RFC3339 date-time: %s', $timestamp));
        }
    }
}
