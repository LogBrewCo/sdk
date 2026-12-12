import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import co.logbrew.sdk.AndroidCrashReporter
import co.logbrew.sdk.HttpTransport
import co.logbrew.sdk.IssueBreadcrumb
import co.logbrew.sdk.LogAttributes
import co.logbrew.sdk.LogBrewAndroid
import co.logbrew.sdk.LogBrewClient
import co.logbrew.sdk.MAX_STORED_BATCHES
import co.logbrew.sdk.RecordingTransport
import co.logbrew.sdk.SdkException
import co.logbrew.sdk.TelemetryContext
import co.logbrew.sdk.TelemetryNamedVersion
import co.logbrew.sdk.TelemetryResource
import co.logbrew.sdk.Transport
import co.logbrew.sdk.TransportException
import co.logbrew.sdk.TransportResponse
import co.logbrew.sdk.androidCrashDirectory
import co.logbrew.sdk.androidExitRecords
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.InetSocketAddress
import java.nio.file.Files
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

object AndroidCrashReportingTests {
    private const val TIMESTAMP = "2026-06-02T10:00:00Z"
    private const val EXIT_CRASH = 4
    private const val EXIT_NATIVE_CRASH = 5
    private const val EXIT_ANR = 6
    private val anrTrace =
        """
        ----- pid 41 at 2026-06-02 10:00:00.000000000+0000 -----
        Cmd line: com.example.shop

        DALVIK THREADS (3):
        "Signal Catcher" daemon prio=10 tid=6 Runnable
          | group="system" sCount=0 ucsCount=0 flags=0 obj=0x12c401a8 self=0xb400007a
          at com.example.shop.SignalCatcherFrame.run(SignalCatcherFrame.java:9)

        "main" prio=5 tid=1 Sleeping
          | group="main" sCount=1 ucsCount=0 flags=1 obj=0x72a5b5d8 self=0xb400007b
          | held mutexes=
          at java.lang.Thread.sleep(Native method)
          - sleeping on <0x0a1b2c3d> (a java.lang.Object)
          at java.lang.Thread.sleep(Thread.java:450)
          - locked <0x0a1b2c3d> (a java.lang.Object)
          at com.example.shop.MainActivity.onCreate${'$'}lambda${'$'}0(MainActivity.kt:25)
          at com.example.shop.MainActivity.${'$'}r8${'$'}lambda${'$'}Zx81(unavailable:0)
          at android.view.View.performClick(View.java:7659)

        "OkHttp Dispatcher" prio=5 tid=12 Waiting
          at com.example.shop.BackgroundFrame.await(BackgroundFrame.java:3)
        """.trimIndent()

    fun runAll() {
        run(
            "uncaught_exception_is_stored_then_delegated_and_sent_once_at_the_next_launch",
            ::uncaughtExceptionIsStoredThenDelegatedAndSentOnceAtTheNextLaunch,
        )
        run("crash_that_cannot_be_stored_still_reaches_the_previous_handler", ::crashThatCannotBeStoredStillReachesThePreviousHandler)
        run("crash_does_not_wait_for_a_busy_client", ::crashDoesNotWaitForABusyClient)
        run("anr_and_native_crash_exits_are_reported_once_across_launches", ::anrAndNativeCrashExitsAreReportedOnceAcrossLaunches)
        run(
            "store_keeps_the_newest_batches_and_drops_only_delivered_or_rejected_ones",
            ::storeKeepsTheNewestBatchesAndDropsOnlyDeliveredOrRejectedOnes,
        )
        run("rate_limited_store_waits_and_sends_the_same_batch_or_pauses", ::rateLimitedStoreWaitsAndSendsTheSameBatchOrPauses)
        run("second_process_leaves_the_store_to_the_first", ::secondProcessLeavesTheStoreToTheFirst)
        run("install_chains_one_handler_and_sends_stored_crashes_in_the_background", ::installChainsOneHandlerAndSendsStoredCrashes)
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

    private fun uncaughtExceptionIsStoredThenDelegatedAndSentOnceAtTheNextLaunch() {
        val directory = temporaryDirectory()
        val crashed = client()
        crashed.log("evt_log_before_crash", TIMESTAMP, LogAttributes.create("cart opened", "info"))
        crashed.addBreadcrumb(IssueBreadcrumb(timestamp = TIMESTAMP, category = "navigation", message = "Checkout opened"))
        val atCrash = RecordingTransport()
        val crash = IllegalStateException("card 4242")
        val delegated = mutableListOf<Pair<Throwable, Int>>()
        withPreviousHandler({ _, throwable -> delegated += throwable to batches(directory).size }) {
            AndroidCrashReporter(directory, crashed, atCrash, now = { 1_000 }).install()
            crashOnThisThread(crash)
        }
        check(delegated == listOf(crash to 1)) { "the crash must be on disk before the previous handler runs once" }
        check(crashed.pendingEvents() == 0)
        check(atCrash.sentBodies.isEmpty())

        val nextLaunch = RecordingTransport()
        AndroidCrashReporter(directory, client(), nextLaunch).reportEarlierLaunches { emptyList() }
        val body = nextLaunch.sentBodies.single()
        listOf(
            "\"timestamp\": \"1970-01-01T00:00:01Z\"",
            "\"level\": \"critical\"",
            "\"type\": \"IllegalStateException\"",
            "\"type\": \"android.uncaught\"",
            "\"handled\": false",
            "\"stackFrames\"",
            "\"message\": \"Checkout opened\"",
            "\"id\": \"evt_log_before_crash\"",
        ).forEach { check(it in body) { "missing $it" } }
        check("card 4242" !in body)
        check(batches(directory).isEmpty())

        val laterLaunch = RecordingTransport()
        AndroidCrashReporter(directory, client(), laterLaunch).reportEarlierLaunches { emptyList() }
        check(laterLaunch.sentBodies.isEmpty())
    }

    private fun crashThatCannotBeStoredStillReachesThePreviousHandler() {
        val notADirectory = File(temporaryDirectory(), "file").apply { writeText("taken") }
        val client = client()
        client.log("evt_log_kept", TIMESTAMP, LogAttributes.create("cart opened", "info"))
        var delegated = 0
        withPreviousHandler({ _, _ -> delegated++ }) {
            AndroidCrashReporter(notADirectory, client, RecordingTransport()).install()
            crashOnThisThread(IllegalStateException())
        }
        check(delegated == 1)
        check(client.pendingEvents() == 1) { "the queue must stay when the batch was not saved" }

        withPreviousHandler(null) {
            AndroidCrashReporter(notADirectory, client, RecordingTransport()).install()
            crashOnThisThread(IllegalStateException())
        }
    }

    private fun crashDoesNotWaitForABusyClient() {
        val directory = temporaryDirectory()
        val client = client()
        client.log("evt_log_in_flight", TIMESTAMP, LogAttributes.create("cart opened", "info"))
        val sending = CountDownLatch(1)
        val release = CountDownLatch(1)
        val flush =
            thread {
                client.flush { _, _ ->
                    sending.countDown()
                    release.await(10, TimeUnit.SECONDS)
                    TransportResponse(202, 1)
                }
            }
        check(sending.await(5, TimeUnit.SECONDS))
        withPreviousHandler(null) {
            AndroidCrashReporter(directory, client, RecordingTransport(), lockWaitMillis = 50).install()
            crashOnThisThread(IllegalStateException())
        }
        check(flush.isAlive) { "the crash must return while the flush still holds the client" }
        val stored = batches(directory).single().readText()
        check("\"type\": \"android.uncaught\"" in stored)
        check("evt_log_in_flight" !in stored) { "the flush in flight owns the queued events" }
        release.countDown()
        flush.join(5_000)
        check(client.pendingEvents() == 0)
    }

    private fun anrAndNativeCrashExitsAreReportedOnceAcrossLaunches() {
        val manager = ActivityManager()
        val app = AppContext(temporaryDirectory(), manager)
        val directory = androidCrashDirectory(app)
        check(directory == File(app.getFilesDir(), "logbrew-crash-reporting"))

        fun launch(
            now: Long,
            version: String,
            transport: Transport,
        ) {
            val client = client(version)
            client.addBreadcrumb(IssueBreadcrumb(timestamp = TIMESTAMP, category = "navigation", message = "This launch"))
            AndroidCrashReporter(directory, client, transport, now = { now }).reportEarlierLaunches { androidExitRecords(app) }
        }

        val beforeInstall = ApplicationExitInfo(EXIT_ANR, timestamp = 900, pid = 38)
        manager.records = listOf(beforeInstall)
        val firstLaunch = RecordingTransport()
        launch(now = 1_000, version = "1.0.0", firstLaunch)
        check(firstLaunch.sentBodies.isEmpty()) { "exits from before the first install belong to no launch" }

        val exits =
            listOf(
                ApplicationExitInfo(EXIT_ANR, timestamp = 4_000, pid = 41, trace = anrTrace),
                ApplicationExitInfo(EXIT_CRASH, timestamp = 3_500, pid = 77),
                // Android gives a native crash a binary tombstone, which is not a thread dump to read frames from.
                ApplicationExitInfo(EXIT_NATIVE_CRASH, timestamp = 3_000, pid = 40, importance = 400, trace = anrTrace),
                beforeInstall,
            )
        manager.records = exits
        val secondLaunch = RecordingTransport()
        launch(now = 5_000, version = "2.0.0", secondLaunch)
        check(secondLaunch.sentBodies.size == 2) { "the Java crash belongs to the uncaught exception handler" }
        val (nativeCrash, anr) = secondLaunch.sentBodies
        listOf(
            "\"id\": \"evt_android_exit_3000_40\"",
            "\"title\": \"Native crash\"",
            "\"type\": \"android.native_crash\"",
            "\"exitReason\": \"native_crash\"",
            "\"foreground\": false",
        ).forEach { check(it in nativeCrash) { "missing $it" } }
        check("\"stackFrames\"" !in nativeCrash)
        listOf(
            "\"id\": \"evt_android_exit_4000_41\"",
            "\"timestamp\": \"1970-01-01T00:00:04Z\"",
            "\"title\": \"ANR\"",
            "\"level\": \"critical\"",
            "\"type\": \"ApplicationNotResponding\"",
            "\"type\": \"android.anr\"",
            "\"handled\": false",
            "\"exitReason\": \"anr\"",
            "\"foreground\": true",
            "\"function\": \"onCreate${'$'}lambda${'$'}0\"",
            "\"module\": \"com.example.shop.MainActivity\"",
            "\"version\": \"1.0.0\"",
        ).forEach { check(it in anr) { "missing $it" } }
        val anrLines = Regex("\"line\": (\\d+)").findAll(anr).map { it.groupValues[1] }.toList()
        check(anrLines == listOf("450", "25", "7659", "450", "25", "7659")) {
            "the ANR keeps the main thread's frames that have a line number, newest first"
        }
        check("2.0.0" !in anr && "This launch" !in anr) { "an exit carries the context of the launch it ended" }

        val thirdLaunch = RecordingTransport()
        launch(now = 6_000, version = "2.0.0", thirdLaunch)
        check(thirdLaunch.sentBodies.isEmpty())

        manager.records =
            listOf(ApplicationExitInfo(EXIT_ANR, timestamp = 7_000, pid = 50, traceFailure = IOException("unreadable trace"))) + exits
        launch(now = 8_000, version = "2.0.0", RecordingTransport(List(3) { TransportException.network("offline") }))
        check(batches(directory).size == 1)
        val onlineLaunch = RecordingTransport()
        launch(now = 9_000, version = "2.0.0", onlineLaunch)
        val recoveredAnr = onlineLaunch.sentBodies.single()
        check("\"id\": \"evt_android_exit_7000_50\"" in recoveredAnr && "\"stackFramesState\": \"not_captured\"" in recoveredAnr)
        check(batches(directory).isEmpty())
    }

    private fun storeKeepsTheNewestBatchesAndDropsOnlyDeliveredOrRejectedOnes() {
        val directory = temporaryDirectory()
        var clock = 0L
        withPreviousHandler(null) {
            AndroidCrashReporter(directory, client(), RecordingTransport(), now = { ++clock }).install()
            repeat(MAX_STORED_BATCHES + 2) { crashOnThisThread(IllegalStateException()) }
        }
        check(batches(directory).size == MAX_STORED_BATCHES)

        val transport = RecordingTransport(listOf(202, 400, 401, 202))
        AndroidCrashReporter(directory, client(), transport).reportEarlierLaunches { emptyList() }
        check(transport.sentBodies.size == 3) { "a batch that must wait stops the launch's sends" }
        check("\"timestamp\": \"1970-01-01T00:00:00.003Z\"" in transport.sentBodies.first()) { "the 2 oldest crashes leave a full store" }
        check(batches(directory).size == MAX_STORED_BATCHES - 2)
    }

    private class Reply(
        val status: Int = 429,
        val retryAfter: String? = null,
        val body: String = "",
    )

    private fun rateLimitedStoreWaitsAndSendsTheSameBatchOrPauses() {
        val gmt = DateTimeFormatter.ofPattern("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US)

        fun httpDate(secondsFromNow: Long) = gmt.format(ZonedDateTime.now(ZoneOffset.UTC).plusSeconds(secondsFromNow))
        val replies =
            ArrayDeque(
                listOf(
                    Reply(retryAfter = "7"),
                    Reply(retryAfter = httpDate(120)),
                    Reply(body = """{"code":"rate_limited"}"""),
                    Reply(retryAfter = httpDate(-60)),
                    Reply(status = 202),
                    Reply(retryAfter = "7", body = """{"code":"usage_limit_exceeded"}"""),
                    Reply(retryAfter = "soon", body = """{"code":"rate_limited","pad":"${"x".repeat(4_096)}"}"""),
                    Reply(status = 202),
                ),
            )
        val bodies = mutableListOf<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/events") { exchange ->
            bodies += exchange.requestBody.readBytes().decodeToString()
            val reply = replies.removeFirst()
            reply.retryAfter?.let { exchange.responseHeaders.add("Retry-After", it) }
            val bytes = reply.body.toByteArray()
            exchange.sendResponseHeaders(reply.status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val directory = temporaryDirectory()
            var clock = 0L
            withPreviousHandler(null) {
                AndroidCrashReporter(directory, client(), RecordingTransport(), now = { ++clock }).install()
                repeat(2) { crashOnThisThread(IllegalStateException()) }
            }
            val transport = HttpTransport(endpoint = "http://127.0.0.1:${server.address.port}/v1/events")
            val waits = mutableListOf<Long>()
            val reporter = AndroidCrashReporter(directory, client(), transport, sleep = { waits += it })

            reporter.reportEarlierLaunches { emptyList() }
            check(bodies.size == 6 && bodies.take(5).distinct().size == 1) { "the oldest batch is sent again unchanged after each wait" }
            check(waits.size == 4) { "waits: $waits" }
            check(waits[0] in 7_000..7_700) { "Retry-After seconds plus at most 10% jitter: ${waits[0]}" }
            check(waits[1] in 118_000..132_000) { "Retry-After GMT date: ${waits[1]}" }
            check(waits[2] in 4_000..4_400) { "rate_limited with no Retry-After backs off 4 seconds on the 3rd wait: ${waits[2]}" }
            check(waits[3] in 1_000..1_100) { "a past date waits the 1 second minimum: ${waits[3]}" }
            check(batches(directory).size == 1) { "usage_limit_exceeded pauses even with a Retry-After" }

            reporter.reportEarlierLaunches { emptyList() }
            check(bodies.size == 7 && waits.size == 4) { "an unreadable Retry-After and a code past 4 KiB pause" }
            check(batches(directory).size == 1)

            reporter.reportEarlierLaunches { emptyList() }
            check(bodies.size == 8 && bodies[7] == bodies[5] && batches(directory).isEmpty())
        } finally {
            server.stop(0)
        }
    }

    private fun secondProcessLeavesTheStoreToTheFirst() {
        val directory = temporaryDirectory()
        withPreviousHandler(null) {
            AndroidCrashReporter(directory, client(), RecordingTransport()).install()
            crashOnThisThread(IllegalStateException())
        }
        val transport = RecordingTransport()
        val reporter = AndroidCrashReporter(directory, client(), transport)
        RandomAccessFile(File(directory, "lock"), "rw").channel.use { channel ->
            channel.lock().use { reporter.reportEarlierLaunches { emptyList() } }
        }
        check(transport.sentBodies.isEmpty() && batches(directory).size == 1)
        reporter.reportEarlierLaunches { emptyList() }
        check(transport.sentBodies.size == 1)
    }

    private fun installChainsOneHandlerAndSendsStoredCrashes() {
        try {
            LogBrewAndroid.installCrashReporting("not a context", client())
            error("expected configuration_error")
        } catch (error: SdkException) {
            check(error.code == "configuration_error")
        }

        // Android 10 and earlier have no exit records, so the activity service gives nothing to read.
        val app = AppContext(temporaryDirectory(), activityManager = null)
        val directory = androidCrashDirectory(app)
        withPreviousHandler(null) {
            AndroidCrashReporter(directory, client(), RecordingTransport()).install()
            crashOnThisThread(IllegalStateException())
        }
        val sent = ConcurrentLinkedQueue<String>()
        val transport =
            Transport { _, body ->
                sent += body
                TransportResponse(202, 1)
            }
        val crash = IllegalStateException()
        val delegated = mutableListOf<Throwable>()
        withPreviousHandler({ _, throwable -> delegated += throwable }) {
            LogBrewAndroid.installCrashReporting(app, client(), transport)
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (sent.size < 1 && System.nanoTime() < deadline) {
                Thread.sleep(10)
            }
            LogBrewAndroid.installCrashReporting(app, client(), transport)
            crashOnThisThread(crash)
        }
        check(sent.size == 1 && "\"type\": \"android.uncaught\"" in sent.single())
        check(delegated == listOf(crash))
        check(batches(directory).size == 1) { "a second install must not store the crash twice" }
    }

    private class AppContext(
        private val files: File,
        private val activityManager: ActivityManager?,
    ) : Context() {
        override fun getFilesDir(): File = files

        override fun getSystemService(name: String): Any? = activityManager.takeIf { name == "activity" }
    }

    private fun client(version: String = "1.0.0"): LogBrewClient =
        LogBrewClient.create(
            apiKey = "LOGBREW_API_KEY",
            sdkName = "logbrew-kotlin-tests",
            sdkVersion = "0.1.0",
            context = TelemetryContext(resource = TelemetryResource(service = TelemetryNamedVersion("checkout", version))),
            includeAutomaticContext = false,
        )

    private fun temporaryDirectory(): File = Files.createTempDirectory("logbrew-crash-tests").toFile()

    private fun batches(directory: File): List<File> = directory.listFiles { file -> file.name.startsWith("batch-") }.orEmpty().toList()

    private fun crashOnThisThread(throwable: Throwable) {
        Thread.getDefaultUncaughtExceptionHandler().uncaughtException(Thread.currentThread(), throwable)
    }

    /** Runs [block] with [previous] as the handler that crash reporting finds, then puts the real one back. */
    private fun withPreviousHandler(
        previous: Thread.UncaughtExceptionHandler?,
        block: () -> Unit,
    ) {
        val original = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler(previous)
        try {
            block()
        } finally {
            Thread.setDefaultUncaughtExceptionHandler(original)
        }
    }
}
