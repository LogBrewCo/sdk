import co.logbrew.sdk.HttpTransport
import co.logbrew.sdk.LogAttributes
import co.logbrew.sdk.LogBrewAndroid
import co.logbrew.sdk.LogBrewClient
import co.logbrew.sdk.SdkException
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetSocketAddress
import java.util.concurrent.ConcurrentLinkedQueue

fun clientWithoutKeySendsWithServerApiKeyVariable() = runServerApiKeyCase("env_key", " env-server-key\n")

fun missingKeyNamesTheServerApiKeyVariable() = runServerApiKeyCase("missing_key", " \n")

/** Starts this test program again in a child JVM that owns its environment, with the case name as its argument. */
private fun runServerApiKeyCase(
    name: String,
    serverApiKey: String,
) {
    val java = System.getProperty("java.home") + File.separator + "bin" + File.separator + "java"
    val builder =
        ProcessBuilder(java, "-cp", System.getProperty("java.class.path"), "LogBrewKotlinTestKt", name)
            .redirectErrorStream(true)
    builder.environment()["LOGBREW_SERVER_API_KEY"] = serverApiKey
    val process = builder.start()
    val output = process.inputStream.readBytes().toString(Charsets.UTF_8)
    check(process.waitFor() == 0) { "$name failed: $output" }
}

fun runServerApiKeyChild(name: String) {
    when (name) {
        "env_key" -> {
            val (authorization, body) = sentRequest(null)
            check(authorization == "Bearer env-server-key" && "\"evt_server_key_001\"" in body) { "sent $authorization: $body" }
            check(sentRequest(" explicit-key\r\n").first == "Bearer explicit-key") { "an explicit key must win" }
            val androidError = runCatching { LogBrewAndroid.createClient(apiKey = " ", appName = "shop-android") }.exceptionOrNull()
            check(androidError is SdkException && androidError.code == "validation_error") {
                "Android clients must not read LOGBREW_SERVER_API_KEY: $androidError"
            }
        }

        "missing_key" -> {
            val error =
                runCatching { LogBrewClient.create(sdkName = "logbrew-kotlin-test", sdkVersion = "1.0.0") }
                    .exceptionOrNull()
            check(error is SdkException && error.code == "configuration_error" && "LOGBREW_SERVER_API_KEY" in error.detailMessage) {
                "unexpected error: $error"
            }
        }

        else -> {
            error("unknown case $name")
        }
    }
}

/** Sends 1 event to a local intake that answers HTTP 202, and returns the authorization header and body it received. */
private fun sentRequest(explicitKey: String?): Pair<String, String> {
    val requests = ConcurrentLinkedQueue<Pair<String, String>>()
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    server.createContext("/v1/events") { exchange ->
        requests += exchange.requestHeaders.getFirst("authorization").orEmpty() to exchange.requestBody.readBytes().decodeToString()
        exchange.sendResponseHeaders(202, -1)
        exchange.close()
    }
    server.start()
    try {
        val client = LogBrewClient.create(apiKey = explicitKey, sdkName = "logbrew-kotlin-test", sdkVersion = "1.0.0")
        client.log("evt_server_key_001", "2026-11-27T10:00:00Z", LogAttributes(message = "first event", level = "info"))
        val response = client.flush(HttpTransport(endpoint = "http://127.0.0.1:${server.address.port}/v1/events"))
        check(response.statusCode == 202 && requests.size == 1) { "flush sent ${requests.size} requests: $response" }
        return requests.single()
    } finally {
        server.stop(0)
    }
}
