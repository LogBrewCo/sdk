package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	readmeVersionsMode      = "readme-versions"
	readmeVersionsUsage     = "usage: readme-versions [ROOT]\n"
	registryAttempts        = 5
	registryRetrySeconds    = 5
	registryMaxRetrySeconds = 60
)

// packageRegistry is where a package lists the versions it has published.
// mirror, when set, is a copy of that list that can lag behind a new release:
// listedVersions reads it first and reads url only for a version the mirror
// lacks or cannot list.
type packageRegistry struct {
	label    string
	url      func(name string) string
	versions func(any) []string
	text     bool
	mirror   func(name string) string
}

var (
	rubyGemsIndex = packageRegistry{"RubyGems", func(name string) string {
		return "https://rubygems.org/api/v1/versions/" + name + ".json"
	}, rubygemsVersions, false, nil}
	// Maven Central answers 429 to CI reads, so both checks read Google's
	// mirror of it first.
	mavenIndex = packageRegistry{"Maven Central", func(name string) string {
		return "https://repo1.maven.org/maven2/co/logbrew/" + name + "/maven-metadata.xml"
	}, mavenVersions, true, func(name string) string {
		return "https://maven-central.storage-download.googleapis.com/maven2/co/logbrew/" + name +
			"/maven-metadata.xml"
	}}
	pypiIndex = packageRegistry{"PyPI", func(name string) string {
		return "https://pypi.org/pypi/" + name + "/json"
	}, pypiVersions, false, nil}
	swiftPMIndex = packageRegistry{"the GitHub repository", func(name string) string {
		return "https://github.com/" + name + ".git/info/refs?service=git-upload-pack"
	}, gitTagVersions, true, nil}
	// readmeInstalls lists every install line form that names a LogBrew
	// package version. Each pattern captures the package, then the version.
	readmeInstalls = []struct {
		pattern  *regexp.Regexp
		registry packageRegistry
	}{
		{regexp.MustCompile(`gem\s+"(logbrew[\w-]*)"\s*,\s*"(?:~>|>=|=)?\s*(\d[^"]*)"`), rubyGemsIndex},
		{regexp.MustCompile(`<groupId>co\.logbrew</groupId>\s*<artifactId>([\w-]+)</artifactId>\s*` +
			`<version>([^<]+)</version>`), mavenIndex},
		{regexp.MustCompile(`co\.logbrew:([\w-]+):(\d(?:[\w.-]*\w)?)`), mavenIndex},
		{regexp.MustCompile(`\b(logbrew-[a-z]+)(?:\[[\w,]+\])?\s*(?:==|>=|~=)\s*(\d(?:[\w.]*\w)?)`), pypiIndex},
		{regexp.MustCompile(`\.package\(url:\s*"https://github\.com/(LogBrewCo/\w+)(?:\.git)?",\s*from:\s*"([^"]+)"`),
			swiftPMIndex},
	}
	gitTagVersion = regexp.MustCompile(`refs/tags/v?(\d+\.\d+\.\d+[\w.+-]*)`)
)

// readmePin is one install line: the README place, package, and version.
type readmePin struct {
	place, name, version string
	registry             packageRegistry
}

// checkReadmeVersions fails when a README install line names a LogBrew
// package version that its registry does not have, so a user who copies the
// line gets an install error.
func checkReadmeVersions(arguments []string, transport http.RoundTripper, sleep func(float64),
	output, diagnostic io.Writer,
) int {
	if len(arguments) > 1 {
		return writeText(diagnostic, readmeVersionsUsage, exitUsage)
	}
	root := "."
	if len(arguments) == 1 {
		root = arguments[0]
	}
	pins, failures := readmePins(root)
	run := &registryRun{transport: transport, sleep: sleep, timeout: 20}
	type registryRead struct {
		versions []string
		problem  string
	}
	reads := map[string]registryRead{}
	for _, pin := range pins {
		versions, problem := listedVersions(pin.registry, pin.name, pin.version, func(url string) ([]string, string) {
			read, done := reads[url]
			if !done {
				read.versions, read.problem = registryVersionsAt(run, registryCheck{label: pin.name, url: url,
					versions: pin.registry.versions, text: pin.registry.text})
				reads[url] = read
			}
			return read.versions, read.problem
		})
		switch {
		case problem != "":
			failures = append(failures, fmt.Sprintf("%s: cannot read %s %s versions: %s", pin.place,
				pin.registry.label, pin.name, problem))
		case !slices.Contains(versions, pin.version):
			failures = append(failures, fmt.Sprintf("%s names %s %s, which %s does not have. "+
				"Name a version it has, or publish this one first.", pin.place, pin.name, pin.version,
				pin.registry.label))
		}
	}
	if len(failures) > 0 {
		return writeText(diagnostic, strings.Join(failures, "\n")+"\n", exitFailure)
	}
	return writeText(output, fmt.Sprintf("README install lines name %d published package versions\n", len(pins)),
		exitOK)
}

// readmePins reads the install lines of every README under root.
func readmePins(root string) ([]readmePin, []string) {
	pins, failures := []readmePin{}, []string{}
	for _, path := range markdownFiles(root) {
		if filepath.Base(path) != "README.md" {
			continue
		}
		relative, _ := filepath.Rel(root, path)
		data, err := os.ReadFile(path)
		if err != nil {
			failures = append(failures, relative+": cannot read: "+err.Error())
			continue
		}
		text := string(data)
		for _, install := range readmeInstalls {
			for _, match := range install.pattern.FindAllStringSubmatchIndex(text, -1) {
				pins = append(pins, readmePin{
					place:    fmt.Sprintf("%s:%d", filepath.ToSlash(relative), strings.Count(text[:match[0]], "\n")+1),
					name:     text[match[2]:match[3]],
					version:  text[match[4]:match[5]],
					registry: install.registry,
				})
			}
		}
	}
	return pins, failures
}

// listedVersions reads the versions registry lists for name with read. It
// reads the mirror first and returns its list when that list has version, so
// a busy registry is not read at all. Otherwise it reads the registry itself,
// because a mirror can lag behind a new release.
func listedVersions(registry packageRegistry, name, version string, read func(url string) ([]string, string)) (
	[]string, string,
) {
	if registry.mirror != nil {
		if versions, problem := read(registry.mirror(name)); problem == "" && slices.Contains(versions, version) {
			return versions, ""
		}
	}
	return read(registry.url(name))
}

// registryVersionsAt reads the versions a registry lists. A missing package
// lists none. A read that fails with a status that may clear (see
// retryableStatus) or without a response retries, then returns the last
// problem.
func registryVersionsAt(run *registryRun, check registryCheck) ([]string, string) {
	problem, retryAfter := "", ""
	for attempt := range registryAttempts {
		if attempt > 0 {
			run.pause(registryRetryPause(attempt, retryAfter))
		}
		payload, status, wait, err := run.fetch(check)
		retryAfter = wait
		switch {
		case status == http.StatusNotFound:
			return nil, ""
		case status != 0:
			problem = fmt.Sprintf("HTTP %d from %s", status, check.url)
			if !retryableStatus(status) {
				return nil, problem
			}
		case err != nil:
			problem = err.Error()
		default:
			return check.versions(payload), ""
		}
	}
	return nil, problem
}

// registryRetryPause is the wait before a registry read's next attempt: the
// seconds or date the last Retry-After header names, else a delay that doubles
// from registryRetrySeconds. Both stop at registryMaxRetrySeconds.
func registryRetryPause(attempt int, retryAfter string) float64 {
	seconds := float64(int(registryRetrySeconds) << (attempt - 1))
	if delay, err := strconv.Atoi(retryAfter); err == nil && delay >= 0 {
		seconds = float64(delay)
	} else if when, err := http.ParseTime(retryAfter); err == nil {
		seconds = max(time.Until(when).Seconds(), 0)
	}
	return min(seconds, registryMaxRetrySeconds)
}

// rubygemsVersions reads the version numbers of a RubyGems versions list.
func rubygemsVersions(payload any) []string {
	versions := []string{}
	entries, _ := payload.([]any)
	for _, entry := range entries {
		if number, ok := field(entry, "number").(string); ok {
			versions = append(versions, number)
		}
	}
	return versions
}

// gitTagVersions reads the version tags, without a leading v, that a Git
// smart HTTP reference list advertises, the way Swift Package Manager does.
func gitTagVersions(payload any) []string {
	versions := []string{}
	for _, match := range gitTagVersion.FindAllStringSubmatch(payload.(string), -1) {
		versions = append(versions, match[1])
	}
	return versions
}
