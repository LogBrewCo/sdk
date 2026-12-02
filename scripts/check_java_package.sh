#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/native_verifier.sh"
package_dir="$repo_root/java/logbrew-java"
tmp_dir="$(mktemp -d)"

# shellcheck source=scripts/java_logback_deps.sh
source "$repo_root/scripts/java_logback_deps.sh"

pom_value() {
  python3 - "$package_dir/pom.xml" "$1" <<'PY'
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

pom = Path(sys.argv[1])
tag = sys.argv[2]
root = ET.fromstring(pom.read_text(encoding="utf-8"))
namespace = {"m": "http://maven.apache.org/POM/4.0.0"}
value = root.findtext(f"m:{tag}", namespaces=namespace) or root.findtext(tag)
if not value:
    raise SystemExit(f"missing {tag} in {pom}")
print(value)
PY
}

package_version="$(pom_value version)"

remove_tmp_dir() {
  rm -rf "$tmp_dir"
}

trap remove_tmp_dir EXIT

main_sources="$tmp_dir/main-sources.txt"
test_sources="$tmp_dir/test-sources.txt"
example_sources="$tmp_dir/example-sources.txt"

find "$package_dir/src/main/java" -name '*.java' | sort > "$main_sources"
find "$package_dir/src/test/java" -name '*.java' | sort > "$test_sources"
find "$package_dir/examples" -name '*.java' | sort > "$example_sources"

mkdir -p "$tmp_dir/classes" "$tmp_dir/test-classes" "$tmp_dir/example-classes" "$tmp_dir/javadoc" "$tmp_dir/jar-stage"
dependency_jobs=()
fetch_java_logback_deps "$tmp_dir/java-logback-deps" > "$tmp_dir/logback.classpath" &
dependency_jobs+=("$!")
fetch_java_opentelemetry_deps "$tmp_dir/java-opentelemetry-deps" > "$tmp_dir/opentelemetry.classpath" &
dependency_jobs+=("$!")
fetch_java_servlet_deps "$tmp_dir/java-servlet-deps" > "$tmp_dir/servlet.classpath" &
dependency_jobs+=("$!")
fetch_java_spring_boot_deps "$tmp_dir/java-spring-boot-deps" > "$tmp_dir/spring-boot.classpath" &
dependency_jobs+=("$!")
fetch_java_spring_kafka_deps "$tmp_dir/java-spring-kafka-deps" > "$tmp_dir/spring-kafka.classpath" &
dependency_jobs+=("$!")
fetch_java_spring_web_deps "$tmp_dir/java-spring-web-deps" > "$tmp_dir/spring-web.classpath" &
dependency_jobs+=("$!")
for dependency_job in "${dependency_jobs[@]}"; do
  wait "$dependency_job"
done
java_logback_classpath="$(< "$tmp_dir/logback.classpath")"
java_opentelemetry_classpath="$(< "$tmp_dir/opentelemetry.classpath")"
java_servlet_classpath="$(< "$tmp_dir/servlet.classpath")"
java_spring_boot_classpath="$(< "$tmp_dir/spring-boot.classpath")"
java_spring_kafka_classpath="$(< "$tmp_dir/spring-kafka.classpath")"
java_spring_web_classpath="$(< "$tmp_dir/spring-web.classpath")"
java_optional_classpath="$java_logback_classpath:$java_opentelemetry_classpath:$java_servlet_classpath:$java_spring_boot_classpath:$java_spring_kafka_classpath:$java_spring_web_classpath"

javac -Xlint:all -Werror --release 11 -cp "$java_optional_classpath" -d "$tmp_dir/classes" @"$main_sources"
if [ -d "$package_dir/src/main/resources" ]; then
  cp -R "$package_dir/src/main/resources/." "$tmp_dir/classes/"
fi
javadoc -quiet -Xdoclint:all,-missing -Werror --release 11 -classpath "$java_optional_classpath" -d "$tmp_dir/javadoc" @"$main_sources" &
javadoc_job="$!"
javac -Xlint:all -Werror --release 11 -cp "$tmp_dir/classes:$java_optional_classpath" -d "$tmp_dir/test-classes" @"$test_sources"
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewClientTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.ServerApiKeyTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewDeliveryTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewAutomaticDeliveryTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.RetryAfterParserTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.EncryptedEventStoreTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewPersistenceTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewTraceTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.TelemetryContextTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.IssueDiagnosticsTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewServletFilterTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringExceptionResolverTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.SpanEventSummaryTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewOpenTelemetryTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewHttpClientTracingTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewOperationTracingTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewJmsTracingTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewJdbcTracingTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringCacheTracingTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringBootJdbcAutoConfigurationTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringKafkaTracingTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringBootKafkaAutoConfigurationTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringHttpTracingTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringWebClientTracingTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringBootHttpClientAutoConfigurationTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.LogBrewSpringBootLogbackTest
java -cp "$tmp_dir/classes:$tmp_dir/test-classes:$java_optional_classpath" co.logbrew.sdk.SupportTicketDraftTest

run_native_verifier release-checks maven-pom \
  "$package_dir/pom.xml" \
  --group-id co.logbrew \
  --artifact-id logbrew-sdk \
  --version "$package_version"

wait "$javadoc_job"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewClient.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewClientOptions.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/TelemetryContext.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/TelemetryResource.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/AutomaticDeliveryOptions.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/DeliveryHealth.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/DeliveryOptions.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/EncryptedEventStore.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/PersistenceStatus.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/HttpTransport.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/IssueAttributes.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/IssueBreadcrumb.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/IssueException.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/IssueExceptionMechanism.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/IssueStackFrame.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/MetricAttributes.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/ProductTimeline.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/Traceparent.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewTraceContext.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewTrace.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewOpenTelemetry.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewOpenTelemetrySdk.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewOpenTelemetrySpanExporter.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/SpanEventSummary.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/SpanLinkSummary.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewHttpClientTracing.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewHttpRequestTelemetry.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewServletFilter.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringBootAutoConfiguration.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringBootExceptionAutoConfiguration.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringExceptionResolver.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringBootCacheAutoConfiguration.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringBootJdbcAutoConfiguration.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringBootKafkaAutoConfiguration.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringHttpTracing.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringWebClientTracing.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringBootHttpClientAutoConfiguration.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringBootWebClientAutoConfiguration.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringCacheTracing.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewSpringKafkaTracing.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewJmsTracing.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewOperationTracing.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewJdbcTracing.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/SupportTicketDraft.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewJulHandler.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/LogBrewLogbackAppender.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/RecordingTransport.html"
test -f "$tmp_dir/javadoc/co/logbrew/sdk/SdkException.html"

jar --create --file "$tmp_dir/logbrew-sdk-$package_version-sources.jar" -C "$package_dir/src/main/java" .
if [ -d "$package_dir/src/main/resources" ]; then
  jar --update --file "$tmp_dir/logbrew-sdk-$package_version-sources.jar" -C "$package_dir/src/main/resources" .
fi
jar --list --file "$tmp_dir/logbrew-sdk-$package_version-sources.jar" > "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewClient.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewClientOptions.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/TelemetryContext.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/TelemetryResource.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryController.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryOptions.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryScheduler.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryTransport.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryOptions.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/EncryptedEventStore.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceStatus.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceCrypto.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceFiles.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceKeyCheck.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceRecordCodec.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceTransaction.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/HttpTransport.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueAttributes.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueBreadcrumb.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueDiagnostics.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueException.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueExceptionMechanism.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueStackFrame.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/RetryAfterDirective.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/RetryAfterParser.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/MetricAttributes.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/ProductTimeline.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/Traceparent.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewTraceContext.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewTrace.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetry.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetrySdk.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetrySpanExporter.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/SpanEventSummary.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/SpanLinkSummary.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewHttpClientTracing.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewHttpRequestTelemetry.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewServletFilter.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootAutoConfiguration.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootExceptionAutoConfiguration.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringExceptionResolver.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootCacheAutoConfiguration.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootCacheManagerPostProcessor.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootJdbcAutoConfiguration.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootJdbcDataSourcePostProcessor.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootKafkaAutoConfiguration.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootKafkaBeanPostProcessor.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringCacheTracing.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringKafkaTracing.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJmsTracing.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOperationTracing.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJdbcTracing.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/SupportTicketDraft.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^co/logbrew/sdk/package-info.java$' "$tmp_dir/sources-jar-contents.txt"
grep -q '^META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports$' "$tmp_dir/sources-jar-contents.txt"

jar --create --file "$tmp_dir/logbrew-sdk-$package_version-javadoc.jar" -C "$tmp_dir/javadoc" .
jar --list --file "$tmp_dir/logbrew-sdk-$package_version-javadoc.jar" > "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^index.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewClient.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryOptions.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryOptions.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/EncryptedEventStore.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceStatus.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/HttpTransport.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueAttributes.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueBreadcrumb.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueException.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueExceptionMechanism.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueStackFrame.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/MetricAttributes.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/ProductTimeline.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/Traceparent.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewTraceContext.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewTrace.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetry.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetrySdk.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetrySpanExporter.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/SpanEventSummary.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/SpanLinkSummary.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewHttpClientTracing.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewHttpRequestTelemetry.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewServletFilter.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootAutoConfiguration.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootExceptionAutoConfiguration.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringExceptionResolver.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootCacheAutoConfiguration.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootJdbcAutoConfiguration.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootKafkaAutoConfiguration.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringCacheTracing.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringKafkaTracing.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJmsTracing.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOperationTracing.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJdbcTracing.html$' "$tmp_dir/javadoc-jar-contents.txt"
grep -q '^co/logbrew/sdk/SupportTicketDraft.html$' "$tmp_dir/javadoc-jar-contents.txt"

mkdir -p "$tmp_dir/jar-stage/META-INF/maven/co.logbrew/logbrew-sdk"
cp "$package_dir/pom.xml" "$tmp_dir/jar-stage/META-INF/maven/co.logbrew/logbrew-sdk/pom.xml"
cp "$package_dir/README.md" "$tmp_dir/jar-stage/README.md"
cp -R "$tmp_dir/classes/co" "$tmp_dir/jar-stage/co"
if [ -d "$package_dir/src/main/resources" ]; then
  cp -R "$package_dir/src/main/resources/." "$tmp_dir/jar-stage/"
fi
jar --create --file "$tmp_dir/logbrew-sdk-$package_version.jar" -C "$tmp_dir/jar-stage" .
jar --list --file "$tmp_dir/logbrew-sdk-$package_version.jar" > "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewClient.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewClientOptions.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewClientOptions\$Builder.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/TelemetryContext.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/TelemetryContext\$Builder.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/TelemetryResource.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/TelemetryResource\$Builder.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryController.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryOptions.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryOptions\$Builder.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryScheduler.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/AutomaticDeliveryTransport.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth\$Lifecycle.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth\$Activity.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth\$Outcome.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth\$PauseReason.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth\$DropReason.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryHealth\$RetryDelaySource.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryOptions.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/DeliveryOptions\$Builder.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/EncryptedEventStore.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceStatus.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceCrypto.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceFiles.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceKeyCheck.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceRecordCodec.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/PersistenceTransaction.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewClient\$EventDrop.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewClient\$EventDroppedHandler.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/HttpTransport.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueAttributes.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueBreadcrumb.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueDiagnostics.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueException.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueExceptionMechanism.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/IssueStackFrame.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/HttpTransport\$Builder.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/RetryAfterDirective.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/RetryAfterDirective\$Outcome.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/RetryAfterParser.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/MetricAttributes.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/ProductTimeline.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/ProductTimeline\$ProductAction.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/ProductTimeline\$NetworkMilestone.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/Traceparent.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/Traceparent\$Context.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/Traceparent\$SpanInput.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewTraceContext.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewTrace.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewTrace\$Scope.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetry.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetrySdk.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOpenTelemetrySpanExporter.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/SpanEventSummary.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/SpanLinkSummary.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewHttpClientTracing.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewHttpClientTracing\$ClientRequest.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewHttpRequestTelemetry.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewServletFilter.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootAutoConfiguration.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootExceptionAutoConfiguration.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringExceptionResolver.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootCacheAutoConfiguration.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootCacheManagerPostProcessor.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringCacheTracing.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringCacheTracing\$CacheConfig.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootJdbcAutoConfiguration.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootJdbcDataSourcePostProcessor.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootJdbcDataSourcePostProcessor\$SingleLogBrewClientProvider.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootKafkaAutoConfiguration.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootKafkaBeanPostProcessor.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootKafkaBeanPostProcessor\$LogBrewKafkaProducerPostProcessor.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringHttpTracing.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringHttpTracing\$Options.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringWebClientTracing.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringWebClientTracing\$Options.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootHttpClientAutoConfiguration.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootHttpClientPostProcessor.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootWebClientAutoConfiguration.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringBootWebClientPostProcessor.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringKafkaTracing.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringKafkaTracing\$ConsumerConfig.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewSpringKafkaTracing\$ProducerConfig.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJmsTracing.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJmsTracing\$ProducerConfig.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJmsTracing\$ConsumerConfig.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOperationTracing.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOperationTracing\$DatabaseOperation.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOperationTracing\$CacheOperation.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewOperationTracing\$QueueOperation.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJdbcTracing.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJdbcTracing\$ConnectionConfig.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/SupportTicketDraft.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/SupportTicketDraft\$Input.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewJulHandler.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/LogBrewLogbackAppender.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/RecordingTransport.class$' "$tmp_dir/jar-contents.txt"
grep -q '^co/logbrew/sdk/SdkException.class$' "$tmp_dir/jar-contents.txt"
grep -q '^META-INF/maven/co.logbrew/logbrew-sdk/pom.xml$' "$tmp_dir/jar-contents.txt"
grep -q '^META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports$' "$tmp_dir/jar-contents.txt"
grep -q '^README.md$' "$tmp_dir/jar-contents.txt"
grep -q 'MetricAttributes' "$package_dir/README.md"
grep -q 'ProductTimeline' "$package_dir/README.md"
grep -q 'Traceparent' "$package_dir/README.md"
grep -q 'LogBrewTraceContext' "$package_dir/README.md"
grep -q 'LogBrewOpenTelemetry' "$package_dir/README.md"
grep -q 'LogBrewOpenTelemetrySdk' "$package_dir/README.md"
grep -q 'spanExporter' "$package_dir/README.md"
grep -q 'spanProcessor' "$package_dir/README.md"
grep -q 'opentelemetry-sdk-trace' "$package_dir/README.md"
grep -q 'LogBrewHttpClientTracing' "$package_dir/README.md"
grep -q 'LogBrewHttpRequestTelemetry' "$package_dir/README.md"
grep -q 'IssueAttributes.fromThrowable' "$package_dir/README.md"
grep -q 'IssueBreadcrumb' "$package_dir/README.md"
grep -q 'LogBrewServletFilter' "$package_dir/README.md"
grep -q 'LogBrewSpringBootAutoConfiguration' "$package_dir/README.md"
grep -q 'LogBrewSpringBootExceptionAutoConfiguration' "$package_dir/README.md"
grep -q 'LogBrewSpringExceptionResolver' "$package_dir/README.md"
grep -q 'logbrew.servlet.capture-exceptions=false' "$package_dir/README.md"
grep -q 'LogBrewSpringBootCacheAutoConfiguration' "$package_dir/README.md"
grep -q 'LogBrewSpringBootJdbcAutoConfiguration' "$package_dir/README.md"
grep -q 'LogBrewSpringBootKafkaAutoConfiguration' "$package_dir/README.md"
grep -q 'LogBrewSpringHttpTracing' "$package_dir/README.md"
grep -q 'LogBrewSpringWebClientTracing' "$package_dir/README.md"
grep -q 'LogBrewSpringBootHttpClientAutoConfiguration' "$package_dir/README.md"
grep -q 'LogBrewSpringBootWebClientAutoConfiguration' "$package_dir/README.md"
grep -q 'LogBrewSpringCacheTracing' "$package_dir/README.md"
grep -q 'LogBrewSpringKafkaTracing' "$package_dir/README.md"
grep -q 'LogBrewJmsTracing' "$package_dir/README.md"
grep -q 'receive' "$package_dir/README.md"
grep -q 'processBatch' "$package_dir/README.md"
grep -q 'setStringProperty' "$package_dir/README.md"
grep -q 'getStringProperty' "$package_dir/README.md"
grep -q 'producerPostProcessor' "$package_dir/README.md"
grep -q 'producerSend' "$package_dir/README.md"
grep -q 'ProducerConfig' "$package_dir/README.md"
grep -q 'LogBrewOperationTracing' "$package_dir/README.md"
grep -q 'SpanLinkSummary' "$package_dir/README.md"
grep -q 'traceparentHeaderSetter' "$package_dir/README.md"
grep -q 'incomingTraceparent' "$package_dir/README.md"
grep -q 'linkedMessageTraceparent' "$package_dir/README.md"
grep -q 'enqueuedAt' "$package_dir/README.md"
grep -q 'timeInQueueMs' "$package_dir/README.md"
grep -q 'LogBrewJdbcTracing' "$package_dir/README.md"
grep -q 'SupportTicketDraft' "$package_dir/README.md"
grep -q 'droppedEvents()' "$package_dir/README.md"
grep -q 'maxQueueSize' "$package_dir/README.md"
grep -q 'DeliveryOptions' "$package_dir/README.md"
grep -q 'EncryptedEventStore' "$package_dir/README.md"
grep -q 'AutomaticDeliveryOptions' "$package_dir/README.md"
grep -q 'deliveryHealth()' "$package_dir/README.md"
grep -q 'finalizePersistedTransactionAndRecover' "$package_dir/README.md"
grep -q 'persistence_unsupported' "$package_dir/README.md"
grep -q 'pendingEventBytes()' "$package_dir/README.md"
grep -q 'first useful LogBrew payload' "$package_dir/README.md"
grep -q 'Shared Telemetry Context' "$package_dir/README.md"
grep -q 'LogBrewClientOptions' "$package_dir/README.md"
grep -q 'TelemetryResource' "$package_dir/README.md"
grep -q 'without visual replay, HTTP client patching, request/response payload capture, or header capture' "$package_dir/README.md"
grep -q 'This SDK does not automatically collect JVM, runtime, or framework metrics yet.' "$package_dir/README.md"

javac -Xlint:all -Werror --release 11 -cp "$tmp_dir/logbrew-sdk-$package_version.jar:$java_optional_classpath" -d "$tmp_dir/example-classes" @"$example_sources"
java -cp "$tmp_dir/logbrew-sdk-$package_version.jar:$tmp_dir/example-classes:$java_logback_classpath" ReadmeExample > "$tmp_dir/readme-example.stdout.json" 2> "$tmp_dir/readme-example.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/readme-example.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$repo_root/fixtures/valid-batch.json" "$tmp_dir/readme-example.stdout.json" >/dev/null
grep -q '"ok":true' "$tmp_dir/readme-example.stderr.json"
grep -q '"status":202' "$tmp_dir/readme-example.stderr.json"

java -cp "$tmp_dir/logbrew-sdk-$package_version.jar:$tmp_dir/example-classes:$java_logback_classpath" RealUserSmoke > "$tmp_dir/real-user-smoke.stdout.json" 2> "$tmp_dir/real-user-smoke.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/real-user-smoke.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$repo_root/fixtures/valid-batch.json" "$tmp_dir/real-user-smoke.stdout.json" >/dev/null
grep -q '"ok":true' "$tmp_dir/real-user-smoke.stderr.json"
grep -q '"retryAttempts":2' "$tmp_dir/real-user-smoke.stderr.json"

java -cp "$tmp_dir/logbrew-sdk-$package_version.jar:$tmp_dir/example-classes:$java_logback_classpath" FirstUsefulTelemetry > "$tmp_dir/first-useful.stdout.json" 2> "$tmp_dir/first-useful.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/first-useful.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_java_first_useful_payload.py" "$tmp_dir/first-useful.stdout.json" "$tmp_dir/first-useful.stderr.json" >/dev/null

java -cp "$tmp_dir/logbrew-sdk-$package_version.jar:$tmp_dir/example-classes:$java_logback_classpath" HttpTraceCorrelation > "$tmp_dir/http-trace.stdout.json" 2> "$tmp_dir/http-trace.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/http-trace.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_java_http_trace_payload.py" "$tmp_dir/http-trace.stdout.json" "$tmp_dir/http-trace.stderr.json" >/dev/null

make -C "$package_dir/examples" > "$tmp_dir/examples-help.txt"
grep -qx 'run-readme-example -> make run-readme-example' "$tmp_dir/examples-help.txt"
grep -qx 'run-first-useful-telemetry -> make run-first-useful-telemetry' "$tmp_dir/examples-help.txt"
grep -qx 'run-http-trace-correlation -> make run-http-trace-correlation' "$tmp_dir/examples-help.txt"
grep -qx 'run-delivery-reliability -> make run-delivery-reliability' "$tmp_dir/examples-help.txt"
grep -qx 'run-encrypted-restart-delivery -> make run-encrypted-restart-delivery' "$tmp_dir/examples-help.txt"
grep -qx 'run (real-user-smoke) -> make run' "$tmp_dir/examples-help.txt"
grep -qx 'run-real-user-smoke -> make run-real-user-smoke' "$tmp_dir/examples-help.txt"

echo "java package checks passed"
