<?php

declare(strict_types=1);

use LogBrew\IssueDiagnostics;
use LogBrew\LogBrewClient;
use LogBrew\LogBrewHttpRequestTelemetry;
use LogBrew\LogBrewPsrLogger;
use LogBrew\LogBrewTrace;
use LogBrew\LogBrewTraceContext;
use LogBrew\TelemetryContext;
use LogBrew\TelemetryResource;

/** @return array<string, mixed> */
function requestCaptureEvent(LogBrewClient $client, string $eventId): array
{
    $payload = testStringMap(json_decode($client->previewJson(), true, 512, JSON_THROW_ON_ERROR), 'request capture payload');
    foreach (testEvents($payload, 'request capture events') as $event) {
        if (($event['id'] ?? null) === $eventId) {
            return $event;
        }
    }
    throw new RuntimeException("missing request capture event {$eventId}");
}

/** @return array<string, mixed> */
function breadcrumbIssue(LogBrewClient $client, string $eventId): array
{
    $client->issue($eventId, '2026-06-02T10:00:09Z', IssueDiagnostics::fromThrowable(new RuntimeException('payment declined')));
    return testAttributes(requestCaptureEvent($client, $eventId), 'breadcrumb issue attributes');
}

$client = LogBrewClient::create('LOGBREW_API_KEY', 'logbrew-php', '0.1.0', maxQueueSize: 1_000);
$clock = static fn (): DateTimeImmutable => new DateTimeImmutable('2026-06-02T10:00:01Z');
$logger = new LogBrewPsrLogger($client, loggerName: 'checkout', timestampProvider: $clock);

$logger->info('before any request');
assertTrue(!array_key_exists('breadcrumbs', breadcrumbIssue($client, 'evt_issue_no_scope')), 'expected no breadcrumbs outside a request scope');

$request = LogBrewHttpRequestTelemetry::start($client, 'POST', '/checkout/:cart_id');
$scope = $request->activate();
$logger->info("checkout started\nfor {cartId}", ['cartId' => 'cart_123']);
LogBrewTrace::withTrace(LogBrewTraceContext::createChild($request->trace), static function () use ($logger): void {
    $logger->warning('payment step failing');
});
$logger->info("\x07");
$logger->error(str_repeat('é', 400));
$attributes = breadcrumbIssue($client, 'evt_issue_in_request');
$breadcrumbs = testList($attributes['breadcrumbs'] ?? null, 'issue breadcrumbs');
assertTrue(count($breadcrumbs) === 3, 'expected one breadcrumb per request log with text');
assertTrue(
    $breadcrumbs[0] === [
        'timestamp' => '2026-06-02T10:00:01+00:00',
        'category' => 'logging',
        'type' => 'debug',
        'level' => 'info',
        'message' => 'checkout started for cart_123',
        'data' => ['logger' => 'checkout'],
    ],
    'expected the first request log as the oldest breadcrumb with control characters replaced'
);
assertTrue(testStringMap($breadcrumbs[1], 'nested breadcrumb')['level'] === 'warning', 'expected a nested trace scope to share the request breadcrumbs');
$longMessage = testStringMap($breadcrumbs[2], 'long breadcrumb')['message'];
assertTrue(is_string($longMessage) && strlen($longMessage) === 512 && preg_match('//u', $longMessage) === 1, 'expected a long message cut to 512 bytes of valid UTF-8');
assertTrue(!array_key_exists('breadcrumbsTruncated', $attributes), 'expected no truncation under 64 breadcrumbs');

$client->issue('evt_issue_own_breadcrumbs', '2026-06-02T10:00:09Z', IssueDiagnostics::fromThrowable(
    new RuntimeException('payment declined'),
    breadcrumbs: [IssueDiagnostics::breadcrumb('2026-06-02T10:00:00Z', 'checkout.navigation', message: 'App breadcrumb')]
));
assertTrue(count(testList(testAttributes(requestCaptureEvent($client, 'evt_issue_own_breadcrumbs'))['breadcrumbs'] ?? null, 'own breadcrumbs')) === 1, 'expected app breadcrumbs to win over request breadcrumbs');

for ($index = 1; $index <= 70; $index++) {
    $logger->info("step {$index}");
}
$attributes = breadcrumbIssue($client, 'evt_issue_truncated');
$breadcrumbs = testList($attributes['breadcrumbs'] ?? null, 'truncated breadcrumbs');
assertTrue(count($breadcrumbs) === IssueDiagnostics::MAX_BREADCRUMBS, 'expected the newest 64 breadcrumbs');
assertTrue(testStringMap($breadcrumbs[63], 'newest breadcrumb')['message'] === 'step 70', 'expected the newest breadcrumb last');
assertTrue(($attributes['breadcrumbsTruncated'] ?? null) === true, 'expected truncation after older breadcrumbs were dropped');
$scope->close();

$nextScope = LogBrewTrace::activate(LogBrewTraceContext::createRoot());
assertTrue(!array_key_exists('breadcrumbs', breadcrumbIssue($client, 'evt_issue_next_request')), 'expected no breadcrumbs from an earlier request');
$nextScope->close();

$metricRequest = LogBrewHttpRequestTelemetry::start($client, 'GET', '/health');
$metricRequest->finishSpanAndMetric('evt_span_after_scope', 'evt_metric_after_scope', '2026-06-02T10:00:10Z', 200);
foreach (['evt_span_after_scope', 'evt_metric_after_scope'] as $eventId) {
    $eventTrace = testValueAt(testContext(requestCaptureEvent($client, $eventId), 'request event context'), ['trace']);
    assertTrue(
        is_array($eventTrace)
        && ($eventTrace['traceId'] ?? null) === $metricRequest->trace->traceId
        && ($eventTrace['spanId'] ?? null) === $metricRequest->trace->spanId,
        "expected {$eventId} to carry the request trace in context after the scope closed"
    );
}

putenv('LOGBREW_SERVICE_NAME=checkout-api');
putenv('LOGBREW_ENVIRONMENT=production');
putenv('LOGBREW_RELEASE=checkout@1.2.3');
try {
    $envClient = LogBrewClient::create('LOGBREW_API_KEY', 'logbrew-php', '0.1.0');
    $envClient->log('evt_log_env', '2026-06-02T10:00:11Z', ['message' => 'ready', 'level' => 'info']);
    $resource = testStringMap(testValueAt(testContext(requestCaptureEvent($envClient, 'evt_log_env')), ['resource']), 'env resource');
    assertTrue(($resource['service'] ?? null) === ['name' => 'checkout-api'], 'expected LOGBREW_SERVICE_NAME to set the service');
    assertTrue(
        ($resource['deployment'] ?? null) === ['environment' => 'production', 'release' => 'checkout@1.2.3'],
        'expected LOGBREW_ENVIRONMENT and LOGBREW_RELEASE to set the deployment'
    );
    $appClient = LogBrewClient::create('LOGBREW_API_KEY', 'logbrew-php', '0.1.0', context: TelemetryContext::create()
        ->withResource(TelemetryResource::create()->withDeployment('staging')->build())
        ->build());
    $appClient->log('evt_log_app', '2026-06-02T10:00:11Z', ['message' => 'ready', 'level' => 'info']);
    $appResource = testValueAt(testContext(requestCaptureEvent($appClient, 'evt_log_app')), ['resource']);
    assertTrue(
        is_array($appResource) && ($appResource['deployment'] ?? null) === ['environment' => 'staging', 'release' => 'checkout@1.2.3'],
        'expected the app context to win over LOGBREW_ENVIRONMENT field by field'
    );
} finally {
    putenv('LOGBREW_SERVICE_NAME');
    putenv('LOGBREW_ENVIRONMENT');
    putenv('LOGBREW_RELEASE');
}
