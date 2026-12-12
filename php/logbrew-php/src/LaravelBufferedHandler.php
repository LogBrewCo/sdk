<?php

declare(strict_types=1);

namespace LogBrew;

use Monolog\Handler\HandlerInterface;
use Monolog\Handler\HandlerWrapper;
use Monolog\LogRecord;
use Throwable;
use WeakMap;

/**
 * Keeps Laravel channel records in the client queue and sends them after the response.
 *
 * The buffer is sent when the current Laravel application terminates (after the response under
 * PHP-FPM and Octane, and when an Artisan command ends), before a queue worker polls for its next
 * job, when the PHP process shuts down, and at once when it holds a full buffer.
 *
 * @internal LaravelLoggerFactory creates it.
 */
final class LaravelBufferedHandler extends HandlerWrapper
{
    private const FACADE = 'Illuminate\Support\Facades\Facade';
    private const QUEUE_LOOPING = 'Illuminate\Queue\Events\Looping';

    /** @var WeakMap<object, true> */
    private WeakMap $scheduledApplications;
    private bool $shutdownRegistered = false;
    private bool $lastDeliveryFailed = false;

    public function __construct(
        HandlerInterface $handler,
        private readonly LogBrewClient $client,
        private readonly Transport $transport,
        private readonly int $bufferSize
    ) {
        parent::__construct($handler);
        $this->scheduledApplications = new WeakMap();
        $application = self::application();
        if (is_object($application) && method_exists($application, 'make')) {
            try {
                $events = $application->make('events');
            } catch (Throwable) {
                return;
            }
            if (is_object($events) && method_exists($events, 'listen')) {
                $events->listen(self::QUEUE_LOOPING, function (): void {
                    $this->flush();
                });
            }
        }
    }

    public function handle(LogRecord $record): bool
    {
        $handled = parent::handle($record);
        $this->buffered();
        return $handled;
    }

    public function handleBatch(array $records): void
    {
        parent::handleBatch($records);
        $this->buffered();
    }

    /**
     * Send every buffered record now. Delivery failures stay inside the SDK.
     */
    public function flush(): void
    {
        if ($this->client->pendingEvents() === 0) {
            return;
        }
        try {
            $this->client->flush($this->transport);
            $this->lastDeliveryFailed = false;
        } catch (Throwable) {
            // The client keeps the failed batch and sends it first on the next flush.
            $this->lastDeliveryFailed = true;
        }
    }

    public function close(): void
    {
        $this->flush();
        parent::close();
    }

    public function reset(): void
    {
        parent::reset();
        // Octane resets channels when the next request starts, so send after that response instead of now.
        if ($this->client->pendingEvents() > 0) {
            $this->schedule();
        }
    }

    private function buffered(): void
    {
        // After a failed send, wait for the next lifecycle flush so a down endpoint never slows each log call.
        if ($this->client->pendingEvents() >= $this->bufferSize && !$this->lastDeliveryFailed) {
            $this->flush();
        }
        if ($this->client->pendingEvents() > 0) {
            $this->schedule();
        }
    }

    private function schedule(): void
    {
        if (!$this->shutdownRegistered) {
            $this->shutdownRegistered = true;
            register_shutdown_function(function (): void {
                $this->flush();
            });
        }

        // Octane gives each request its own application, so register once on each application.
        $application = self::application();
        if (
            !is_object($application)
            || !method_exists($application, 'terminating')
            || isset($this->scheduledApplications[$application])
        ) {
            return;
        }
        $this->scheduledApplications[$application] = true;
        $application->terminating(function (): void {
            $this->flush();
        });
    }

    private static function application(): mixed
    {
        if (!class_exists(self::FACADE)) {
            return null;
        }
        $facade = self::FACADE;
        return $facade::getFacadeApplication();
    }
}
