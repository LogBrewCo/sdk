#!/usr/bin/env bash

# Compiles the sources of a published jar. Language and API version 2.3 keep the jar readable by
# the Kotlin 2.2 compiler and later, and kotlin/logbrew-kotlin/pom.xml declares the kotlin-stdlib
# of that version.
kotlinc_library() {
  kotlinc "$@" -jvm-target 11 -Xjdk-release=11 -language-version 2.3 -api-version 2.3 -Werror
}

# Prints the runtime classpath that Maven resolves for the third-party dependencies of the
# package pom in $1, the way it does for a Maven app that adds the package. The co.logbrew
# dependencies stay out because the checks compile them from source.
fetch_kotlin_okhttp_deps() {
  local package_pom="$1"
  local deps_dir="$2"
  local consumer_pom="$deps_dir/okhttp-consumer.pom"
  local classpath_file="$deps_dir/okhttp-classpath.txt"

  mkdir -p "$deps_dir"
  python3 - "$package_pom" "$consumer_pom" <<'PY'
import sys
import xml.etree.ElementTree as ET

namespace = "http://maven.apache.org/POM/4.0.0"
ET.register_namespace("", namespace)
tree = ET.parse(sys.argv[1])
dependencies = tree.getroot().find(f"{{{namespace}}}dependencies")
for dependency in list(dependencies):
    if dependency.findtext(f"{{{namespace}}}groupId") == "co.logbrew":
        dependencies.remove(dependency)
tree.write(sys.argv[2], encoding="utf-8", xml_declaration=True)
PY
  mvn -q -B --strict-checksums -f "$consumer_pom" \
    org.apache.maven.plugins:maven-dependency-plugin:3.11.0:build-classpath \
    -DincludeScope=runtime \
    -Dmdep.outputFile="$classpath_file" >&2
  cat "$classpath_file"
}

# Writes the Gradle module metadata for the package jar in $2, built from the package pom in $1.
# Gradle reads it in place of the pom and depends on com.squareup.okhttp3:okhttp, so it picks
# the OkHttp variant for the app (okhttp-jvm on the JVM, okhttp-android on Android). Maven reads
# the pom, which depends on okhttp-jvm because the okhttp artifact holds no classes for Maven.
write_kotlin_okhttp_gradle_module() {
  python3 - "$1" "$2" "$3" <<'PY'
import hashlib
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

pom_path, jar_path, output = (Path(argument) for argument in sys.argv[1:4])
namespace = {"m": "http://maven.apache.org/POM/4.0.0"}
project = ET.parse(pom_path).getroot()
gradle_modules = {"okhttp-jvm": "okhttp"}


def text(element, name):
    value = element.findtext(f"m:{name}", namespaces=namespace)
    if not value:
        raise SystemExit(f"missing {name} in {pom_path}")
    return value


dependencies = []
for dependency in project.findall("m:dependencies/m:dependency", namespace):
    artifact = text(dependency, "artifactId")
    dependencies.append({
        "group": text(dependency, "groupId"),
        "module": gradle_modules.get(artifact, artifact),
        "version": {"requires": text(dependency, "version")},
    })
data = jar_path.read_bytes()
jar = {"name": jar_path.name, "url": jar_path.name, "size": len(data)}
jar.update((algorithm, hashlib.new(algorithm, data).hexdigest()) for algorithm in ("sha512", "sha256", "sha1", "md5"))


def variant(name, usage):
    attributes = {
        "org.gradle.category": "library",
        "org.gradle.dependency.bundling": "external",
        "org.gradle.jvm.environment": "standard-jvm",
        "org.gradle.jvm.version": 11,
        "org.gradle.libraryelements": "jar",
        "org.gradle.usage": usage,
        "org.jetbrains.kotlin.platform.type": "jvm",
    }
    return {"name": name, "attributes": attributes, "dependencies": dependencies, "files": [jar]}


component = {
    "group": text(project, "groupId"),
    "module": text(project, "artifactId"),
    "version": text(project, "version"),
    "attributes": {"org.gradle.status": "release"},
}
metadata = {
    "formatVersion": "1.1",
    "component": component,
    "variants": [variant("apiElements", "java-api"), variant("runtimeElements", "java-runtime")],
}
output.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
PY
}
