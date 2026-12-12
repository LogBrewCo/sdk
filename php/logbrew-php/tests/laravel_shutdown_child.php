<?php

declare(strict_types=1);

require_once __DIR__ . '/../vendor/autoload.php';

use LogBrew\LaravelLoggerFactory;
use LogBrew\Transport;
use LogBrew\TransportResponse;

// A process that logs and exits without a Laravel terminate.
// tests/laravel_buffered_delivery.php starts it and reads the bodies that it sent.
$output = $argv[1] ?? '';
if ($output === '') {
    fwrite(STDERR, 'usage: laravel_shutdown_child.php <output file>' . PHP_EOL);
    exit(2);
}
$transport = new class ($output) implements Transport {
    public function __construct(private readonly string $output)
    {
    }

    public function send(string $apiKey, string $body): TransportResponse
    {
        file_put_contents($this->output, $body . PHP_EOL, FILE_APPEND);
        return new TransportResponse(202, 1);
    }
};
$logger = (new LaravelLoggerFactory($transport))(LaravelLoggerFactory::configuration(apiKey: 'LOGBREW_SERVER_API_KEY'));
$logger->warning('record before exit');
exit(0);
