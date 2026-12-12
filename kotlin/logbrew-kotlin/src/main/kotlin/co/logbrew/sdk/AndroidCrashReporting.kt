package co.logbrew.sdk

import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.RandomAccessFile
import java.nio.channels.OverlappingFileLockException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.time.Instant
import java.util.UUID

internal const val MAX_STORED_BATCHES = 16
private const val MAX_ANR_TRACE_LINES = 20_000
private const val CRASH_LOCK_WAIT_MILLIS = 2_000L
private const val IMPORTANCE_FOREGROUND = 100
private const val EXIT_MARKER = "exit-marker"
private const val LAUNCH_CONTEXT = "launch-context.json"
private val anrFramePattern = Regex("""^\s+at (.+)\.([^.(]+)\(([^:()]*)(?::(\d+))?\)$""")

/** One process exit that Android recorded for the app. */
internal class AndroidExitRecord(
    val reason: Int,
    val timestampMillis: Long,
    val pid: Int,
    val foreground: Boolean,
    val trace: () -> InputStream?,
)

/** The `ApplicationExitInfo` reasons that are app failures no handler in the process can report. */
private enum class AndroidExitKind(
    val reason: Int,
    val slug: String,
    val title: String,
    val exceptionType: String,
) {
    NATIVE_CRASH(5, "native_crash", "Native crash", "NativeCrash"),
    ANR(6, "anr", "ANR", "ApplicationNotResponding"),
}

/**
 * Saves each uncaught exception as a batch file, and sends the stored batches and the exit records of
 * earlier launches. Every step fails open: the app's own crash handling always runs.
 */
internal class AndroidCrashReporter(
    private val directory: File,
    private val client: LogBrewClient,
    private val transport: Transport,
    private val now: () -> Long = System::currentTimeMillis,
    private val lockWaitMillis: Long = CRASH_LOCK_WAIT_MILLIS,
    private val sleep: (Long) -> Unit = Thread::sleep,
) : Thread.UncaughtExceptionHandler {
    private var previous: Thread.UncaughtExceptionHandler? = null

    fun install() {
        previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler(this)
    }

    override fun uncaughtException(
        thread: Thread,
        throwable: Throwable,
    ) {
        try {
            storeCrash(throwable)
        } catch (_: Throwable) {
            // A crash report that cannot be saved must never hide the crash from the app's own handler.
        } finally {
            previous?.uncaughtException(thread, throwable)
        }
    }

    @Synchronized
    private fun storeCrash(throwable: Throwable) {
        val millis = now()
        val issue =
            StoredIssue(
                id = "evt_android_crash_${UUID.randomUUID()}",
                timestamp = Instant.ofEpochMilli(millis).toString(),
                attributes =
                    IssueAttributes
                        .fromThrowable(throwable, mechanismType = "android.uncaught", handled = false)
                        .copy(level = "fatal", metadata = mapOf("source" to "android")),
            )
        client.moveToCrashBatch(issue, lockWaitMillis) { body ->
            writeAtomically(batchName(millis, "crash-${issue.id.takeLast(8)}"), body, temporaryName = "crash.tmp")
        }
    }

    /** Runs once per launch, off the main thread. A second process of the app that runs it at the same time skips it. */
    fun reportEarlierLaunches(exitRecords: () -> List<AndroidExitRecord>) {
        try {
            directory.mkdirs()
            RandomAccessFile(File(directory, "lock"), "rw").channel.use { channel ->
                try {
                    channel.tryLock()
                } catch (_: OverlappingFileLockException) {
                    null
                } ?: return
                storeExitRecords(exitRecords)
                sendStoredBatches()
            }
        } catch (_: Exception) {
            // Stored batches and unreported exit records stay for the next launch.
        }
    }

    private fun storeExitRecords(exitRecords: () -> List<AndroidExitRecord>) {
        val marker = File(directory, EXIT_MARKER)
        val launchContext = File(directory, LAUNCH_CONTEXT)
        val reportedUntil = if (marker.isFile) marker.readText().trim().toLongOrNull() else null
        if (reportedUntil == null) {
            // Exits from before the first launch with crash reporting belong to no launch the SDK saw.
            writeAtomically(EXIT_MARKER, now().toString())
        } else {
            val issues =
                exitRecords()
                    .filter { it.timestampMillis > reportedUntil }
                    .mapNotNull { record -> exitIssue(record)?.let { record to it } }
            if (issues.isNotEmpty()) {
                val context =
                    if (launchContext.isFile) {
                        launchContext.readText().trim().takeIf { it.startsWith("{") }
                    } else {
                        null
                    }
                issues.forEach { (record, issue) ->
                    // The name comes from the record, so a launch that stops before the marker moves writes the same files again.
                    writeAtomically(batchName(record.timestampMillis, "exit-${record.pid}"), client.exitBatchJson(issue, context))
                }
                writeAtomically(EXIT_MARKER, issues.maxOf { (record, _) -> record.timestampMillis }.toString())
            }
        }
        client.launchContextJson()?.let { writeAtomically(LAUNCH_CONTEXT, it) } ?: launchContext.delete()
    }

    private fun exitIssue(record: AndroidExitRecord): StoredIssue? {
        val kind = AndroidExitKind.entries.firstOrNull { it.reason == record.reason } ?: return null
        val frames =
            if (kind == AndroidExitKind.ANR) {
                try {
                    record
                        .trace()
                        ?.bufferedReader()
                        ?.use { anrMainThreadFrames(it.lineSequence()) }
                        .orEmpty()
                } catch (_: Exception) {
                    emptyList()
                }
            } else {
                emptyList()
            }
        return StoredIssue(
            id = "evt_android_exit_${record.timestampMillis}_${record.pid}",
            timestamp = Instant.ofEpochMilli(record.timestampMillis).toString(),
            attributes =
                issueAttributesFromStack(
                    title = kind.title,
                    exceptionType = kind.exceptionType,
                    mechanism = IssueExceptionMechanism("android.${kind.slug}", handled = false),
                    elements = frames,
                ).withMetadata(
                    mapOf("source" to "android.exit", "exitReason" to kind.slug, "foreground" to record.foreground),
                ),
        )
    }

    /** Sends the oldest batch first. After a timed rate-limit wait, it sends the same batch again. */
    private fun sendStoredBatches() {
        var waitsInARow = 0
        for (batch in storedBatches()) {
            val body = batch.readText()
            var outcome = client.sendStoredBatch(transport, body)
            while (outcome is StoredBatchOutcome.RateLimited) {
                sleep(rateLimitWaitMillis(outcome.retryAfter, outcome.code, waitsInARow++) ?: return)
                outcome = client.sendStoredBatch(transport, body)
            }
            if (outcome == StoredBatchOutcome.RetryLater) {
                return
            }
            waitsInARow = 0
            batch.delete()
        }
    }

    private fun storedBatches(): List<File> =
        directory
            .listFiles { file -> file.name.startsWith("batch-") && file.name.endsWith(".json") }
            .orEmpty()
            .sortedBy { it.name }

    /** Names sort by time, so the oldest batch is sent first and dropped first when the store is full. */
    private fun batchName(
        millis: Long,
        suffix: String,
    ): String = "batch-${millis.toString().padStart(13, '0')}-$suffix.json"

    private fun writeAtomically(
        name: String,
        text: String,
        temporaryName: String = "$name.tmp",
    ) {
        directory.mkdirs()
        val temporary = File(directory, temporaryName)
        FileOutputStream(temporary).use { output ->
            output.write(text.toByteArray(Charsets.UTF_8))
            output.fd.sync()
        }
        val target = File(directory, name).toPath()
        try {
            Files.move(
                temporary.toPath(),
                target,
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING,
            )
        } catch (_: AtomicMoveNotSupportedException) {
            Files.move(temporary.toPath(), target, StandardCopyOption.REPLACE_EXISTING)
        }
        storedBatches().dropLast(MAX_STORED_BATCHES).forEach { it.delete() }
    }
}

/** Reads the main thread's Java frames, newest first, from the thread dump that Android saves for an ANR. */
internal fun anrMainThreadFrames(lines: Sequence<String>): List<StackTraceElement> =
    lines
        .take(MAX_ANR_TRACE_LINES)
        .dropWhile { !it.startsWith("\"main\" ") }
        .drop(1)
        .takeWhile { it.isNotBlank() }
        .mapNotNull { anrFramePattern.matchEntire(it) }
        .map { match ->
            val (className, method, file, line) = match.destructured
            StackTraceElement(className, method, file.ifBlank { null }, line.toIntOrNull() ?: 0)
        }.toList()

/** The app-private folder for crash batches. Android is reached by reflection, so the SDK needs no Android dependency. */
internal fun androidCrashDirectory(context: Any): File {
    val files =
        try {
            Class
                .forName("android.content.Context")
                .takeIf { it.isInstance(context) }
                ?.getMethod("getFilesDir")
                ?.invoke(context) as? File
        } catch (_: ReflectiveOperationException) {
            null
        } ?: throw SdkException("configuration_error", "crash reporting needs an Android Context")
    return File(files, "logbrew-crash-reporting")
}

/** Returns the newest exit records of the app, or none before Android 11. */
internal fun androidExitRecords(context: Any): List<AndroidExitRecord> =
    try {
        val manager =
            Class
                .forName("android.content.Context")
                .getMethod("getSystemService", String::class.java)
                .invoke(context, "activity")
        val exitInfo = Class.forName("android.app.ApplicationExitInfo")
        val records =
            Class
                .forName("android.app.ActivityManager")
                .getMethod(
                    "getHistoricalProcessExitReasons",
                    String::class.java,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                ).invoke(manager, null, 0, MAX_STORED_BATCHES) as List<*>
        records.filterNotNull().map { record ->
            fun read(method: String): Any? = exitInfo.getMethod(method).invoke(record)
            AndroidExitRecord(
                reason = read("getReason") as Int,
                timestampMillis = read("getTimestamp") as Long,
                pid = read("getPid") as Int,
                foreground = read("getImportance") == IMPORTANCE_FOREGROUND,
                trace = { read("getTraceInputStream") as? InputStream },
            )
        }
    } catch (_: Exception) {
        emptyList()
    }
