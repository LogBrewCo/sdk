<?php

declare(strict_types=1);

use LogBrew\LogBrewClient;
use LogBrew\LogBrewHttpRequestTelemetry;
use LogBrew\LogBrewTelemetry;
use LogBrew\RecordingTransport;
use LogBrew\Symfony\SymfonyRequestSubscriber;
use LogBrew\TelemetryContext;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Event\RequestEvent;
use Symfony\Component\HttpKernel\Event\ResponseEvent;
use Symfony\Component\HttpKernel\HttpKernelInterface;

/** @return array<string, mixed> */
function requestSourceTagsById(string $payloadJson): array
{
    $payload = testStringMap(json_decode($payloadJson, true, 512, JSON_THROW_ON_ERROR), 'request source payload');
    $tags = [];
    foreach (testEvents($payload, 'request source events') as $event) {
        $id = $event['id'] ?? null;
        if (!is_string($id)) {
            throw new RuntimeException('expected a string event id');
        }
        $tags[$id] = testValueAt(testContext($event, 'request source context'), ['tags']);
    }
    return $tags;
}

$sourceClient = LogBrewClient::create(
    'LOGBREW_API_KEY',
    'logbrew-php',
    '0.1.0',
    context: TelemetryContext::create()->withTag('utm_medium', 'client-medium')->build()
);
$sourceTraceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
$sourceLog = static function (string $id) use ($sourceClient): void {
    $sourceClient->log($id, '2026-06-02T10:00:03Z', ['message' => 'checkout started', 'level' => 'info', 'logger' => 'checkout']);
};

$campaign = LogBrewHttpRequestTelemetry::start($sourceClient, 'GET', '/checkout/:cart_id', $sourceTraceparent);
assertTrue($campaign->setRequestSource(
    'utm_source=newsletter&utm_medium=email&utm_campaign=spring&utm_source=second&utm_term=opaque-term&coupon=opaque-coupon',
    'https://News.Example.org/issue/12?ref=opaque-ref',
    'shop.example.com:443'
), 'expected a visit source from campaign values and an outside Referer');
$campaignScope = $campaign->activate();
$sourceLog('evt_log_campaign');
LogBrewTelemetry::withContext(
    TelemetryContext::create()->withTag('utm_campaign', 'app-campaign')->build(),
    static fn () => $sourceLog('evt_log_app_tag')
);
$campaignScope->close();
$campaign->finishSpanAndMetric('evt_span_campaign', 'evt_metric_campaign', '2026-06-02T10:00:04Z', 200);

$sameTrace = LogBrewHttpRequestTelemetry::start($sourceClient, 'GET', '/checkout/:cart_id', $sourceTraceparent);
assertTrue(!$sameTrace->setRequestSource(null, null, null), 'expected no visit source without campaign values or a Referer');
$sameTrace->finishSpan('evt_span_same_trace', '2026-06-02T10:00:05Z', 200);

$ownSite = LogBrewHttpRequestTelemetry::start($sourceClient, 'GET', '/checkout/:cart_id');
assertTrue(!$ownSite->setRequestSource(
    'utm_source=' . str_repeat('a', 101) . '&utm_medium=e%07mail&utm_campaign=%20',
    'https://SHOP.example.com/cart',
    'shop.example.com'
), 'expected no visit source from long, control, or blank values and an own-site Referer');
$ownSite->finishSpan('evt_span_own_site', '2026-06-02T10:00:06Z', 200);

$otherScheme = LogBrewHttpRequestTelemetry::start($sourceClient, 'GET', '/checkout/:cart_id');
assertTrue($otherScheme->setRequestSource('utm_campaign=' . str_repeat('é', 100), 'ftp://files.example.net/list', null), 'expected a 100-character campaign');
$otherScheme->finishSpan('evt_span_other_scheme', '2026-06-02T10:00:07Z', 200);
$sourceLog('evt_log_outside');

$campaignTags = ['referrer_domain' => 'news.example.org', 'utm_campaign' => 'spring', 'utm_medium' => 'client-medium', 'utm_source' => 'newsletter'];
$clientTags = ['utm_medium' => 'client-medium'];
assertTrue(requestSourceTagsById($sourceClient->previewJson()) === [
    'evt_log_campaign' => $campaignTags,
    'evt_log_app_tag' => array_replace($campaignTags, ['utm_campaign' => 'app-campaign']),
    'evt_span_campaign' => $campaignTags,
    'evt_metric_campaign' => $campaignTags,
    'evt_span_same_trace' => $clientTags,
    'evt_span_own_site' => $clientTags,
    'evt_span_other_scheme' => ['utm_campaign' => str_repeat('é', 100), 'utm_medium' => 'client-medium'],
    'evt_log_outside' => $clientTags,
], 'expected the visit source on every event of its request only, with app tags winning');
foreach (['opaque-term', 'opaque-coupon', 'opaque-ref', 'issue/12', 'second'] as $forbidden) {
    assertTrue(!str_contains($sourceClient->previewJson(), $forbidden), "expected the visit source to omit {$forbidden}");
}

$symfonySourceTransport = RecordingTransport::alwaysAccept();
$symfonySourceSubscriber = new SymfonyRequestSubscriber(symfonyTestTelemetry($symfonySourceTransport));
$symfonySourceRequest = Request::create(
    'https://shop.example.com/pricing?utm_source=newsletter&utm_campaign=spring',
    'GET',
    server: ['HTTP_REFERER' => 'https://news.example.org/issue/12']
);
$symfonySourceRequest->attributes->set('_route', 'pricing');
$symfonySourceKernel = new SymfonyTestKernel();
$symfonySourceSubscriber->onKernelRequest(new RequestEvent($symfonySourceKernel, $symfonySourceRequest, HttpKernelInterface::MAIN_REQUEST));
$symfonySourceSubscriber->onKernelResponse(new ResponseEvent($symfonySourceKernel, $symfonySourceRequest, HttpKernelInterface::MAIN_REQUEST, new Response('', 200)));
$symfonySourceTags = requestSourceTagsById(json_encode(testTransportPayload($symfonySourceTransport, 'Symfony source payload'), JSON_THROW_ON_ERROR));
assertTrue(array_values($symfonySourceTags) === [
    ['referrer_domain' => 'news.example.org', 'utm_campaign' => 'spring', 'utm_source' => 'newsletter'],
], 'expected the Symfony request span to carry the visit source');

echo "php request source tests passed\n";
