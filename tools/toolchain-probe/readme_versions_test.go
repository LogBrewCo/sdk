package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const (
	rubyGemsVersions = "https://rubygems.org/api/v1/versions/logbrew-sdk.json"
	pypiFlask        = "https://pypi.org/pypi/logbrew-flask/json"
	mavenKotlin      = "https://repo1.maven.org/maven2/co/logbrew/logbrew-kotlin/maven-metadata.xml"
	mavenKotlinCopy  = "https://maven-central.storage-download.googleapis.com/maven2/co/logbrew/logbrew-kotlin/" +
		"maven-metadata.xml"
	sdkTags = "https://github.com/LogBrewCo/sdk.git/info/refs?service=git-upload-pack"
)

var readmeFiles = map[string]string{
	"ruby/README.md": "# Ruby\n\n```ruby\ngem \"logbrew-sdk\", \"~> 0.1.18\"\n```\n",
	"java/README.md": "```xml\n<dependency>\n  <groupId>co.logbrew</groupId>\n  <artifactId>logbrew-sdk</artifactId>\n" +
		"  <version>0.1.15</version>\n</dependency>\n<dependency>\n  <groupId>org.example</groupId>\n" +
		"  <artifactId>other</artifactId>\n  <version>9.9.9</version>\n</dependency>\n```\n",
	"kotlin/README.md":  "implementation(\"co.logbrew:logbrew-kotlin:0.2.3\")\nIt needs `co.logbrew:logbrew-kotlin:0.2.3`.\n",
	"python/README.md":  "| Flask | `pip install \"logbrew-flask[async]>=0.1.5,<0.2\"` |\n",
	"swift/README.md":   ".package(url: \"https://github.com/LogBrewCo/sdk.git\", from: \"0.1.15\")\n",
	"ruby/CHANGELOG.md": "gem \"logbrew-sdk\", \"~> 9.0.0\"\n",
}

func readmeRegistryReplies() map[string][]registryReply {
	return map[string][]registryReply{
		rubyGemsVersions: {{http.StatusOK, `[{"number":"0.1.18"},{"number":"0.1.17"},{"other":1}]`}},
		mavenSDK: {{http.StatusOK, "<metadata><versioning><release>0.1.15</release><versions>" +
			"<version>0.1.14</version><version>0.1.15</version></versions></versioning></metadata>"}},
		mavenKotlin: {{http.StatusOK, "<metadata><versioning><versions><version>0.2.3</version>" +
			"</versions></versioning></metadata>"}},
		pypiFlask: {{http.StatusOK, `{"info":{"version":"0.1.9"},"releases":{"0.1.5":[],"0.1.9":[]}}`}},
		sdkTags: {{http.StatusOK, "001e# service=git-upload-pack\n0000003f19be refs/tags/v0.1.15\n" +
			"004219be refs/tags/v0.1.15^{}\n0040abcd refs/tags/go/logbrew/v0.2.4\n0000"}},
	}
}

func writeTree(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, text := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func runReadmeVersions(replies map[string][]registryReply, arguments ...string) (int, string, string, float64,
	map[string]int,
) {
	slept := 0.0
	registry := &fakeRegistry{replies, map[string]int{}}
	var output, diagnostic bytes.Buffer
	code := checkReadmeVersions(arguments, registry, func(seconds float64) { slept += seconds }, &output, &diagnostic)
	return code, output.String(), diagnostic.String(), slept, registry.calls
}

func TestReadmeVersionsPassWhenEveryInstallLineIsPublished(t *testing.T) {
	root := writeTree(t, readmeFiles)
	replies := readmeRegistryReplies()
	replies[mavenKotlinCopy], replies[mavenKotlin] = replies[mavenKotlin], nil
	code, output, diagnostic, _, calls := runReadmeVersions(replies, root)
	if code != exitOK || output != "README install lines name 6 published package versions\n" || diagnostic != "" {
		t.Fatalf("code %d, output %q, diagnostic %q", code, output, diagnostic)
	}
	if calls[mavenKotlinCopy] != 1 || calls[mavenKotlin] != 0 || calls[mavenSDK] != 1 {
		t.Fatalf("Maven reads %v; want the Kotlin mirror copy once for its 3 install lines, and Maven Central "+
			"only for logbrew-sdk, which the mirror lacks", calls)
	}
}

func TestReadmeVersionsReadMavenCentralForAVersionTheMirrorLacks(t *testing.T) {
	root := writeTree(t, map[string]string{"README.md": "implementation(\"co.logbrew:logbrew-kotlin:0.2.3\")\n" +
		"implementation(\"co.logbrew:logbrew-kotlin:0.2.4\")\n"})
	replies := readmeRegistryReplies()
	replies[mavenKotlinCopy] = []registryReply{{http.StatusOK, "<metadata><versioning><versions>" +
		"<version>0.2.2</version></versions></versioning></metadata>"}}
	code, _, diagnostic, _, calls := runReadmeVersions(replies, root)
	if code != exitFailure || calls[mavenKotlinCopy] != 1 || calls[mavenKotlin] != 1 || diagnostic !=
		"README.md:2 names logbrew-kotlin 0.2.4, which Maven Central does not have. "+
			"Name a version it has, or publish this one first.\n" {
		t.Fatalf("code %d, diagnostic %q, calls %v; want 0.2.3 found on Maven Central after the mirror lacked "+
			"it, and 0.2.4 missing from both", code, diagnostic, calls)
	}
}

func TestReadmeVersionsFailWhenARegistryLacksTheVersion(t *testing.T) {
	files := map[string]string{
		"ruby/README.md":   "intro\n\ngem \"logbrew-sdk\", \"~> 0.1.20\"\n",
		"python/README.md": "pip install logbrew-django==0.1.1\n",
		"swift/README.md":  ".package(url: \"https://github.com/LogBrewCo/sdk\", from: \"0.1.16\")\n",
	}
	code, output, diagnostic, _, _ := runReadmeVersions(readmeRegistryReplies(), writeTree(t, files))
	want := []string{
		"python/README.md:1 names logbrew-django 0.1.1, which PyPI does not have. " +
			"Name a version it has, or publish this one first.",
		"ruby/README.md:3 names logbrew-sdk 0.1.20, which RubyGems does not have. " +
			"Name a version it has, or publish this one first.",
		"swift/README.md:1 names LogBrewCo/sdk 0.1.16, which the GitHub repository does not have. " +
			"Name a version it has, or publish this one first.",
	}
	if code != exitFailure || output != "" || diagnostic != strings.Join(want, "\n")+"\n" {
		t.Fatalf("code %d, output %q, diagnostic %q", code, output, diagnostic)
	}
}

func TestReadmeVersionsRetryAnUnreadableRegistry(t *testing.T) {
	root := writeTree(t, map[string]string{"README.md": "gem \"logbrew-sdk\", \"0.1.18\"\n" +
		"implementation(\"co.logbrew:logbrew-sdk:0.1.15\")\n"})
	replies := map[string][]registryReply{
		rubyGemsVersions: {{0, ""}, {http.StatusOK, "not json"}, {http.StatusBadGateway, ""}},
		mavenSDK:         {{http.StatusServiceUnavailable, ""}, readmeRegistryReplies()[mavenSDK][0]},
	}
	code, _, diagnostic, slept, calls := runReadmeVersions(replies, root)
	want := "README.md:1: cannot read RubyGems logbrew-sdk versions: HTTP 502 from " + rubyGemsVersions + "\n"
	if code != exitFailure || diagnostic != want || calls[rubyGemsVersions] != registryAttempts ||
		slept != 5+10+20+40+5 {
		t.Fatalf("code %d, diagnostic %q, calls %v, slept %v", code, diagnostic, calls, slept)
	}
	replies[rubyGemsVersions] = []registryReply{{0, ""}}
	_, _, diagnostic, _, _ = runReadmeVersions(replies, root)
	if want = "README.md:1: cannot read RubyGems logbrew-sdk versions: connection refused\n"; diagnostic != want {
		t.Fatalf("diagnostic %q, want %q", diagnostic, want)
	}
}

// registryServer answers each request with the next scripted status and
// Retry-After value, then with 200 and the Kotlin Maven metadata.
type registryServer struct {
	server   *httptest.Server
	requests int
}

func newRegistryServer(t *testing.T, replies ...[2]string) *registryServer {
	t.Helper()
	registry := &registryServer{}
	registry.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		registry.requests++
		if registry.requests > len(replies) {
			_, _ = writer.Write([]byte(readmeRegistryReplies()[mavenKotlin][0].body))
			return
		}
		reply := replies[registry.requests-1]
		if reply[1] != "" {
			writer.Header().Set("Retry-After", reply[1])
		}
		status, _ := strconv.Atoi(reply[0])
		writer.WriteHeader(status)
	}))
	t.Cleanup(registry.server.Close)
	return registry
}

// RoundTrip sends every registry request to the test server.
func (registry *registryServer) RoundTrip(request *http.Request) (*http.Response, error) {
	target, _ := url.Parse(registry.server.URL)
	request = request.Clone(request.Context())
	request.URL.Scheme, request.URL.Host, request.Host = target.Scheme, target.Host, ""
	return registry.server.Client().Transport.RoundTrip(request)
}

func runReadmeVersionsAgainst(t *testing.T, registry *registryServer) (int, string, float64) {
	t.Helper()
	root := writeTree(t, map[string]string{"README.md": "implementation(\"co.logbrew:logbrew-kotlin:0.2.3\")\n" +
		"Then add `co.logbrew:logbrew-kotlin:0.2.3`.\n"})
	slept := 0.0
	var output, diagnostic bytes.Buffer
	code := checkReadmeVersions([]string{root}, registry, func(seconds float64) { slept += seconds }, &output,
		&diagnostic)
	return code, diagnostic.String(), slept
}

func TestReadmeVersionsWaitOutARateLimit(t *testing.T) {
	registry := newRegistryServer(t, [2]string{"429", "2"})
	code, diagnostic, slept := runReadmeVersionsAgainst(t, registry)
	if code != exitOK || diagnostic != "" || registry.requests != 2 || slept != 2 {
		t.Fatalf("code %d, diagnostic %q, requests %d, slept %v; want a pass after 2 requests and the "+
			"2 seconds Retry-After asks for", code, diagnostic, registry.requests, slept)
	}
}

func TestReadmeVersionsReadAnUnreadableRegistryOncePerRun(t *testing.T) {
	unavailable := [2]string{"503", ""}
	registry := newRegistryServer(t, [2]string{"429", "3600"}, [2]string{"429", "Thu, 01 Jan 2026 00:00:00 GMT"},
		unavailable, unavailable, unavailable, unavailable, unavailable, unavailable, unavailable, unavailable)
	code, diagnostic, slept := runReadmeVersionsAgainst(t, registry)
	problem := " cannot read Maven Central logbrew-kotlin versions: HTTP 503 from " + mavenKotlin + "\n"
	if code != exitFailure || diagnostic != "README.md:1:"+problem+"README.md:2:"+problem ||
		registry.requests != 2*registryAttempts || slept != registryMaxRetrySeconds+0+20+40+5+10+20+40 {
		t.Fatalf("code %d, diagnostic %q, requests %d, slept %v", code, diagnostic, registry.requests, slept)
	}
	registry = newRegistryServer(t, [2]string{"403", "1"}, [2]string{"403", "1"})
	code, diagnostic, slept = runReadmeVersionsAgainst(t, registry)
	if code != exitFailure || !strings.HasSuffix(diagnostic, "HTTP 403 from "+mavenKotlin+"\n") ||
		registry.requests != 2 || slept != 0 {
		t.Fatalf("code %d, diagnostic %q, requests %d, slept %v; want 1 request to the mirror and 1 to "+
			"Maven Central for a status that does not clear on retry", code, diagnostic, registry.requests, slept)
	}
}

func TestReadmeVersionsReportAnUnreadableReadme(t *testing.T) {
	root := writeTree(t, map[string]string{"README.md": "gem \"logbrew-sdk\", \"0.1.18\"\n"})
	if err := os.Chmod(filepath.Join(root, "README.md"), 0); err != nil {
		t.Fatal(err)
	}
	code, _, diagnostic, _, _ := runReadmeVersions(nil, root)
	if code != exitFailure || !strings.HasPrefix(diagnostic, "README.md: cannot read: ") {
		t.Fatalf("code %d, diagnostic %q", code, diagnostic)
	}
}

func TestReadmeVersionsUsage(t *testing.T) {
	code, _, diagnostic, _, _ := runReadmeVersions(nil, "one", "two")
	if code != exitUsage || diagnostic != readmeVersionsUsage {
		t.Fatalf("code %d, diagnostic %q", code, diagnostic)
	}
	t.Chdir(writeTree(t, map[string]string{"README.md": "no install lines\n"}))
	code, output, _, _, _ := runReadmeVersions(nil)
	if code != exitOK || output != "README install lines name 0 published package versions\n" {
		t.Fatalf("code %d, output %q", code, output)
	}
}
