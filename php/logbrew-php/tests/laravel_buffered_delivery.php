<?php

declare(strict_types=1);

namespace Illuminate\Support\Facades {
    /**
     * The facade root that the Laravel channel reads to find the current application.
     */
    final class Facade
    {
        private static ?object $application = null;

        public static function setFacadeApplication(?object $application): void
        {
            self::$application = $application;
        }

        public static function getFacadeApplication(): ?object
        {
            return self::$application;
        }
    }
}

namespace {
    use Illuminate\Support\Facades\Facade;
    use LogBrew\LaravelLoggerFactory;
    use LogBrew\RecordingTransport;
    use LogBrew\TransportError;

    final class TestLaravelEvents
    {
        /** @var array<string, list<callable(): void>> */
        private array $listeners = [];

        /** @param callable(): void $listener */
        public function listen(string $event, callable $listener): void
        {
            $this->listeners[$event][] = $listener;
        }

        public function fire(string $event): void
        {
            foreach ($this->listeners[$event] ?? [] as $listener) {
                $listener();
            }
        }
    }

    final class TestLaravelApplication
    {
        public readonly TestLaravelEvents $events;

        /** @var list<callable(): void> */
        public array $terminating = [];

        public function __construct()
        {
            $this->events = new TestLaravelEvents();
        }

        public function make(string $abstract): TestLaravelEvents
        {
            assertTrue($abstract === 'events', "unexpected Laravel binding: {$abstract}");
            return $this->events;
        }

        /** @param callable(): void $callback */
        public function terminating(callable $callback): void
        {
            $this->terminating[] = $callback;
        }

        public function terminate(): void
        {
            // Laravel also runs the callbacks that a callback adds while the application terminates.
            for ($index = 0; $index < count($this->terminating); $index++) {
                ($this->terminating[$index])();
            }
        }
    }

    /** @return list<list<string>> */
    function laravelSentMessages(RecordingTransport $transport): array
    {
        $batches = [];
        foreach ($transport->sentBodies as $body) {
            $payload = testStringMap(json_decode($body, true, flags: JSON_THROW_ON_ERROR), 'Laravel batch');
            $messages = [];
            foreach (testEvents($payload, 'Laravel event') as $event) {
                $message = testAttributes($event)['message'] ?? null;
                if (!is_string($message)) {
                    throw new RuntimeException('expected Laravel log message');
                }
                $messages[] = $message;
            }
            $batches[] = $messages;
        }

        return $batches;
    }

    $bufferedConfig = LaravelLoggerFactory::configuration(apiKey: 'LOGBREW_SERVER_API_KEY', bufferSize: 3);

    // PHP-FPM: records wait for the response, then leave in one batch when the application terminates.
    $transport = RecordingTransport::alwaysAccept();
    $request = new TestLaravelApplication();
    Facade::setFacadeApplication($request);
    $logger = (new LaravelLoggerFactory($transport))($bufferedConfig);
    $logger->warning('first request record');
    $logger->warning('second request record');
    assertTrue($transport->sentBodies === [], 'expected Laravel records to wait until after the response');
    assertTrue(count($request->terminating) === 1, 'expected one Laravel terminating callback per application');
    $request->terminate();
    assertTrue(
        laravelSentMessages($transport) === [['first request record', 'second request record']],
        'expected Laravel terminate to send the request records in one batch'
    );

    // Octane: each request has its own application, the worker returns to its base application between
    // requests, and the reset when the next request starts schedules the records written in between.
    $base = new TestLaravelApplication();
    $sandbox = new TestLaravelApplication();
    Facade::setFacadeApplication($sandbox);
    $logger->warning('octane request record');
    $sandbox->terminate();
    Facade::setFacadeApplication($base);
    $logger->warning('record between requests');
    $nextSandbox = new TestLaravelApplication();
    Facade::setFacadeApplication($nextSandbox);
    $logger->reset();
    assertTrue(count($transport->sentBodies) === 2, 'expected an Octane reset to leave delivery until after the response');
    $nextSandbox->terminate();
    assertTrue(
        array_slice(laravelSentMessages($transport), 1) === [['octane request record'], ['record between requests']],
        'expected each Octane request to send its records when it terminates'
    );
    Facade::setFacadeApplication($base);
    $logger->warning('second record between requests');
    assertTrue(count($base->terminating) === 1, 'expected one terminating callback on the Octane base application');

    // Queue worker: the application never terminates, so records leave before the worker polls again.
    $transport = RecordingTransport::alwaysAccept();
    $worker = new TestLaravelApplication();
    Facade::setFacadeApplication($worker);
    $logger = (new LaravelLoggerFactory($transport))($bufferedConfig);
    $logger->error('queue job record');
    assertTrue($transport->sentBodies === [], 'expected the queue job record to wait for the next poll');
    $worker->events->fire('Illuminate\Queue\Events\Looping');
    assertTrue(laravelSentMessages($transport) === [['queue job record']], 'expected the queue worker loop to send records');

    // A full buffer leaves at once. After a failed send, records wait for the next lifecycle flush.
    Facade::setFacadeApplication(null);
    $transport = new RecordingTransport([TransportError::network('LogBrew is unavailable.')]);
    $logger = (new LaravelLoggerFactory($transport))($bufferedConfig);
    $logger->warning('record 1');
    $logger->warning('record 2');
    assertTrue($transport->sentBodies === [], 'expected a partial buffer to wait');
    $logger->warning('record 3');
    $logger->warning('record 4');
    assertTrue(count($transport->sentBodies) === 1, 'expected records after a failed send to wait for the next flush');
    $logger->close();
    assertTrue(
        laravelSentMessages($transport) === [['record 1', 'record 2', 'record 3'], ['record 1', 'record 2', 'record 3'], ['record 4']],
        'expected a full buffer to send at once and a failed batch to wait for the next flush'
    );

    // A process that exits without a Laravel terminate still sends its records from a shutdown function.
    $shutdownBodies = tempnam(sys_get_temp_dir(), 'logbrew-laravel-shutdown-');
    assertTrue(is_string($shutdownBodies), 'expected a Laravel shutdown output file');
    runCommand(__DIR__, [PHP_BINARY, __DIR__ . '/laravel_shutdown_child.php', $shutdownBodies]);
    $shutdownBody = (string) file_get_contents($shutdownBodies);
    unlink($shutdownBodies);
    assertTrue(str_contains($shutdownBody, '"message":"record before exit"'), 'expected PHP shutdown to send Laravel records');

    expectThrows(
        fn () => (new LaravelLoggerFactory())(LaravelLoggerFactory::configuration(apiKey: 'LOGBREW_SERVER_API_KEY', bufferSize: 0)),
        'buffer_size must be at least 1'
    );
}
