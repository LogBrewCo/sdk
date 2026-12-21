#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/native_verifier.sh"
package_dir="$repo_root/java/logbrew-java"
tmp_dir="$(mktemp -d)"
spring_boot_version="${LOGBREW_APP_SPRING_BOOT_VERSION:-3.2.5}"
spring_kafka_version="${LOGBREW_APP_SPRING_KAFKA_VERSION:-3.1.4}"

# shellcheck source=scripts/java_logback_deps.sh
source "$repo_root/scripts/java_logback_deps.sh"

read_pom_version() {
  python3 - "$1" <<'PY'
import sys
import xml.etree.ElementTree as ET

root = ET.parse(sys.argv[1]).getroot()
namespace = {"m": "http://maven.apache.org/POM/4.0.0"}
version = root.findtext("m:version", namespaces=namespace)
if not version:
    raise SystemExit(f"missing POM version in {sys.argv[1]}")
print(version)
PY
}

print_failure_diagnostics() {
  local status=$1
  if [ "$status" -eq 0 ]; then
    return
  fi

  echo "spring boot real-user smoke failed with exit $status" >&2
  for file in \
    "$tmp_dir/spring-boot.stderr.json" \
    "$tmp_dir/spring-boot.stdout.json" \
    "$tmp_dir/gradle-deps.txt"; do
    if [ -s "$file" ]; then
      echo "--- ${file#"$tmp_dir/"} ---" >&2
      tail -n 80 "$file" >&2
    fi
  done
}

cleanup() {
  local status=$?
  print_failure_diagnostics "$status"
  rm -rf "$tmp_dir"
  exit "$status"
}

trap cleanup EXIT
java_version="$(read_pom_version "$package_dir/pom.xml")"
java_jar="$tmp_dir/logbrew-sdk-$java_version.jar"

if ! command -v gradle >/dev/null 2>&1; then
  echo "gradle is required for the Spring Boot real-user smoke" >&2
  exit 1
fi

main_sources="$tmp_dir/main-sources.txt"
find "$package_dir/src/main/java" -name '*.java' | sort > "$main_sources"

mkdir -p "$tmp_dir/classes" "$tmp_dir/jar-stage/META-INF/maven/co.logbrew/logbrew-sdk"
java_logback_classpath="$(fetch_java_logback_deps "$tmp_dir/java-logback-deps")"
java_opentelemetry_classpath="$(fetch_java_opentelemetry_deps "$tmp_dir/java-opentelemetry-deps")"
java_servlet_classpath="$(fetch_java_servlet_deps "$tmp_dir/java-servlet-deps")"
java_spring_boot_classpath="$(fetch_java_spring_boot_deps "$tmp_dir/java-spring-boot-deps")"
java_spring_kafka_classpath="$(fetch_java_spring_kafka_deps "$tmp_dir/java-spring-kafka-deps")"
java_spring_web_classpath="$(fetch_java_spring_web_deps "$tmp_dir/java-spring-web-deps")"
java_optional_classpath="$java_logback_classpath:$java_opentelemetry_classpath:$java_servlet_classpath:$java_spring_boot_classpath:$java_spring_kafka_classpath:$java_spring_web_classpath"

javac -Xlint:all -Werror --release 11 -cp "$java_optional_classpath" -d "$tmp_dir/classes" @"$main_sources"
cp "$package_dir/pom.xml" "$tmp_dir/jar-stage/META-INF/maven/co.logbrew/logbrew-sdk/pom.xml"
cp "$package_dir/README.md" "$tmp_dir/jar-stage/README.md"
cp -R "$tmp_dir/classes/co" "$tmp_dir/jar-stage/co"
if [ -d "$package_dir/src/main/resources" ]; then
  cp -R "$package_dir/src/main/resources/." "$tmp_dir/jar-stage/"
fi
jar --create --file "$java_jar" -C "$tmp_dir/jar-stage" .

maven_dir="$tmp_dir/maven/co/logbrew/logbrew-sdk/$java_version"
mkdir -p "$maven_dir"
cp "$java_jar" "$maven_dir/logbrew-sdk-$java_version.jar"
cp "$package_dir/pom.xml" "$maven_dir/logbrew-sdk-$java_version.pom"

gradle_app="$tmp_dir/spring-boot-app"
gradle_home="$tmp_dir/gradle-home"
mkdir -p "$gradle_app/src/main/java/app" "$gradle_home"
cat > "$gradle_app/settings.gradle" <<'EOF'
rootProject.name = "logbrew-spring-boot-smoke"
EOF
cat > "$gradle_app/build.gradle" <<EOF
plugins {
    id 'application'
}

repositories {
    maven {
        url = uri('$tmp_dir/maven')
    }
    maven {
        url = uri('https://maven-central.storage-download.googleapis.com/maven2')
    }
    mavenCentral()
}

dependencies {
    implementation 'co.logbrew:logbrew-sdk:$java_version'
    implementation 'org.springframework.boot:spring-boot-starter:$spring_boot_version'
    implementation 'org.springframework.boot:spring-boot-starter-web:$spring_boot_version'
    implementation 'org.springframework.kafka:spring-kafka:$spring_kafka_version'
}

application {
    mainClass = 'app.Main'
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

tasks.withType(JavaCompile).configureEach {
    options.release = 17
    options.compilerArgs.addAll(['-Xlint:all', '-Werror'])
}
EOF
cat > "$gradle_app/src/main/java/app/Main.java" <<'JAVA'
package app;

import ch.qos.logback.classic.LoggerContext;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewLogbackAppender;
import co.logbrew.sdk.LogBrewSpringExceptionResolver;
import co.logbrew.sdk.RecordingTransport;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.LinkedHashMap;
import java.util.Map;
import javax.sql.DataSource;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.SpringBootVersion;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cache.Cache;
import org.springframework.cache.CacheManager;
import org.springframework.cache.concurrent.ConcurrentMapCacheManager;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.core.env.Environment;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class Main implements CommandLineRunner {
    private static final String TRACEPARENT =
        "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01";
    private static final String FAILURE_TRACEPARENT =
        "00-11111111111111111111111111111111-2222222222222222-01";
    private static final LogBrewClient CLIENT = LogBrewClient.create("LOGBREW_API_KEY", "spring-boot-smoke", "0.1.0");
    private static final RecordingTransport TRANSPORT = RecordingTransport.alwaysAccept();

    private final Environment environment;

    public Main(Environment environment) {
        this.environment = environment;
    }

    public static void main(String[] args) throws Exception {
        SpringApplication app = new SpringApplication(Main.class);
        app.setWebApplicationType(WebApplicationType.SERVLET);
        app.setDefaultProperties(defaultProperties());
        ConfigurableApplicationContext context = app.run(args);
        require(
            context.containsBean("logBrewJdbcDataSourcePostProcessor"),
            "Spring Boot JDBC auto-configuration registers DataSource post-processor"
        );
        require(
            context.containsBean("logBrewSpringCacheManagerPostProcessor"),
            "Spring Boot cache auto-configuration registers CacheManager post-processor"
        );
        require(
            context.containsBean("logBrewSpringExceptionResolver"),
            "Spring Boot exception auto-configuration registers resolver"
        );
        require(context.containsBean("logBrewSpringKafkaBeanPostProcessor"), "Spring Kafka processor starts");
        require(
            context.getBean(LogBrewSpringExceptionResolver.class) != null,
            "Spring Boot exception resolver bean has public integration type"
        );
        require(
            context.getBean(DataSource.class).toString().contains("LogBrewJdbcTracing"),
            "Spring Boot JDBC auto-configuration wraps the DataSource bean"
        );
        require(
            context.getBean(CacheManager.class).toString().contains("LogBrewSpringCacheTracing"),
            "Spring Boot cache auto-configuration wraps the CacheManager bean"
        );
        context.close();

        String body = TRANSPORT.lastBody().orElseThrow(() -> new AssertionError("expected LogBrew batch"));
        System.out.println(body);
        require(CLIENT.pendingEvents() == 0, "Spring Boot appender stop flush clears queue");
        require(TRANSPORT.sentBodies().size() == 1, "Spring Boot appender sends one batch");
        require(occurrences(body, "\"type\": \"log\"") == 3, "Spring Boot appender captures three logs");
        require(occurrences(body, "\"type\": \"span\"") == 8, "Spring Boot captures two requests, JDBC, and cache spans");
        require(occurrences(body, "\"type\": \"metric\"") == 2, "Spring Boot servlet filter captures two metrics");
        require(occurrences(body, "\"type\": \"issue\"") == 1, "Spring Boot captures one controller issue");
        require(body.contains("\"logger\": \"app.checkout\""), "captures app logger");
        require(body.contains("\"source\": \"logback\""), "records Logback source");
        require(body.contains("\"source\": \"jakarta-servlet\""), "records servlet source");
        require(body.contains("\"source\": \"jdbc.connection\""), "records JDBC connection source");
        require(body.contains("\"source\": \"jdbc.statement\""), "records JDBC statement source");
        require(body.contains("\"source\": \"jdbc.transaction\""), "records JDBC transaction source");
        require(body.contains("\"source\": \"cache.operation\""), "records Spring cache source");
        require(body.contains("\"springApplicationName\": \"checkout-service\""), "captures Spring application name");
        require(body.contains("\"mdc.traceId\": \"trace_123\""), "captures MDC trace id");
        require(body.contains("\"kv.cartId\": 42"), "captures SLF4J key value pair");
        require(body.contains("\"kv.routeVerified\": true"), "captures request handler log key value pair");
        require(body.contains("\"level\": \"warning\""), "maps warn level");
        require(body.contains("\"level\": \"error\""), "maps error level");
        require(body.contains("\"exceptionType\": \"IllegalStateException\""), "captures exception type");
        require(body.contains("\"name\": \"POST /checkout/{cartId}\""), "uses Spring route template for request span");
        require(body.contains("\"name\": \"jdbc:CONNECT\""), "auto-configured JDBC acquisition span");
        require(body.contains("\"name\": \"jdbc:SELECT\""), "auto-configured JDBC statement span");
        require(body.contains("\"name\": \"jdbc:COMMIT\""), "auto-configured JDBC transaction span");
        require(body.contains("\"name\": \"cache:put\""), "auto-configured Spring cache put span");
        require(body.contains("\"name\": \"cache:get\""), "auto-configured Spring cache get span");
        require(body.contains("\"name\": \"cache:evictIfPresent\""), "auto-configured Spring cache evict span");
        require(body.contains("\"name\": \"http.server.duration\""), "captures request duration metric");
        require(
            body.contains("\"description\": \"Duration of one completed server request.\""),
            "captures request duration metric meaning"
        );
        require(body.contains("\"dbSystem\": \"postgresql\""), "records configured JDBC system");
        require(body.contains("\"dbName\": \"orders\""), "records configured JDBC database name");
        require(body.contains("\"cacheSystem\": \"spring-cache\""), "records configured cache system");
        require(body.contains("\"cacheName\": \"checkout-cache\""), "records Spring cache name");
        require(body.contains("\"cacheHit\": true"), "records Spring cache hit");
        require(body.contains("\"cacheWrite\": true"), "records Spring cache write/delete");
        require(body.contains("\"routeTemplate\": \"/checkout/{cartId}\""), "records route template metadata");
        require(body.contains("\"routeSource\": \"spring_best_matching_pattern\""), "records Spring route source");
        require(body.contains("\"statusCode\": 202"), "captures HTTP status");
        require(body.contains("\"title\": \"POST /checkout/{cartId}/fail failed\""), "records safe controller issue title");
        require(body.contains("\"type\": \"CheckoutFailure\""), "records typed controller exception");
        require(body.contains("\"type\": \"spring.mvc.exception_resolver\""), "records Spring exception mechanism");
        require(body.contains("\"handled\": false"), "records escaped controller state");
        require(body.contains("\"filename\": \"Main.java\""), "records basename-only controller frame");
        require(body.contains("\"function\": \"failCheckout\""), "records controller frame function");
        require(body.contains("\"module\": \"app.Main$CheckoutController\""), "records controller frame module");
        require(body.contains("\"source\": \"spring-mvc\""), "records Spring MVC issue source");
        require(body.contains("\"traceId\": \"4bf92f3577b34da6a3ce929d0e0e4736\""), "continues incoming trace id");
        require(body.contains("\"parentSpanId\": \"00f067aa0ba902b7\""), "links incoming parent span");
        require(body.contains("\"traceId\": \"11111111111111111111111111111111\""), "continues failure trace id");
        require(body.contains("\"parentSpanId\": \"2222222222222222\""), "links failure parent span");
        require(!body.contains("checkout/42"), "omits raw high-cardinality request path");
        require(!body.contains("debug=hidden"), "omits query string");
        require(!body.contains("user-entered checkout value"), "omits controller exception message");
        require(!body.contains("traceparent"), "omits raw propagation header");
        require(!body.contains("synthetic_column"), "omits raw JDBC query column");
        require(!body.contains("synthetic_value"), "omits raw JDBC query literal");
        require(!body.contains("jdbc_user_fixture"), "omits JDBC login argument");
        require(!body.contains("jdbc_pass_fixture"), "omits JDBC second login argument");
        require(!body.contains("checkoutDataSource"), "omits Spring data-source bean name");
        require(!body.contains("checkoutCacheManager"), "omits Spring cache-manager bean name");
        require(!body.contains("cart:private-cache-key"), "omits raw cache key");
        require(!body.contains("cache-fixture-value"), "omits raw cache value");
        require(!body.contains("logbackStackTrace"), "omits stack text by default");
        System.err.println("{\"ok\":true,\"springBootVersion\":\"" + SpringBootVersion.getVersion() + "\",\"events\":14}");
    }

    @Override
    public void run(String... args) throws Exception {
        ch.qos.logback.classic.Logger logger = logbackLogger("app.checkout");
        ch.qos.logback.classic.Level originalLevel = logger.getLevel();
        boolean originalAdditive = logger.isAdditive();
        LogBrewLogbackAppender appender = new LogBrewLogbackAppender(CLIENT, TRANSPORT, false);
        appender.setName("LOGBREW");
        appender.setEventIdPrefix("spring_boot_logback");
        appender.setMetadata(springMetadata());
        appender.start();
        try {
            logger.setAdditive(false);
            logger.setLevel(ch.qos.logback.classic.Level.TRACE);
            logger.addAppender(appender);
            MDC.put("traceId", "trace_123");
            logger.atWarn().addKeyValue("cartId", Integer.valueOf(42)).log("spring boot checkout");
            logger.error("spring boot checkout failed", new IllegalStateException("database unavailable"));
            exerciseRequests();
        } finally {
            MDC.remove("traceId");
            logger.detachAppender(appender);
            logger.setLevel(originalLevel);
            logger.setAdditive(originalAdditive);
            appender.stop();
        }
    }

    @Bean
    LogBrewClient logBrewClient() {
        return CLIENT;
    }

    @Bean
    DataSource checkoutDataSource() {
        return fakeDataSource();
    }

    @Bean
    CacheManager checkoutCacheManager() {
        return new ConcurrentMapCacheManager("checkout-cache");
    }

    private static Map<String, Object> defaultProperties() {
        Map<String, Object> values = new LinkedHashMap<>();
        values.put("spring.application.name", "checkout-service");
        values.put("spring.main.banner-mode", "off");
        values.put("logging.level.root", "error");
        values.put("server.address", "127.0.0.1");
        values.put("server.port", "0");
        values.put("server.error.include-message", "always");
        values.put("server.error.include-exception", "true");
        values.put("logbrew.jdbc.trace-connection-acquisition", "true");
        values.put("logbrew.jdbc.trace-transactions", "true");
        values.put("logbrew.jdbc.db-system", "postgresql");
        values.put("logbrew.jdbc.db-name", "orders");
        values.put("logbrew.cache.system", "spring-cache");
        values.put("logbrew.kafka.enabled", "true");
        return values;
    }

    private void exerciseRequests() throws Exception {
        int port = Integer.parseInt(environment.getRequiredProperty("local.server.port"));
        HttpRequest request = HttpRequest.newBuilder(
                URI.create("http://127.0.0.1:" + port + "/checkout/42?debug=hidden"))
            .header("traceparent", TRACEPARENT)
            .POST(HttpRequest.BodyPublishers.noBody())
            .build();
        HttpResponse<String> response =
            HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString());
        require(
            response.statusCode() == 202,
            "Spring Boot request returns 202, got " + response.statusCode() + " body=" + response.body()
        );

        HttpRequest failureRequest = HttpRequest.newBuilder(
                URI.create("http://127.0.0.1:" + port + "/checkout/42/fail?debug=hidden_failure"))
            .header("traceparent", FAILURE_TRACEPARENT)
            .POST(HttpRequest.BodyPublishers.noBody())
            .build();
        HttpResponse<String> failureResponse =
            HttpClient.newHttpClient().send(failureRequest, HttpResponse.BodyHandlers.ofString());
        require(
            failureResponse.statusCode() == 500,
            "Spring Boot controller failure returns 500, got " + failureResponse.statusCode()
        );
    }

    private Map<String, Object> springMetadata() {
        Map<String, Object> values = new LinkedHashMap<>();
        values.put("springApplicationName", environment.getProperty("spring.application.name", "application"));
        String[] activeProfiles = environment.getActiveProfiles();
        if (activeProfiles.length > 0) {
            values.put("springActiveProfiles", String.join(",", activeProfiles));
        }
        return values;
    }

    private static ch.qos.logback.classic.Logger logbackLogger(String name) {
        LoggerContext context = (LoggerContext) LoggerFactory.getILoggerFactory();
        return context.getLogger(name);
    }

    private static void require(boolean condition, String label) {
        if (!condition) {
            throw new AssertionError(label);
        }
    }

    private static int occurrences(String value, String needle) {
        int count = 0;
        int cursor = 0;
        while (true) {
            int index = value.indexOf(needle, cursor);
            if (index < 0) {
                return count;
            }
            count++;
            cursor = index + needle.length();
        }
    }

    @RestController
    static final class CheckoutController {
        private final DataSource dataSource;
        private final CacheManager cacheManager;

        CheckoutController(DataSource dataSource, CacheManager cacheManager) {
            this.dataSource = dataSource;
            this.cacheManager = cacheManager;
        }

        @PostMapping("/checkout/{cartId}")
        ResponseEntity<String> checkout(@PathVariable("cartId") String cartId) throws Exception {
            require(!cartId.isEmpty(), "Spring path variable is available to app code");
            require(
                dataSource.toString().contains("LogBrewJdbcTracing"),
                "Spring controller receives wrapped DataSource"
            );
            require(
                cacheManager.toString().contains("LogBrewSpringCacheTracing"),
                "Spring controller receives wrapped CacheManager"
            );
            Connection connection = dataSource.getConnection("jdbc_user_fixture", "jdbc_pass_fixture");
            connection
                .createStatement()
                .executeQuery("SELECT synthetic_column FROM orders WHERE lookup_key = 'synthetic_value'");
            connection.commit();
            require(CLIENT.previewJson().contains("jdbc:SELECT"), "Spring controller queues JDBC spans");
            Cache cache = cacheManager.getCache("checkout-cache");
            cache.put("cart:private-cache-key", "cache-fixture-value");
            require(
                "cache-fixture-value".equals(cache.get("cart:private-cache-key").get()),
                "Spring cache returns app value"
            );
            require(cache.evictIfPresent("cart:private-cache-key"), "Spring cache evicts app value");
            require(CLIENT.previewJson().contains("cache:get"), "Spring controller queues cache spans");
            logbackLogger("app.checkout")
                .atInfo()
                .addKeyValue("routeVerified", Boolean.TRUE)
                .log("spring boot checkout request");
            return ResponseEntity.accepted().body("accepted");
        }

        @PostMapping("/checkout/{cartId}/fail")
        ResponseEntity<String> failCheckout(@PathVariable("cartId") String cartId) {
            require(!cartId.isEmpty(), "Spring failure path variable is available to app code");
            throw new CheckoutFailure("user-entered checkout value checkout/42");
        }
    }

    @ResponseStatus(HttpStatus.INTERNAL_SERVER_ERROR)
    static final class CheckoutFailure extends RuntimeException {
        private static final long serialVersionUID = 1L;

        CheckoutFailure(String message) {
            super(message);
        }
    }

    private static DataSource fakeDataSource() {
        return proxy(DataSource.class, (proxy, method, args) -> {
            if ("getConnection".equals(method.getName())) {
                return fakeConnection();
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection fakeConnection() {
        return proxy(Connection.class, (proxy, method, args) -> {
            if ("createStatement".equals(method.getName())) {
                return fakeStatement();
            }
            if ("commit".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Statement fakeStatement() {
        return proxy(Statement.class, (proxy, method, args) -> {
            if (method.getName().startsWith("execute")) {
                return fakeResultSet();
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet fakeResultSet() {
        return proxy(ResultSet.class, (proxy, method, args) -> defaultValue(method.getReturnType()));
    }

    private static <T> T proxy(Class<T> interfaceType, InvocationHandler handler) {
        return interfaceType.cast(Proxy.newProxyInstance(
            interfaceType.getClassLoader(),
            new Class<?>[] {interfaceType},
            (proxy, method, args) -> {
                if ("toString".equals(method.getName()) && method.getParameterCount() == 0) {
                    return interfaceType.getSimpleName() + "Proxy";
                }
                if ("hashCode".equals(method.getName()) && method.getParameterCount() == 0) {
                    return Integer.valueOf(System.identityHashCode(proxy));
                }
                if ("equals".equals(method.getName()) && method.getParameterCount() == 1) {
                    return Boolean.valueOf(proxy == args[0]);
                }
                return handler.invoke(proxy, method, args == null ? new Object[0] : args);
            }
        ));
    }

    private static Object defaultValue(Class<?> type) {
        if (type == void.class) {
            return null;
        }
        if (type == boolean.class) {
            return Boolean.FALSE;
        }
        if (type == int.class) {
            return Integer.valueOf(0);
        }
        if (type == long.class) {
            return Long.valueOf(0L);
        }
        if (type == double.class) {
            return Double.valueOf(0.0);
        }
        if (type == float.class) {
            return Float.valueOf(0.0f);
        }
        if (type == short.class) {
            return Short.valueOf((short) 0);
        }
        if (type == byte.class) {
            return Byte.valueOf((byte) 0);
        }
        if (type == char.class) {
            return Character.valueOf('\0');
        }
        return null;
    }
}
JAVA

run_gradle() {
  (cd "$gradle_app" && GRADLE_USER_HOME="$gradle_home" gradle --no-daemon -q "$@")
}

run_gradle dependencies --configuration runtimeClasspath > "$tmp_dir/gradle-deps.txt"
run_gradle compileJava
grep -q "co.logbrew:logbrew-sdk:$java_version" "$tmp_dir/gradle-deps.txt"
grep -q "org.springframework.boot:spring-boot-starter:$spring_boot_version" "$tmp_dir/gradle-deps.txt"
grep -q "org.springframework.boot:spring-boot-starter-web:$spring_boot_version" "$tmp_dir/gradle-deps.txt"
grep -q "org.springframework.kafka:spring-kafka:$spring_kafka_version" "$tmp_dir/gradle-deps.txt"
grep -q 'ch.qos.logback:logback-classic' "$tmp_dir/gradle-deps.txt"

if run_gradle run > "$tmp_dir/spring-boot.stdout.json" 2> "$tmp_dir/spring-boot.stderr.json"; then
  :
else
  status=$?
  print_failure_diagnostics "$status"
  exit "$status"
fi
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/spring-boot.stdout.json" >/dev/null
grep -q '"source": "logback"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"source": "jakarta-servlet"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"springApplicationName": "checkout-service"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"mdc.traceId": "trace_123"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"kv.cartId": 42' "$tmp_dir/spring-boot.stdout.json"
grep -q '"name": "POST /checkout/{cartId}"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"routeSource": "spring_best_matching_pattern"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"parentSpanId": "00f067aa0ba902b7"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"source": "jdbc.statement"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"name": "jdbc:SELECT"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"source": "cache.operation"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"name": "cache:get"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"type": "spring.mvc.exception_resolver"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"function": "failCheckout"' "$tmp_dir/spring-boot.stdout.json"
grep -q '"ok":true' "$tmp_dir/spring-boot.stderr.json"
grep -q '"events":14' "$tmp_dir/spring-boot.stderr.json"

echo "spring boot real-user smoke passed with spring-boot@$spring_boot_version"
