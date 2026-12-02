#!/usr/bin/env bash

fetch_java_logback_deps() {
  local deps_dir="$1"
  local slf4j_version="${LOGBREW_SLF4J_VERSION:-2.0.20}"
  local logback_version="${LOGBREW_LOGBACK_VERSION:-1.6.6}"

  fetch_maven_jars "$deps_dir" \
    "org/slf4j/slf4j-api/$slf4j_version/slf4j-api-$slf4j_version" \
    "ch/qos/logback/logback-core/$logback_version/logback-core-$logback_version" \
    "ch/qos/logback/logback-classic/$logback_version/logback-classic-$logback_version"
}

fetch_java_opentelemetry_deps() {
  local deps_dir="$1"
  local opentelemetry_version="${LOGBREW_OPENTELEMETRY_VERSION:-1.67.0}"

  fetch_maven_jars "$deps_dir" \
    "io/opentelemetry/opentelemetry-api/$opentelemetry_version/opentelemetry-api-$opentelemetry_version" \
    "io/opentelemetry/opentelemetry-context/$opentelemetry_version/opentelemetry-context-$opentelemetry_version" \
    "io/opentelemetry/opentelemetry-common/$opentelemetry_version/opentelemetry-common-$opentelemetry_version" \
    "io/opentelemetry/opentelemetry-sdk-common/$opentelemetry_version/opentelemetry-sdk-common-$opentelemetry_version" \
    "io/opentelemetry/opentelemetry-sdk-trace/$opentelemetry_version/opentelemetry-sdk-trace-$opentelemetry_version"
}

fetch_java_servlet_deps() {
  local deps_dir="$1"
  local servlet_version="${LOGBREW_SERVLET_VERSION:-6.1.0}"

  fetch_maven_jars "$deps_dir" \
    "jakarta/servlet/jakarta.servlet-api/$servlet_version/jakarta.servlet-api-$servlet_version"
}

fetch_java_spring_boot_deps() {
  local deps_dir="$1"
  local spring_boot_version="${LOGBREW_SPRING_BOOT_VERSION:-4.1.2}"
  local spring_framework_version="${LOGBREW_SPRING_FRAMEWORK_VERSION:-7.0.10}"

  fetch_maven_jars "$deps_dir" \
    "org/springframework/boot/spring-boot/$spring_boot_version/spring-boot-$spring_boot_version" \
    "org/springframework/boot/spring-boot-autoconfigure/$spring_boot_version/spring-boot-autoconfigure-$spring_boot_version" \
    "org/springframework/spring-core/$spring_framework_version/spring-core-$spring_framework_version" \
    "org/springframework/spring-context/$spring_framework_version/spring-context-$spring_framework_version" \
    "org/springframework/spring-beans/$spring_framework_version/spring-beans-$spring_framework_version" \
    "org/springframework/spring-aop/$spring_framework_version/spring-aop-$spring_framework_version" \
    "org/springframework/spring-expression/$spring_framework_version/spring-expression-$spring_framework_version" \
    "commons-logging/commons-logging/1.3.5/commons-logging-1.3.5" \
    "org/jspecify/jspecify/1.0.0/jspecify-1.0.0"
}

fetch_java_spring_kafka_deps() {
  local deps_dir="$1"
  local spring_kafka_version="${LOGBREW_SPRING_KAFKA_VERSION:-4.1.2}"
  local spring_framework_version="${LOGBREW_SPRING_FRAMEWORK_VERSION:-7.0.10}"
  local kafka_clients_version="${LOGBREW_KAFKA_CLIENTS_VERSION:-4.2.2}"
  local micrometer_observation_version="${LOGBREW_MICROMETER_OBSERVATION_VERSION:-1.17.0}"

  fetch_maven_jars "$deps_dir" \
    "org/springframework/kafka/spring-kafka/$spring_kafka_version/spring-kafka-$spring_kafka_version" \
    "org/apache/kafka/kafka-clients/$kafka_clients_version/kafka-clients-$kafka_clients_version" \
    "org/springframework/spring-messaging/$spring_framework_version/spring-messaging-$spring_framework_version" \
    "org/springframework/spring-tx/$spring_framework_version/spring-tx-$spring_framework_version" \
    "io/micrometer/micrometer-observation/$micrometer_observation_version/micrometer-observation-$micrometer_observation_version"
}

fetch_java_spring_web_deps() {
  local deps_dir="$1"
  local spring_framework_version="${LOGBREW_SPRING_FRAMEWORK_VERSION:-7.0.10}"
  local reactor_version="${LOGBREW_REACTOR_VERSION:-3.8.8}"
  local reactive_streams_version="${LOGBREW_REACTIVE_STREAMS_VERSION:-1.0.4}"
  local micrometer_version="${LOGBREW_MICROMETER_OBSERVATION_VERSION:-1.17.0}"

  fetch_maven_jars "$deps_dir" \
    "org/springframework/spring-web/$spring_framework_version/spring-web-$spring_framework_version" \
    "org/springframework/spring-webmvc/$spring_framework_version/spring-webmvc-$spring_framework_version" \
    "org/springframework/spring-webflux/$spring_framework_version/spring-webflux-$spring_framework_version" \
    "org/springframework/spring-test/$spring_framework_version/spring-test-$spring_framework_version" \
    "io/projectreactor/reactor-core/$reactor_version/reactor-core-$reactor_version" \
    "org/reactivestreams/reactive-streams/$reactive_streams_version/reactive-streams-$reactive_streams_version" \
    "io/micrometer/micrometer-commons/$micrometer_version/micrometer-commons-$micrometer_version"
}

fetch_maven_jars() {
  local deps_dir="$1"
  shift
  local artifact_path classpath="" result=0 pid
  local -a artifacts=("$@") pids=()

  mkdir -p "$deps_dir"
  for artifact_path in "${artifacts[@]}"; do
    fetch_maven_jar "$artifact_path" "$deps_dir" &
    pids+=("$!")
  done
  for pid in "${pids[@]}"; do
    wait "$pid" || result=1
  done
  (( result == 0 )) || return 1
  for artifact_path in "${artifacts[@]}"; do
    classpath="${classpath:+$classpath:}$deps_dir/$(basename "$artifact_path").jar"
  done
  printf '%s\n' "$classpath"
}

fetch_maven_jar() {
  local artifact_path="$1"
  local deps_dir="$2"
  local url="${LOGBREW_MAVEN_REMOTE_URL:-https://repo.maven.apache.org/maven2}/$artifact_path.jar"
  # Maven Central answers 429 while the traffic from an address is over its
  # limit, and asks clients to cache jars instead of retrying
  # (https://central.sonatype.org/faq/429-error/). CI keeps this folder between
  # runs (.github/workflows/ci.yml), so it downloads each jar once per version.
  local cached_jar="${LOGBREW_MAVEN_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/logbrew-maven}/$artifact_path.jar"
  local jar_name staging algorithm
  jar_name="$(basename "$cached_jar")"
  # On a cache miss, curl retries a timeout or an HTTP 408, 429, 500, 502, 503,
  # or 504 after the Retry-After time or a doubling delay (1 s, 2 s, 4 s ...
  # 128 s), for up to 5 minutes. It does not retry a 404, so a missing jar fails
  # at once and a missing .sha256 file falls back to .sha1 at once.
  local -a retry_args=(--retry 8 --retry-max-time 300 --retry-connrefused)
  local -a curl_args=(
    --fail --silent --show-error --location "${retry_args[@]}" --connect-timeout 2 --max-time 120
  )
  local -a checksum_args=(--fail --silent --location "${retry_args[@]}" --connect-timeout 2 --max-time 30)

  if [[ ! -f "$cached_jar" ]]; then
    mkdir -p "$(dirname "$cached_jar")"
    staging="$(mktemp -d "$cached_jar.XXXXXX")"
    if curl "${curl_args[@]}" --output "$staging/$jar_name" "$url"; then
      for algorithm in 256 1; do
        if curl "${checksum_args[@]}" --output "$staging/$jar_name.sha$algorithm" "$url.sha$algorithm"; then
          # The checksum moves first, so a jar in the cache always has one.
          verify_java_checksum "$algorithm" "$staging/$jar_name" "$staging/$jar_name.sha$algorithm" &&
            mv "$staging/$jar_name.sha$algorithm" "$staging/$jar_name" "$(dirname "$cached_jar")/"
          break
        fi
      done
    fi
    rm -rf "$staging"
  fi
  for algorithm in 256 1; do
    if [[ -f "$cached_jar" && -f "$cached_jar.sha$algorithm" ]]; then
      verify_java_checksum "$algorithm" "$cached_jar" "$cached_jar.sha$algorithm" &&
        cp "$cached_jar" "$deps_dir/$jar_name"
      return
    fi
  done
  return 1
}

verify_java_checksum() {
  local algorithm="$1" artifact="$2" checksum_file="$3" expected actual
  expected="$(awk 'NR == 1 { print $1 }' "$checksum_file")"
  actual="$(shasum -a "$algorithm" "$artifact" | awk '{ print $1 }')"
  if [[ "$actual" != "$expected" ]]; then
    printf 'checksum mismatch for %s: expected %s, got %s\n' \
      "$(basename "$artifact")" "$expected" "$actual" >&2
    return 1
  fi
}
