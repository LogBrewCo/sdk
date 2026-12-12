<?php

declare(strict_types=1);

namespace LogBrew;

use Composer\InstalledVersions;
use InvalidArgumentException;
use Monolog\Level;
use Monolog\Logger as MonologLogger;
use RuntimeException;

/**
 * Config-cache-safe Laravel custom-channel factory that sends buffered records after the response.
 *
 * @phpstan-type MetadataInput array<string, mixed>
 * @phpstan-type LaravelChannelConfig array{
 *     driver: 'custom',
 *     via: class-string<self>,
 *     api_key: string|null,
 *     endpoint: string,
 *     timeout: float,
 *     max_retries: int,
 *     level: string,
 *     service: string,
 *     release: string,
 *     environment: string,
 *     include_exception_trace: bool,
 *     buffer_size: int
 * }
 */
final class LaravelLoggerFactory
{
    private const SDK_NAME = 'logbrew-php-laravel';

    public function __construct(private readonly ?Transport $transport = null)
    {
    }

    /**
     * Build a scalar-only channel definition that Laravel can persist with config:cache.
     *
     * @return LaravelChannelConfig
     */
    public static function configuration(
        ?string $apiKey,
        string $service = 'laravel-app',
        string $release = 'unversioned',
        string $environment = 'production',
        string $endpoint = HttpTransport::DEFAULT_ENDPOINT,
        float $timeout = 2.0,
        int $maxRetries = 0,
        string $level = 'warning',
        bool $includeExceptionTrace = false,
        int $bufferSize = 100
    ): array {
        return [
            'driver' => 'custom',
            'via' => self::class,
            'api_key' => $apiKey,
            'endpoint' => $endpoint,
            'timeout' => $timeout,
            'max_retries' => $maxRetries,
            'level' => $level,
            'service' => $service,
            'release' => $release,
            'environment' => $environment,
            'include_exception_trace' => $includeExceptionTrace,
            'buffer_size' => $bufferSize,
        ];
    }

    /**
     * Create the Laravel Monolog channel. It buffers accepted records and sends them after the response.
     *
     * @param array<string, mixed> $config
     */
    public function __invoke(array $config): MonologLogger
    {
        if (!class_exists(MonologLogger::class)) {
            throw new RuntimeException(
                'Laravel LogBrew logging requires monolog/monolog ^3.0; install it in the application.'
            );
        }

        [$client, $transport, $service, $release, $environment] = $this->delivery($config);

        $metadata = self::metadataValue($config['metadata'] ?? []);
        $metadata['framework'] = 'laravel';
        $metadata['service'] = $service;
        $metadata['release'] = $release;
        $metadata['environment'] = $environment;

        $eventIdPrefix = trim(self::stringValue($config, 'event_id_prefix', ''));
        if ($eventIdPrefix === '') {
            $eventIdPrefix = 'laravel_' . bin2hex(random_bytes(16));
        }

        $handler = new LogBrewMonologHandler(
            client: $client,
            loggerName: $service,
            eventIdPrefix: $eventIdPrefix,
            metadata: $metadata,
            includeExceptionTrace: self::boolValue($config, 'include_exception_trace', false),
            level: self::levelValue($config),
            bubble: self::boolValue($config, 'bubble', true)
        );

        $bufferSize = self::intValue($config, 'buffer_size', 100);
        if ($bufferSize < 1) {
            throw new InvalidArgumentException('Laravel LogBrew buffer_size must be at least 1.');
        }

        return new MonologLogger($service, [new LaravelBufferedHandler($handler, $client, $transport, $bufferSize)]);
    }

    /**
     * Register queue-job traces and failure issues from the same scalar channel configuration.
     *
     * Without api_key in the configuration or LOGBREW_SERVER_API_KEY in the environment,
     * this registers nothing and returns null, so the application still boots and
     * config:cache still runs where the key is not available.
     *
     * @param array<string, mixed> $config
     * @param callable(\Throwable): void|null $onCaptureError
     */
    public function registerQueueTelemetry(
        object $queue,
        array $config,
        ?callable $onCaptureError = null
    ): ?LogBrewLaravelQueueTelemetry {
        if (self::apiKey($config) === '') {
            return null;
        }
        [$client, $transport] = $this->delivery($config);
        return LogBrewLaravelQueueTelemetry::register($queue, $client, $transport, $onCaptureError);
    }

    /**
     * @param array<string, mixed> $config
     * @return array{LogBrewClient, Transport, string, string, string}
     */
    private function delivery(array $config): array
    {
        $apiKey = self::apiKey($config);
        if ($apiKey === '') {
            throw new InvalidArgumentException(
                'LOGBREW_SERVER_API_KEY must be configured when the logbrew channel is enabled.'
            );
        }
        $service = self::stringValue($config, 'service', 'laravel-app');
        $release = self::stringValue($config, 'release', 'unversioned');
        $environment = self::stringValue($config, 'environment', 'production');
        $context = TelemetryContext::create()->withResource(TelemetryResource::create()
            ->withService($service)
            ->withDeployment($environment, $release)
            ->withFramework('laravel')
            ->build())->build();
        return [
            LogBrewClient::create(
                apiKey: $apiKey,
                sdkName: self::SDK_NAME,
                sdkVersion: class_exists(InstalledVersions::class) && InstalledVersions::isInstalled('logbrew/sdk')
                    ? InstalledVersions::getPrettyVersion('logbrew/sdk') ?? 'unversioned'
                    : 'unversioned',
                maxRetries: self::intValue($config, 'max_retries', 0),
                context: $context
            ),
            $this->transport ?? new HttpTransport(
                endpoint: self::stringValue($config, 'endpoint', HttpTransport::DEFAULT_ENDPOINT),
                timeout: self::floatValue($config, 'timeout', 2.0)
            ),
            $service,
            $release,
            $environment,
        ];
    }

    /** @param array<string, mixed> $config */
    private static function apiKey(array $config): string
    {
        return trim(LogBrewClient::serverApiKey(self::stringValue($config, 'api_key', '')) ?? '');
    }

    /** @param array<string, mixed> $config */
    private static function stringValue(array $config, string $key, string $default): string
    {
        $value = $config[$key] ?? $default;
        return is_string($value) ? $value : throw new InvalidArgumentException("Laravel LogBrew {$key} must be a string.");
    }

    /** @param array<string, mixed> $config */
    private static function intValue(array $config, string $key, int $default): int
    {
        $value = $config[$key] ?? $default;
        return is_int($value) ? $value : throw new InvalidArgumentException("Laravel LogBrew {$key} must be an integer.");
    }

    /** @param array<string, mixed> $config */
    private static function floatValue(array $config, string $key, float $default): float
    {
        $value = $config[$key] ?? $default;
        if (!is_float($value) && !is_int($value)) {
            throw new InvalidArgumentException("Laravel LogBrew {$key} must be a number.");
        }

        return (float) $value;
    }

    /** @param array<string, mixed> $config */
    private static function boolValue(array $config, string $key, bool $default): bool
    {
        $value = $config[$key] ?? $default;
        return is_bool($value) ? $value : throw new InvalidArgumentException("Laravel LogBrew {$key} must be a boolean.");
    }

    /** @param array<string, mixed> $config */
    private static function levelValue(array $config): Level
    {
        $level = strtolower(self::stringValue($config, 'level', 'warning'));

        return match ($level) {
            'debug' => Level::Debug,
            'info' => Level::Info,
            'notice' => Level::Notice,
            'warning' => Level::Warning,
            'error' => Level::Error,
            'critical' => Level::Critical,
            'alert' => Level::Alert,
            'emergency' => Level::Emergency,
            default => throw new InvalidArgumentException(
                'Laravel LogBrew level must be a standard Monolog level name.'
            ),
        };
    }

    /**
     * @return MetadataInput
     */
    private static function metadataValue(mixed $value): array
    {
        if (!is_array($value)) {
            throw new InvalidArgumentException('Laravel LogBrew metadata must be an array.');
        }

        $metadata = [];
        foreach ($value as $key => $metadataValue) {
            if (!is_string($key)) {
                throw new InvalidArgumentException('Laravel LogBrew metadata keys must be strings.');
            }
            $metadata[$key] = $metadataValue;
        }

        return $metadata;
    }
}
