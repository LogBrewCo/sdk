package main

import (
	"bytes"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	pypiSDK        = "https://pypi.org/pypi/logbrew-sdk/json"
	nugetHangfire  = "https://api.nuget.org/v3-flatcontainer/logbrew.hangfire/index.json"
	openVSXLogBrew = "https://open-vsx.org/api/logbrew/logbrew"
)

// publishedReply is a registry answer that lists version for the package.
func publishedReply(registry packageRegistry, version string) registryReply {
	body := map[string]string{
		"PyPI":          `{"info":{"version":"0.0.1"},"releases":{"0.0.1":[],"%s":[]}}`,
		"crates.io":     "{\"vers\":\"0.0.1\",\"yanked\":false}\n{\"vers\":\"%s\",\"yanked\":false}\n",
		"RubyGems":      `[{"number":"%s"},{"number":"0.0.1"}]`,
		"Maven Central": "<metadata><versioning><versions><version>%s</version></versions></versioning></metadata>",
		"NuGet":         `{"versions":["0.0.1","%s"]}`,
		"Open VSX":      `{"allVersions":{"latest":"https://open-vsx.org/latest","%s":"https://open-vsx.org/v"}}`,
	}[registry.label]
	return registryReply{http.StatusOK, fmt.Sprintf(body, version)}
}

// mergedRoot writes every package manifest with version 1.2.3 and returns
// the root and registry answers that list each of those versions.
func mergedRoot(t *testing.T) (string, map[string][]registryReply) {
	t.Helper()
	catalog, err := loadReleaseCatalog(releaseCatalogText)
	if err != nil {
		t.Fatal(err)
	}
	files, replies := map[string]string{}, map[string][]registryReply{}
	for _, merged := range mergedPackages(catalog) {
		files[merged.manifest] = map[string]string{
			".toml":    "[project]\nversion = \"1.2.3\"\n[package]\nversion = \"1.2.3\"\n",
			".gemspec": "Gem::Specification.new do |spec|\n  spec.version = \"1.2.3\"\nend\n",
			".xml":     `<project xmlns="http://maven.apache.org/POM/4.0.0"><version>1.2.3</version></project>`,
			".csproj":  "<Project><PropertyGroup><Version>1.2.3</Version></PropertyGroup></Project>",
			".json":    `{"version":"1.2.3"}`,
		}[filepath.Ext(merged.manifest)]
		replies[merged.registry.url(merged.name)] = []registryReply{publishedReply(merged.registry, "1.2.3")}
	}
	return writeTree(t, files), replies
}

func runUnpublishedVersions(replies map[string][]registryReply, arguments ...string) (int, string, string, float64) {
	slept := 0.0
	var output, diagnostic bytes.Buffer
	code := checkUnpublishedVersions(arguments, &fakeRegistry{replies, map[string]int{}},
		func(seconds float64) { slept += seconds }, &output, &diagnostic)
	return code, output.String(), diagnostic.String(), slept
}

func TestUnpublishedVersionsPassWhenEveryRegistryHasTheMergedVersion(t *testing.T) {
	root, replies := mergedRoot(t)
	if len(replies) != 18 {
		t.Fatalf("checked %d packages, want 5 PyPI, 1 crates.io, 1 RubyGems, 3 Maven, 7 NuGet, and 1 VS Code", len(replies))
	}
	code, output, diagnostic, _ := runUnpublishedVersions(replies, root)
	if code != exitOK || output != "registries have the merged versions of 18 packages\n" || diagnostic != "" {
		t.Fatalf("code %d, output %q, diagnostic %q", code, output, diagnostic)
	}
}

func TestUnpublishedVersionsListEachVersionARegistryLacks(t *testing.T) {
	root, replies := mergedRoot(t)
	replies[pypiSDK] = []registryReply{publishedReply(pypiIndex, "1.2.2")}
	replies[cratesLogBrew] = []registryReply{{http.StatusOK, "{\"vers\":\"1.2.3\",\"yanked\":true}\n"}}
	replies[mavenSDK] = []registryReply{publishedReply(mavenIndex, "1.2.30")}
	delete(replies, nugetHangfire)
	replies[openVSXLogBrew] = []registryReply{{http.StatusOK, `{"allVersions":{"latest":"1.2.3"}}`}}
	code, output, diagnostic, _ := runUnpublishedVersions(replies, root)
	wantOutput := "pypi logbrew-sdk 1.2.3\ncrates logbrew 1.2.3\nmaven logbrew-sdk 1.2.3\n" +
		"nuget LogBrew.Hangfire 1.2.3\nvscode logbrew.logbrew 1.2.3\n"
	wantDiagnostic := []string{
		"python/logbrew_py/pyproject.toml names logbrew-sdk 1.2.3, which PyPI does not have. " +
			"Publish it with Publish Packages target pypi.",
		"rust/logbrew/Cargo.toml names logbrew 1.2.3, which crates.io does not have. " +
			"Publish it with Publish Packages target crates.",
		"java/logbrew-java/pom.xml names logbrew-sdk 1.2.3, which Maven Central does not have. " +
			"Publish it with Publish Packages target maven.",
		"dotnet/logbrew-dotnet/src/LogBrew.Hangfire/LogBrew.Hangfire.csproj names LogBrew.Hangfire 1.2.3, " +
			"which NuGet does not have. Publish it with Publish Packages target nuget.",
		"apps/vscode/package.json names logbrew.logbrew 1.2.3, which Open VSX does not have. " +
			"Publish it with Publish Packages target vscode.",
	}
	if code != exitFailure || output != wantOutput || diagnostic != strings.Join(wantDiagnostic, "\n")+"\n" {
		t.Fatalf("code %d, output %q, diagnostic %q", code, output, diagnostic)
	}
}

func TestUnpublishedVersionsReadMavenCentralOnlyForAVersionItsMirrorLacks(t *testing.T) {
	root, replies := mergedRoot(t)
	replies[mavenSDK] = []registryReply{{http.StatusTooManyRequests, ""}}
	replies[mavenIndex.mirror("logbrew-sdk")] = []registryReply{publishedReply(mavenIndex, "1.2.3")}
	replies[mavenIndex.mirror("logbrew-kotlin")] = []registryReply{publishedReply(mavenIndex, "1.2.2")}
	registry := &fakeRegistry{replies, map[string]int{}}
	var output, diagnostic bytes.Buffer
	code := checkUnpublishedVersions([]string{root}, registry, func(float64) { t.Fatal("slept") }, &output,
		&diagnostic)
	if code != exitOK || diagnostic.String() != "" || registry.calls[mavenSDK] != 0 ||
		registry.calls[mavenKotlin] != 1 || registry.calls[mavenIndex.mirror("logbrew-kotlin-okhttp")] != 1 {
		t.Fatalf("code %d, diagnostic %q, calls %v", code, diagnostic.String(), registry.calls)
	}
}

func TestUnpublishedVersionsFailWhenAManifestOrRegistryIsUnreadable(t *testing.T) {
	root, replies := mergedRoot(t)
	if err := os.Remove(filepath.Join(root, "rust/logbrew/Cargo.toml")); err != nil {
		t.Fatal(err)
	}
	replies[nugetHangfire] = []registryReply{{0, ""}, {http.StatusServiceUnavailable, ""}}
	code, output, diagnostic, slept := runUnpublishedVersions(replies, root)
	if code != exitFailure || output != "" || slept != 5+10+20+40 ||
		!strings.HasPrefix(diagnostic, "rust/logbrew/Cargo.toml: ") ||
		!strings.HasSuffix(diagnostic, "\ncannot read NuGet LogBrew.Hangfire versions: HTTP 503 from "+nugetHangfire+"\n") {
		t.Fatalf("code %d, output %q, diagnostic %q, slept %v", code, output, diagnostic, slept)
	}
}

func TestUnpublishedVersionsUsage(t *testing.T) {
	code, _, diagnostic, _ := runUnpublishedVersions(nil, "one", "two")
	if code != exitUsage || diagnostic != unpublishedVersionsUsage {
		t.Fatalf("code %d, diagnostic %q", code, diagnostic)
	}
	root, replies := mergedRoot(t)
	t.Chdir(root)
	if code, _, diagnostic, _ = runUnpublishedVersions(replies); code != exitOK {
		t.Fatalf("code %d, diagnostic %q", code, diagnostic)
	}
}

func TestUnpublishedVersionsRejectAnInvalidCatalog(t *testing.T) {
	original := releaseCatalogText
	releaseCatalogText = "["
	defer func() { releaseCatalogText = original }()
	code, _, diagnostic, _ := runUnpublishedVersions(nil)
	if code != exitFailure || !strings.HasPrefix(diagnostic, "release catalog is invalid: ") {
		t.Fatalf("code %d, diagnostic %q", code, diagnostic)
	}
}
