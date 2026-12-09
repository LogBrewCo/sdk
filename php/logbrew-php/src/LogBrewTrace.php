<?php

declare(strict_types=1);

namespace LogBrew;

/**
 * Lightweight request-local trace scope for synchronous PHP handlers.
 *
 * The outermost active scope is one request or job. Logs that the client sends
 * inside it become breadcrumbs, and its issues carry the newest 64 of them.
 *
 * @phpstan-import-type Metadata from LogBrewClient
 * @phpstan-import-type IssueBreadcrumb from IssueDiagnostics
 */
final class LogBrewTrace
{
    /** @var array<int, LogBrewTraceContext> */
    private static array $stack = [];

    private static int $nextScopeId = 0;

    /** @var list<IssueBreadcrumb> */
    private static array $breadcrumbs = [];

    private static bool $breadcrumbsTruncated = false;

    /** @var array{traceId: string, tags: array<string, string>}|null */
    private static ?array $requestSource = null;

    private function __construct()
    {
    }

    public static function current(): ?LogBrewTraceContext
    {
        if (self::$stack === []) {
            return null;
        }

        $context = end(self::$stack);
        return $context instanceof LogBrewTraceContext ? $context : null;
    }

    public static function activate(LogBrewTraceContext $context): LogBrewTraceScope
    {
        self::$nextScopeId++;
        self::$stack[self::$nextScopeId] = $context;
        return new LogBrewTraceScope(self::$nextScopeId);
    }

    /**
     * Run callback work while a LogBrew trace is active, restoring the previous trace in finally.
     */
    public static function withTrace(LogBrewTraceContext $context, callable $callback): mixed
    {
        $scope = self::activate($context);
        try {
            return $callback($context);
        } finally {
            $scope->close();
        }
    }

    /**
     * Merge primitive metadata with the currently active trace, when any.
     *
     * @param array<string, mixed> $metadata
     * @return Metadata
     */
    public static function metadataWithCurrentTrace(array $metadata = []): array
    {
        return self::metadataWithTrace(self::current(), $metadata);
    }

    /**
     * Merge primitive metadata with an explicit trace context.
     *
     * @param array<string, mixed> $metadata
     * @return Metadata
     */
    public static function metadataWithTrace(?LogBrewTraceContext $context, array $metadata = []): array
    {
        $copied = LogBrewClient::copyPrimitiveMetadata($metadata);
        if ($context !== null) {
            foreach ($context->metadata() as $key => $value) {
                $copied[$key] = $value;
            }
        }

        return $copied;
    }

    /**
     * Keep the visit source of the newest request, which replaces any earlier one.
     *
     * @internal
     * @param array<string, string> $tags
     */
    public static function recordRequestSource(string $traceId, array $tags): void
    {
        self::$requestSource = ['traceId' => $traceId, 'tags' => $tags];
    }

    /**
     * Add the visit source of the context's request trace under the context, so tags the app sets win.
     *
     * @internal
     */
    public static function withRequestSource(?TelemetryContext $context): ?TelemetryContext
    {
        $source = self::$requestSource;
        $trace = $context?->toArray()['trace'] ?? null;
        if ($source === null || $source['tags'] === [] || !is_array($trace) || ($trace['traceId'] ?? null) !== $source['traceId']) {
            return $context;
        }
        try {
            return TelemetryContext::merge(TelemetryContext::create()->withTags($source['tags'])->build(), $context);
        } catch (SdkError) {
            return $context;
        }
    }

    /** @internal */
    public static function removeScope(int $scopeId): bool
    {
        if (!array_key_exists($scopeId, self::$stack)) {
            return false;
        }

        unset(self::$stack[$scopeId]);
        if (self::$stack === []) {
            self::$breadcrumbs = [];
            self::$breadcrumbsTruncated = false;
        }
        return true;
    }

    /**
     * Keep a sent log as a breadcrumb of the active request or job: its level,
     * logger, and message, with control characters replaced and at most 512
     * bytes kept. Outside a scope, or for a log without usable text, do nothing.
     *
     * @internal
     * @param array<string, mixed> $log validated log attributes
     */
    public static function recordLogBreadcrumb(string $timestamp, array $log): void
    {
        $message = $log['message'] ?? null;
        $level = $log['level'] ?? null;
        $logger = $log['logger'] ?? null;
        if (self::$stack === [] || !is_string($message) || !is_string($level)) {
            return;
        }
        $message = substr(trim(preg_replace('/\p{Cc}+/u', ' ', $message) ?? ''), 0, IssueDiagnostics::MAX_BREADCRUMB_MESSAGE_LENGTH);
        while ($message !== '' && preg_match('//u', $message) !== 1) {
            $message = substr($message, 0, -1);
        }
        if (trim($message) === '') {
            return;
        }
        try {
            $breadcrumb = IssueDiagnostics::breadcrumb(
                timestamp: $timestamp,
                category: 'logging',
                type: 'debug',
                level: $level,
                message: $message,
                data: is_string($logger) ? ['logger' => $logger] : null
            );
        } catch (SdkError) {
            return;
        }
        if (count(self::$breadcrumbs) === IssueDiagnostics::MAX_BREADCRUMBS) {
            array_shift(self::$breadcrumbs);
            self::$breadcrumbsTruncated = true;
        }
        self::$breadcrumbs[] = $breadcrumb;
    }

    /**
     * Add the active scope's breadcrumbs to issue attributes that have none.
     *
     * @internal
     * @param array<string, mixed> $attributes
     * @return array<string, mixed>
     */
    public static function issueAttributesWithBreadcrumbs(array $attributes): array
    {
        if (self::$breadcrumbs === [] || array_key_exists('breadcrumbs', $attributes)) {
            return $attributes;
        }
        $attributes['breadcrumbs'] = self::$breadcrumbs;
        if (self::$breadcrumbsTruncated) {
            $attributes['breadcrumbsTruncated'] = true;
        }
        return $attributes;
    }
}
