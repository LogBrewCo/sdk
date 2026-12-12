package android.content

import java.io.File

/** Stand-in for the Android class, with the methods that crash reporting calls by reflection. */
abstract class Context {
    abstract fun getFilesDir(): File

    abstract fun getSystemService(name: String): Any?
}
