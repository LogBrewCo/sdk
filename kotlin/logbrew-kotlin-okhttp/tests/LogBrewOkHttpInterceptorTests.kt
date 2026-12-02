import co.logbrew.sdk.LogBrewClient
import co.logbrew.sdk.LogBrewTrace
import co.logbrew.sdk.LogBrewTraceContext
import co.logbrew.sdk.SdkException
import co.logbrew.sdk.okhttp.LogBrewOkHttpCallFactory
import co.logbrew.sdk.okhttp.LogBrewOkHttpCallbacks
import co.logbrew.sdk.okhttp.LogBrewOkHttpCaptureFailureHandler
import co.logbrew.sdk.okhttp.LogBrewOkHttpEventIdProvider
import co.logbrew.sdk.okhttp.LogBrewOkHttpInterceptor
import co.logbrew.sdk.okhttp.LogBrewOkHttpPhaseTimings
import co.logbrew.sdk.okhttp.LogBrewOkHttpRouteTemplates
import co.logbrew.sdk.okhttp.LogBrewOkHttpTimestampProvider
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Connection
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Timeout
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit

fun main() {
    run("okhttp_interceptor_injects_traceparent_and_captures_response_span", ::okHttpInterceptorCapturesResponse)
    run("okhttp_interceptor_rethrows_original_failure_and_captures_error_span", ::okHttpInterceptorCapturesFailure)
    run("okhttp_interceptor_prefers_request_route_template_tag", ::okHttpInterceptorPrefersRequestRouteTemplateTag)
    run("okhttp_interceptor_summarizes_prior_redirect_responses", ::okHttpInterceptorSummarizesPriorRedirectResponses)
    run("okhttp_interceptor_reports_capture_failure_without_breaking_request", ::okHttpInterceptorReportsCaptureFailure)
    run("okhttp_callback_wrapper_reactivates_registration_trace", ::okHttpCallbackWrapperReactivatesTrace)
    run("okhttp_call_factory_carries_trace_into_async_request_and_callback", ::okHttpCallFactoryCarriesTrace)
    run("okhttp_call_factory_preserves_request_route_template_tag", ::okHttpCallFactoryPreservesRouteTemplateTag)
    run("okhttp_phase_timings_add_bounded_phase_metadata", ::okHttpPhaseTimingsAddBoundedPhaseMetadata)
    run("okhttp_interceptor_can_finish_span_on_response_body_close", ::okHttpInterceptorCanFinishSpanOnResponseBodyClose)
    run("okhttp_interceptor_failure_issue_carries_prior_call_breadcrumbs", ::okHttpInterceptorFailureIssueCarriesPriorCallBreadcrumbs)
    run("okhttp_interceptor_sends_no_issue_for_canceled_call", ::okHttpInterceptorSendsNoIssueForCanceledCall)
    run("okhttp_interceptor_keeps_span_and_metric_when_breadcrumb_is_rejected", ::okHttpInterceptorKeepsSpanWhenBreadcrumbIsRejected)
    println("kotlin okhttp package tests ok (13 tests)")
}

private fun run(
    name: String,
    test: () -> Unit,
) {
    try {
        test()
    } catch (error: Throwable) {
        throw IllegalStateException("$name failed", error)
    }
}

private fun okHttpInterceptorCapturesResponse() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val client = newClient()
    val chain =
        FakeChain(
            Request
                .Builder()
                .url("https://mobile.example.test/api/orders?cart=123#pay")
                .header("traceparent", "00-00000000000000000000000000000001-0000000000000001-01")
                .header("x-redacted-header", "do-not-capture")
                .build(),
            code = 201,
        ) { proceededRequest ->
            check(LogBrewTrace.currentTraceContext()?.parentSpanId == parent.spanId)
            check(proceededRequest.headers("traceparent").size == 1)
        }
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_request_001" },
            timestampProvider =
                LogBrewOkHttpTimestampProvider {
                    check(chain.proceededRequest == null)
                    "2026-06-02T10:00:33Z"
                },
        )

    LogBrewTrace.use(parent).use {
        val response = interceptor.intercept(chain)
        check(response.code == 201)
        check(LogBrewTrace.currentTraceContext() == parent)
    }
    check(LogBrewTrace.currentTraceContext() == null)

    val proceededRequest = chain.proceededRequest ?: error("expected proceeded request")
    val traceparent = proceededRequest.header("traceparent") ?: error("expected traceparent")
    check(traceparent.startsWith("00-${parent.traceId}-"))
    check("0000000000000001" !in traceparent)

    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_request_001\"" in body)
    check("\"name\": \"GET /api/orders\"" in body)
    check("\"statusCode\": 201" in body)
    check("\"type\": \"issue\"" !in body)
    val metric = event(body, "evt_okhttp_request_001_metric")
    check("\"name\": \"http.client.duration\"" in metric)
    check("\"kind\": \"histogram\"" in metric)
    check("\"unit\": \"ms\"" in metric)
    check("\"http.request.method\": \"GET\"" in metric)
    check("\"http.route\": \"/api/orders\"" in metric)
    check("\"http.response.status_code\": 201" in metric)
    check("\"spanId\": \"${spanIdOf(traceparent)}\"" in metric)
    check("\"durationMs\"" in body)
    check("\"traceId\": \"${parent.traceId}\"" in body)
    check("\"parentSpanId\": \"${parent.spanId}\"" in body)
    check("cart=123" !in body)
    check("#pay" !in body)
    check("x-redacted-header" !in body)
    check("do-not-capture" !in body)
    check("traceparent" !in body)
}

private fun okHttpInterceptorCapturesFailure() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val client = newClient()
    val failure = IOException("network down")
    val chain =
        FakeChain(
            Request.Builder().url("https://mobile.example.test/api/fail?debug_code=abc").build(),
            failure = failure,
        )
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            routeTemplate = "/api/fail/{id}",
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_request_002" },
            timestampProvider =
                LogBrewOkHttpTimestampProvider {
                    check(chain.proceededRequest == null)
                    "2026-06-02T10:00:34Z"
                },
        )

    LogBrewTrace.use(parent).use {
        try {
            interceptor.intercept(chain)
            error("expected IOException")
        } catch (error: IOException) {
            check(error === failure)
        }
        check(LogBrewTrace.currentTraceContext() == parent)
    }
    check(LogBrewTrace.currentTraceContext() == null)

    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_request_002\"" in body)
    check("\"name\": \"GET /api/fail/{id}\"" in body)
    check("\"status\": \"error\"" in body)
    check("\"errorType\": \"IOException\"" in body)
    val spanId = spanIdOf(chain.proceededRequest?.header("traceparent") ?: error("expected traceparent"))
    val issue = event(body, "evt_okhttp_request_002_issue")
    check("\"title\": \"IOException\"" in issue)
    check("\"stackFrames\"" in issue)
    check("\"traceId\": \"${parent.traceId}\"" in issue)
    check("\"spanId\": \"$spanId\"" in issue)
    check("\"category\": \"http\"" in issue)
    check("\"level\": \"error\"" in issue)
    check("\"message\": \"GET /api/fail/{id}\"" in issue)
    check("\"error.type\": \"IOException\"" in issue)
    val metric = event(body, "evt_okhttp_request_002_metric")
    check("\"name\": \"http.client.duration\"" in metric)
    check("\"error.type\": \"IOException\"" in metric)
    check("\"spanId\": \"$spanId\"" in metric)
    check("network down" !in body)
    check("debug_code=abc" !in body)
    check("traceparent" !in body)
}

private fun okHttpInterceptorPrefersRequestRouteTemplateTag() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val client = newClient()
    val request =
        LogBrewOkHttpRouteTemplates.tag(
            Request
                .Builder()
                .url("https://mobile.example.test/api/orders/ord_123/restricted?cart=123#pay")
                .build(),
            "/api/orders/{order_id}",
        )
    val chain =
        FakeChain(
            request,
            code = 202,
        )
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            routeTemplate = "/interceptor/default/{id}",
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_route_tag_001" },
            timestampProvider = LogBrewOkHttpTimestampProvider { "2026-06-02T10:00:37Z" },
        )

    LogBrewTrace.use(parent).use {
        check(interceptor.intercept(chain).code == 202)
    }

    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_route_tag_001\"" in body)
    check("\"name\": \"GET /api/orders/{order_id}\"" in body)
    check("\"routeTemplate\": \"/api/orders/{order_id}\"" in body)
    check("\"http.route\": \"/api/orders/{order_id}\"" in body)
    check("/interceptor/default" !in body)
    check("ord_123" !in body)
    check("cart=123" !in body)
    check("#pay" !in body)
    check("traceparent" !in body)
}

private fun okHttpInterceptorSummarizesPriorRedirectResponses() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val client = newClient()
    val originalRequest =
        LogBrewOkHttpRouteTemplates.tag(
            Request
                .Builder()
                .url("https://mobile.example.test/api/checkout?cart=123#pay")
                .build(),
            "/api/checkout",
        )
    val redirectRequest =
        Request
            .Builder()
            .url("https://mobile.example.test/redirect/opaque?redirect_marker=opaque#follow")
            .build()
    val priorRedirect =
        Response
            .Builder()
            .request(redirectRequest)
            .protocol(Protocol.HTTP_1_1)
            .code(302)
            .message("Found")
            .header("Location", "https://mobile.example.test/api/checkout?redirect_marker=opaque")
            .build()
    val chain =
        FakeChain(
            originalRequest,
            code = 200,
            priorResponse = priorRedirect,
        )
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_redirect_001" },
            timestampProvider = LogBrewOkHttpTimestampProvider { "2026-06-02T10:00:39Z" },
        )

    LogBrewTrace.use(parent).use {
        check(interceptor.intercept(chain).code == 200)
    }

    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_redirect_001\"" in body)
    check("\"name\": \"GET /api/checkout\"" in body)
    check("\"okhttp.priorResponseCount\": 1" in body)
    check("\"okhttp.redirectCount\": 1" in body)
    check("\"okhttp.retryCount\": 0" in body)
    check("Location" !in body)
    check("redirect/opaque" !in body)
    check("redirect_marker=opaque" !in body)
    check("cart=123" !in body)
    check("#follow" !in body)
    check("#pay" !in body)
    check("traceparent" !in body)
}

private fun okHttpInterceptorReportsCaptureFailure() {
    var capturedFailure: Throwable? = null
    val chain =
        FakeChain(
            Request.Builder().url("https://mobile.example.test/api/ignored").build(),
            code = 204,
        )
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = newClient(),
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_request_003" },
            timestampProvider = LogBrewOkHttpTimestampProvider { "not-a-timestamp" },
            captureFailureHandler = LogBrewOkHttpCaptureFailureHandler { capturedFailure = it },
        )

    val response = interceptor.intercept(chain)
    check(response.code == 204)
    check(capturedFailure is SdkException)

    val clockFailure = IllegalStateException("clock unavailable")
    val failedClockInterceptor =
        LogBrewOkHttpInterceptor(
            client = newClient(),
            timestampProvider = LogBrewOkHttpTimestampProvider { throw clockFailure },
            captureFailureHandler = LogBrewOkHttpCaptureFailureHandler { capturedFailure = it },
        )
    check(failedClockInterceptor.intercept(chain).code == 204)
    check(capturedFailure === clockFailure)
}

private fun okHttpCallbackWrapperReactivatesTrace() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val request = Request.Builder().url("https://mobile.example.test/api/async").build()
    val call = FakeCall(request)
    var responseTraceSpanId: String? = null
    var failureTraceSpanId: String? = null
    val callback =
        object : Callback {
            override fun onFailure(
                call: Call,
                e: IOException,
            ) {
                failureTraceSpanId = LogBrewTrace.currentTraceContext()?.spanId
            }

            override fun onResponse(
                call: Call,
                response: Response,
            ) {
                responseTraceSpanId = LogBrewTrace.currentTraceContext()?.spanId
            }
        }

    val wrapped =
        LogBrewTrace.use(parent).use {
            LogBrewOkHttpCallbacks.wrap(callback)
        }
    check(LogBrewTrace.currentTraceContext() == null)

    wrapped.onResponse(call, fakeResponse(request, 202))
    check(responseTraceSpanId == parent.spanId)
    check(LogBrewTrace.currentTraceContext() == null)

    wrapped.onFailure(call, IOException("async network failure"))
    check(failureTraceSpanId == parent.spanId)
    check(LogBrewTrace.currentTraceContext() == null)

    val callbackFailure = IOException("callback failed")
    val throwingCallback =
        object : Callback {
            override fun onFailure(
                call: Call,
                e: IOException,
            ) = Unit

            override fun onResponse(
                call: Call,
                response: Response,
            ) {
                check(LogBrewTrace.currentTraceContext()?.spanId == parent.spanId)
                throw callbackFailure
            }
        }
    val throwingWrapped =
        LogBrewTrace.use(parent).use {
            LogBrewOkHttpCallbacks.wrap(throwingCallback)
        }
    try {
        throwingWrapped.onResponse(call, fakeResponse(request, 204))
        error("expected callback IOException")
    } catch (error: IOException) {
        check(error === callbackFailure)
    }
    check(LogBrewTrace.currentTraceContext() == null)
}

private fun okHttpCallFactoryCarriesTrace() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val request = Request.Builder().url("https://mobile.example.test/api/async?debug=1").build()
    var delegatedRequest: Request? = null
    var callbackTraceSpanId: String? = null
    val callFactory =
        LogBrewTrace.use(parent).use {
            LogBrewOkHttpCallFactory(
                Call.Factory { delegated ->
                    delegatedRequest = delegated
                    FakeCall(delegated)
                },
            ).newCall(request)
        }

    check(LogBrewTrace.currentTraceContext() == null)
    callFactory.enqueue(
        object : Callback {
            override fun onFailure(
                call: Call,
                e: IOException,
            ) = Unit

            override fun onResponse(
                call: Call,
                response: Response,
            ) {
                callbackTraceSpanId = LogBrewTrace.currentTraceContext()?.spanId
            }
        },
    )
    check(callbackTraceSpanId == parent.spanId)
    val taggedRequest = delegatedRequest ?: error("expected delegated request")
    check(taggedRequest.tag(LogBrewTraceContext::class.java)?.spanId == parent.spanId)
    check(LogBrewTrace.currentTraceContext() == null)

    val client = newClient()
    val chain =
        FakeChain(
            taggedRequest,
            code = 202,
        ) {
            val active = LogBrewTrace.currentTraceContext() ?: error("expected active child trace")
            check(active.traceId == parent.traceId)
            check(active.parentSpanId == parent.spanId)
        }
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_request_004" },
            timestampProvider = LogBrewOkHttpTimestampProvider { "2026-06-02T10:00:36Z" },
        )

    check(interceptor.intercept(chain).code == 202)
    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_request_004\"" in body)
    check("\"traceId\": \"${parent.traceId}\"" in body)
    check("\"parentSpanId\": \"${parent.spanId}\"" in body)
    check("debug=1" !in body)
}

private fun okHttpCallFactoryPreservesRouteTemplateTag() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val request =
        LogBrewOkHttpRouteTemplates.tag(
            Request.Builder().url("https://mobile.example.test/api/accounts/account_123").build(),
            "/api/accounts/{account_id}",
        )
    var delegatedRequest: Request? = null
    val call =
        LogBrewTrace.use(parent).use {
            LogBrewOkHttpCallFactory(
                Call.Factory { delegated ->
                    delegatedRequest = delegated
                    FakeCall(delegated)
                },
            ).newCall(request)
        }
    check(call.execute().code == 200)

    val routeTemplate =
        LogBrewOkHttpRouteTemplates.get(delegatedRequest ?: error("expected delegated request"))
    check(routeTemplate == "/api/accounts/{account_id}")
    check(
        delegatedRequest
            .tag(LogBrewTraceContext::class.java)
            ?.spanId == parent.spanId,
    )
}

private fun okHttpPhaseTimingsAddBoundedPhaseMetadata() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val client = newClient()
    val request =
        Request
            .Builder()
            .url("https://phase.example.test/api/orders?sample=redacted#debug")
            .build()
    val call = FakeCall(request)
    val listener = LogBrewOkHttpPhaseTimings.eventListenerFactory().create(call)
    listener.callStart(call)
    listener.dnsStart(call, "phase.example.test")
    listener.dnsEnd(call, "phase.example.test", emptyList())
    listener.connectStart(call, InetSocketAddress("127.0.0.1", 443), Proxy.NO_PROXY)
    listener.connectEnd(call, InetSocketAddress("127.0.0.1", 443), Proxy.NO_PROXY, Protocol.HTTP_1_1)
    listener.requestHeadersStart(call)
    listener.requestHeadersEnd(call, request)
    listener.responseHeadersStart(call)
    listener.responseHeadersEnd(call, fakeResponse(request, 203))
    listener.callEnd(call)

    val chain =
        FakeChain(
            request,
            code = 203,
            call = call,
        )
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_phase_timing_001" },
            timestampProvider = LogBrewOkHttpTimestampProvider { "2026-06-02T10:00:38Z" },
        )

    LogBrewTrace.use(parent).use {
        check(interceptor.intercept(chain).code == 203)
    }

    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_phase_timing_001\"" in body)
    check("\"okhttp.phase.dnsMs\"" in body)
    check("\"okhttp.phase.connectMs\"" in body)
    check("\"okhttp.phase.requestHeadersMs\"" in body)
    check("\"okhttp.phase.responseHeadersMs\"" in body)
    check("\"okhttp.phase.recorded\": true" in body)
    check("phase.example.test" !in body)
    check("127.0.0.1" !in body)
    check("sample=redacted" !in body)
    check("#debug" !in body)
    check("traceparent" !in body)
    check("HTTP_1_1" !in body)
}

private fun okHttpInterceptorCanFinishSpanOnResponseBodyClose() {
    val parent =
        LogBrewTrace.continueOrCreate(
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
    val client = newClient()
    val request =
        Request
            .Builder()
            .url("https://body.example.test/api/orders?cart=redacted#debug")
            .build()
    val call = FakeCall(request)
    val listener = LogBrewOkHttpPhaseTimings.eventListenerFactory().create(call)
    listener.callStart(call)
    listener.responseHeadersStart(call)
    listener.responseHeadersEnd(call, fakeResponse(request, 200))
    listener.responseBodyStart(call)
    val chain =
        FakeChain(
            request,
            code = 200,
            call = call,
            responseBody = "body contents".toResponseBody("text/plain".toMediaType()),
        )
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            finishSpanOnResponseBodyClose = true,
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_body_close_001" },
            timestampProvider =
                LogBrewOkHttpTimestampProvider {
                    check(chain.proceededRequest == null)
                    "2026-06-02T10:00:40Z"
                },
        )

    val response =
        LogBrewTrace.use(parent).use {
            val received = interceptor.intercept(chain)
            check(received.code == 200)
            check("evt_okhttp_body_close_001" !in client.previewJson())
            received
        }

    listener.responseBodyEnd(call, 13L)
    listener.callEnd(call)
    response.close()

    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_body_close_001\"" in body)
    check("\"name\": \"GET /api/orders\"" in body)
    check("\"okhttp.responseBodyCompletion\": \"close\"" in body)
    check("\"okhttp.phase.responseBodyMs\"" in body)
    check("\"statusCode\": 200" in body)
    check("\"traceId\": \"${parent.traceId}\"" in body)
    check("\"parentSpanId\": \"${parent.spanId}\"" in body)
    check("body contents" !in body)
    check("cart=redacted" !in body)
    check("#debug" !in body)
    check("body.example.test" !in body)
    check("traceparent" !in body)
}

private fun okHttpInterceptorFailureIssueCarriesPriorCallBreadcrumbs() {
    val client = newClient()
    val ids = ArrayDeque(listOf("evt_okhttp_orders", "evt_okhttp_cart", "evt_okhttp_pay"))
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            eventIdProvider = LogBrewOkHttpEventIdProvider { ids.removeFirst() },
            timestampProvider = LogBrewOkHttpTimestampProvider { "2026-06-02T10:00:41Z" },
        )

    interceptor.intercept(FakeChain(Request.Builder().url("https://mobile.example.test/api/orders").build(), code = 200))
    interceptor.intercept(FakeChain(Request.Builder().url("https://mobile.example.test/api/cart").build(), code = 404))
    try {
        interceptor.intercept(
            FakeChain(Request.Builder().url("https://mobile.example.test/api/pay").build(), failure = IOException("offline")),
        )
        error("expected IOException")
    } catch (_: IOException) {
    }

    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_orders_issue\"" !in body)
    check("\"id\": \"evt_okhttp_cart_issue\"" !in body)
    val issue = event(body, "evt_okhttp_pay_issue")
    val orders = issue.indexOf("\"message\": \"GET /api/orders\"")
    val cart = issue.indexOf("\"message\": \"GET /api/cart\"")
    val pay = issue.indexOf("\"message\": \"GET /api/pay\"")
    check(orders in 0 until cart && cart < pay)
    check("\"http.response.status_code\": 200" in issue)
    check("\"http.response.status_code\": 404" in issue)
    check("\"level\": \"warning\"" in issue)
    check("offline" !in body)
}

private fun okHttpInterceptorSendsNoIssueForCanceledCall() {
    val client = newClient()
    val request = Request.Builder().url("https://mobile.example.test/api/search").build()
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_canceled" },
            timestampProvider = LogBrewOkHttpTimestampProvider { "2026-06-02T10:00:42Z" },
        )

    try {
        interceptor.intercept(FakeChain(request, failure = IOException("Canceled"), call = FakeCall(request, canceled = true)))
        error("expected IOException")
    } catch (_: IOException) {
    }

    val body = client.previewJson()
    check("\"type\": \"issue\"" !in body)
    check("\"id\": \"evt_okhttp_canceled\"" in body)
    check("\"id\": \"evt_okhttp_canceled_metric\"" in body)
}

private fun okHttpInterceptorKeepsSpanWhenBreadcrumbIsRejected() {
    var capturedFailure: Throwable? = null
    val client = newClient()
    val longPath = "/api/" + "segment/".repeat(40)
    val interceptor =
        LogBrewOkHttpInterceptor(
            client = client,
            eventIdProvider = LogBrewOkHttpEventIdProvider { "evt_okhttp_long_route" },
            timestampProvider = LogBrewOkHttpTimestampProvider { "2026-06-02T10:00:43Z" },
            captureFailureHandler = LogBrewOkHttpCaptureFailureHandler { capturedFailure = it },
        )

    check(interceptor.intercept(FakeChain(Request.Builder().url("https://mobile.example.test$longPath").build())).code == 200)

    val body = client.previewJson()
    check("\"id\": \"evt_okhttp_long_route\"" in body)
    check("\"id\": \"evt_okhttp_long_route_metric\"" in body)
    check(capturedFailure is SdkException)
}

private fun event(
    body: String,
    id: String,
): String = body.split("\n    {\n").single { "\n      \"id\": \"$id\"" in it }

private fun spanIdOf(traceparent: String): String = traceparent.split("-")[2]

private fun newClient(): LogBrewClient =
    LogBrewClient.create(
        apiKey = "LOGBREW_API_KEY",
        sdkName = "logbrew-kotlin-okhttp-tests",
        sdkVersion = "0.1.0",
    )

private class FakeChain(
    private val initialRequest: Request,
    private val code: Int = 200,
    private val failure: IOException? = null,
    private val priorResponse: Response? = null,
    private val call: Call? = null,
    private val responseBody: ResponseBody = ResponseBody.EMPTY,
    private val assertion: (Request) -> Unit = {},
) : Interceptor.Chain by unsupported<Interceptor.Chain>() {
    var proceededRequest: Request? = null

    override fun request(): Request = initialRequest

    override fun proceed(request: Request): Response {
        proceededRequest = request
        assertion(request)
        failure?.let { throw it }
        return Response
            .Builder()
            .request(request)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("OK")
            .priorResponse(priorResponse)
            .body(responseBody)
            .build()
    }

    override fun connection(): Connection? = null

    override fun call(): Call =
        call
            ?: object : Call by unsupported<Call>() {
                override fun request(): Request = initialRequest

                override fun execute(): Response = proceed(initialRequest)

                override fun enqueue(responseCallback: okhttp3.Callback) = Unit

                override fun cancel() = Unit

                override fun isExecuted(): Boolean = false

                override fun isCanceled(): Boolean = false

                override fun clone(): Call = this

                override fun timeout(): Timeout = Timeout.NONE
            }

    override fun connectTimeoutMillis(): Int = 0

    override fun withConnectTimeout(
        timeout: Int,
        unit: TimeUnit,
    ): Interceptor.Chain = this

    override fun readTimeoutMillis(): Int = 0

    override fun withReadTimeout(
        timeout: Int,
        unit: TimeUnit,
    ): Interceptor.Chain = this

    override fun writeTimeoutMillis(): Int = 0

    override fun withWriteTimeout(
        timeout: Int,
        unit: TimeUnit,
    ): Interceptor.Chain = this
}

private class FakeCall(
    private val request: Request,
    private val canceled: Boolean = false,
) : Call by unsupported<Call>() {
    override fun request(): Request = request

    override fun execute(): Response = fakeResponse(request, 200)

    override fun enqueue(responseCallback: Callback) {
        responseCallback.onResponse(this, fakeResponse(request, 200))
    }

    override fun cancel() = Unit

    override fun isExecuted(): Boolean = false

    override fun isCanceled(): Boolean = canceled

    override fun clone(): Call = FakeCall(request, canceled)

    override fun timeout(): Timeout = Timeout.NONE
}

// OkHttp adds members to Call and Interceptor.Chain in minor releases. The fakes
// implement what the tests use and fail loudly on anything else.
private inline fun <reified T : Any> unsupported(): T =
    T::class.java.cast(
        java.lang.reflect.Proxy.newProxyInstance(T::class.java.classLoader, arrayOf(T::class.java)) { _, method, _ ->
            throw UnsupportedOperationException("${T::class.java.simpleName}.${method.name} is not faked")
        },
    )

private fun fakeResponse(
    request: Request,
    code: Int,
): Response =
    Response
        .Builder()
        .request(request)
        .protocol(Protocol.HTTP_1_1)
        .code(code)
        .message("OK")
        .build()
