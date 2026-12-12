package android.app

import java.io.InputStream

/** Stand-in for the Android class, with the method that crash reporting calls by reflection. */
class ActivityManager(
    var records: List<ApplicationExitInfo> = emptyList(),
) {
    fun getHistoricalProcessExitReasons(
        packageName: String?,
        pid: Int,
        maxNum: Int,
    ): List<ApplicationExitInfo> {
        check(packageName == null && pid == 0) { "crash reporting must ask for every process of the app" }
        return records.take(maxNum)
    }
}

/** Stand-in for the Android class, with the methods that crash reporting calls by reflection. */
class ApplicationExitInfo(
    private val reason: Int,
    private val timestamp: Long,
    private val pid: Int,
    private val importance: Int = 100,
    private val trace: String? = null,
    private val traceFailure: Exception? = null,
) {
    fun getReason(): Int = reason

    fun getTimestamp(): Long = timestamp

    fun getPid(): Int = pid

    fun getImportance(): Int = importance

    fun getTraceInputStream(): InputStream? {
        traceFailure?.let { throw it }
        return trace?.byteInputStream()
    }
}
