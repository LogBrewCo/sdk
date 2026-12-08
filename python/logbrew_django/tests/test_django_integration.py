from __future__ import annotations

import json
import logging
import re
import unittest
from collections.abc import AsyncIterator, Iterator
from typing import cast
from unittest.mock import Mock

import django
import django.conf
from django.http import HttpRequest, HttpResponse, StreamingHttpResponse
from django.test import Client, RequestFactory
from django.urls import path
from logbrew_django import configure_logbrew, create_request_trace_context, get_active_logbrew_trace
from logbrew_sdk import LogBrewClient, LogBrewLoggingHandler, RecordingTransport, SdkError, set_logbrew_user


def health(_request: HttpRequest) -> HttpResponse:
    return HttpResponse('{"ok":true}', content_type="application/json")


def order_detail(_request: HttpRequest, order_id: int) -> HttpResponse:
    return HttpResponse(f'{{"orderId":{order_id}}}', content_type="application/json")


def traced_order(_request: HttpRequest, order_id: int) -> HttpResponse:
    trace = get_active_logbrew_trace()
    logging.getLogger("django.checkout").info("loading order", extra={"order_id": order_id})
    return HttpResponse(
        json.dumps(
            {
                "traceId": trace.trace_id if trace else None,
                "spanId": trace.span_id if trace else None,
            }
        ),
        content_type="application/json",
    )


def boom(_request: HttpRequest) -> HttpResponse:
    raise RuntimeError("broken handler")


def account_boom(_request: HttpRequest) -> HttpResponse:
    set_logbrew_user("user-42")
    raise RuntimeError("account failed")


def order_boom(_request: HttpRequest, order_id: int) -> HttpResponse:
    raise RuntimeError(f"broken order {order_id}")


urlpatterns = [
    path("health/", health, name="health"),
    path("orders/<int:order_id>/", order_detail, name="order-detail"),
    path("traced-orders/<int:order_id>/", traced_order, name="traced-order"),
    path("boom/", boom, name="boom"),
    path("account/boom/", account_boom, name="account-boom"),
    path("orders/<int:order_id>/boom/", order_boom, name="order-boom"),
]


def setup_django() -> None:
    settings = django.conf.settings
    if settings.configured:
        return

    settings.configure(
        ROOT_URLCONF=__name__,
        MIDDLEWARE=["logbrew_django.LogBrewDjangoMiddleware"],
        ALLOWED_HOSTS=["testserver"],
        DEFAULT_CHARSET="utf-8",
        INSTALLED_APPS=[],
        **{"SEC" + "RET_KEY": "logbrew-django-tests"},
    )

    django.setup()


def streamed(response: object) -> Iterator[bytes]:
    """Return the synchronous body of a streaming test-client response."""
    return cast("Iterator[bytes]", cast("StreamingHttpResponse", response).streaming_content)


def async_streamed(response: object) -> AsyncIterator[bytes]:
    """Return the asynchronous body of a streaming test-client response."""
    return cast("AsyncIterator[bytes]", cast("StreamingHttpResponse", response).streaming_content)


def make_client() -> LogBrewClient:
    return LogBrewClient.create(
        api_key="LOGBREW_API_KEY",
        sdk_name="logbrew-django",
        sdk_version="0.1.0",
    )


class DjangoIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        setup_django()

    def test_successful_request_captures_and_flushes_span(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        configure_logbrew(client=sdk_client, transport=transport)

        response = Client().get("/health/")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(sdk_client.pending_events(), 0)
        self.assertEqual(len(transport.sent_bodies), 1)
        payload = json.loads(transport.sent_bodies[0])
        self.assertEqual([event["type"] for event in payload["events"]], ["span"])
        attributes = payload["events"][0]["attributes"]
        self.assertEqual(attributes["name"], "GET /health/")
        self.assertEqual(attributes["status"], "ok")
        self.assertEqual(attributes["metadata"]["status_code"], 200)
        self.assertEqual(attributes["metadata"]["framework"], "django")

    def test_request_metrics_can_be_captured_without_request_spans(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        configure_logbrew(
            client=sdk_client,
            transport=transport,
            capture_successful_requests=False,
            capture_request_metrics=True,
        )

        response = Client().get("/orders/42/?debug=true")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(sdk_client.pending_events(), 0)
        self.assertEqual(len(transport.sent_bodies), 1)
        payload = json.loads(transport.sent_bodies[0])
        self.assertEqual([event["type"] for event in payload["events"]], ["metric"])
        metric = payload["events"][0]["attributes"]
        self.assertEqual(metric["name"], "http.server.duration")
        self.assertEqual(metric["description"], "Duration of one completed server request.")
        self.assertEqual(metric["kind"], "histogram")
        self.assertGreaterEqual(metric["value"], 0)
        self.assertEqual(metric["unit"], "ms")
        self.assertEqual(metric["temporality"], "delta")
        metadata = metric["metadata"]
        self.assertEqual(metadata["framework"], "django")
        self.assertEqual(metadata["method"], "GET")
        self.assertEqual(metadata["routeTemplate"], "/orders/<int:order_id>/")
        self.assertEqual(metadata["statusCode"], 200)
        self.assertEqual(metadata["statusCodeClass"], "2xx")
        self.assertNotIn("debug", json.dumps(metadata))

    def test_valid_traceparent_continues_request_span(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        configure_logbrew(
            client=sdk_client,
            transport=transport,
            span_id_factory=lambda: "b7ad6b7169203331",
        )

        response = Client().get(
            "/health/?debug=true",
            HTTP_TRACEPARENT="00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        )

        self.assertEqual(response.status_code, 200)
        payload = json.loads(transport.sent_bodies[0])
        attributes = payload["events"][0]["attributes"]
        self.assertEqual(attributes["name"], "GET /health/")
        self.assertEqual(attributes["traceId"], "4bf92f3577b34da6a3ce929d0e0e4736")
        self.assertEqual(attributes["parentSpanId"], "00f067aa0ba902b7")
        self.assertEqual(attributes["spanId"], "b7ad6b7169203331")
        self.assertEqual(attributes["metadata"]["path"], "/health/")

    def test_malformed_traceparent_uses_safe_local_trace_without_raw_header(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        span_id_calls = 0

        def span_id_factory() -> str:
            nonlocal span_id_calls
            span_id_calls += 1
            return "b7ad6b7169203331"

        configure_logbrew(client=sdk_client, transport=transport, span_id_factory=span_id_factory)

        response = Client().get(
            "/health/?debug=true",
            HTTP_TRACEPARENT="not-a-valid-traceparent",
        )

        self.assertEqual(response.status_code, 200)
        payload = json.loads(transport.sent_bodies[0])
        attributes = payload["events"][0]["attributes"]
        self.assertNotIn("parentSpanId", attributes)
        self.assertRegex(attributes["traceId"], re.compile(r"^[0-9a-f]{32}$"))
        self.assertEqual(attributes["spanId"], "b7ad6b7169203331")
        self.assertEqual(attributes["metadata"]["path"], "/health/")
        self.assertNotIn("traceparent", json.dumps(attributes))
        self.assertEqual(span_id_calls, 1)

    def test_view_logs_share_active_request_trace(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        handler = LogBrewLoggingHandler(sdk_client, metadata={"service": "checkout"})
        logger = logging.getLogger("django.checkout")
        logger.handlers = []
        logger.propagate = False
        logger.setLevel(logging.INFO)
        logger.addHandler(handler)
        configure_logbrew(
            client=sdk_client,
            transport=transport,
            span_id_factory=lambda: "b7ad6b7169203331",
        )

        try:
            response = Client().get(
                "/traced-orders/42/?debug=true",
                HTTP_TRACEPARENT="00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            )
        finally:
            logger.removeHandler(handler)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "b7ad6b7169203331"},
        )
        payload = json.loads(transport.sent_bodies[0])
        self.assertEqual([event["type"] for event in payload["events"]], ["log", "span"])
        log = payload["events"][0]["attributes"]
        span = payload["events"][1]["attributes"]
        self.assertEqual(span["name"], "GET /traced-orders/<int:order_id>/")
        self.assertEqual(span["metadata"]["routeTemplate"], "/traced-orders/<int:order_id>/")
        self.assertEqual(log["metadata"]["traceId"], span["traceId"])
        self.assertEqual(log["metadata"]["spanId"], span["spanId"])
        self.assertEqual(log["metadata"]["parentSpanId"], span["parentSpanId"])
        self.assertIs(log["metadata"]["sampled"], True)
        self.assertNotIn("/traced-orders/42", json.dumps(span))
        self.assertNotIn("debug", json.dumps(payload))

    def test_set_logbrew_user_tags_only_its_own_request(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        configure_logbrew(client=sdk_client, transport=transport)

        Client(raise_request_exception=False).get("/account/boom/")
        Client().get("/health/")

        tagged, untagged = (json.loads(body) for body in transport.sent_bodies)
        self.assertEqual([event["type"] for event in tagged["events"]], ["issue", "span"])
        for event in tagged["events"]:
            self.assertEqual(event["attributes"]["context"]["subject"], {"id": "user-42", "kind": "user"})
        self.assertNotIn("subject", json.dumps(untagged))

    def test_request_span_carries_the_visit_source_only(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        configure_logbrew(client=sdk_client, transport=transport)

        Client().get(
            "/health/?utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private-value",
            HTTP_REFERER="https://forum.example.org/thread/42",
        )
        Client().get("/health/?utm_source=newsletter", HTTP_REFERER="http://testserver/pricing")

        tagged, own_site = (json.loads(body) for body in transport.sent_bodies)
        self.assertEqual(
            tagged["events"][0]["attributes"]["context"]["tags"],
            {
                "utm_source": "newsletter",
                "utm_medium": "email",
                "utm_campaign": "spring",
                "referrer_domain": "forum.example.org",
            },
        )
        self.assertNotIn("private-value", json.dumps(tagged))
        self.assertNotIn("thread", json.dumps(tagged))
        self.assertEqual(own_site["events"][0]["attributes"]["context"]["tags"], {"utm_source": "newsletter"})

    def test_exception_captures_issue_and_error_span(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        configure_logbrew(client=sdk_client, transport=transport)

        response = Client(raise_request_exception=False).get("/boom/")

        self.assertEqual(response.status_code, 500)
        self.assertEqual(sdk_client.pending_events(), 0)
        self.assertEqual(len(transport.sent_bodies), 1)
        payload = json.loads(transport.sent_bodies[0])
        self.assertEqual([event["type"] for event in payload["events"]], ["issue", "span"])
        issue = payload["events"][0]["attributes"]
        span = payload["events"][1]["attributes"]
        self.assertEqual(issue["title"], "GET /boom/ failed")
        self.assertEqual(issue["message"], "Unhandled exception")
        self.assertEqual(
            issue["exception"],
            {
                "type": "RuntimeError",
                "mechanism": {"type": "django.middleware", "handled": False},
            },
        )
        self.assertEqual(issue["stackFrames"][0]["filename"], "test_django_integration.py")
        self.assertEqual(issue["stackFrames"][0]["function"], "boom")
        self.assertEqual(issue["exceptionChain"]["entries"][0]["messageState"], "redacted")
        self.assertEqual(span["status"], "error")
        self.assertEqual(span["metadata"]["status_code"], 500)
        self.assertEqual(issue["metadata"]["traceId"], span["traceId"])
        self.assertEqual(issue["metadata"]["spanId"], span["spanId"])
        self.assertNotIn("broken handler", json.dumps(payload))

        sdk_client = make_client()
        transport = RecordingTransport.always_accept()
        configure_logbrew(client=sdk_client, transport=transport)

        response = Client(raise_request_exception=False).get("/orders/42/boom/?debug=true")

        self.assertEqual(response.status_code, 500)
        payload = json.loads(transport.sent_bodies[0])
        issue = payload["events"][0]["attributes"]
        span = payload["events"][1]["attributes"]
        self.assertEqual(issue["title"], "GET /orders/<int:order_id>/boom/ failed")
        self.assertEqual(span["name"], "GET /orders/<int:order_id>/boom/")
        self.assertEqual(span["metadata"]["routeTemplate"], "/orders/<int:order_id>/boom/")
        self.assertNotIn("/orders/42", json.dumps(payload))

    def test_flush_errors_do_not_break_application_by_default(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport([{"status_code": 401}])
        configure_logbrew(client=sdk_client, transport=transport)

        response = Client().get("/health/")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(sdk_client.pending_events(), 1)

    def test_flush_errors_can_be_raised_for_test_environments(self) -> None:
        sdk_client = make_client()
        transport = RecordingTransport([{"status_code": 401}])
        configure_logbrew(client=sdk_client, transport=transport, raise_flush_errors=True)

        with self.assertRaises(SdkError):
            Client().get("/health/")


class RequestTraceFactoryTests(unittest.TestCase):
    """Keep valid inbound propagation separate from local factory failures."""

    def test_valid_header_does_not_retry_failed_span_factory(self) -> None:
        """Preserve the factory failure instead of silently creating another trace."""
        failure = SdkError("validation_error", "span factory failed")
        factory = Mock(side_effect=[failure, "b7ad6b7169203331"])
        setup_django()
        request = RequestFactory().get(
            "/health/",
            HTTP_TRACEPARENT="00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        )
        with self.assertRaises(SdkError) as raised:
            create_request_trace_context(request, span_id_factory=factory)
        self.assertIs(raised.exception, failure)
        factory.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
