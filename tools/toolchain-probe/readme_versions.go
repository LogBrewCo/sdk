package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const (
	readmeVersionsMode   = "readme-versions"
	readmeVersionsUsage  = "usage: readme-versions [ROOT]\n"
	registryAttempts     = 3
	registryRetrySeconds = 5
)

// packageRegistry is where a package lists the versions it has published.
type packageRegistry struct {
	label    string
	url      func(name string) string
	versions func(any) []string
	text     bool
}

var (
	rubyGemsIndex = packageRegistry{"RubyGems", func(name string) string {
		return "https://rubygems.org/api/v1/versions/" + name + ".json"
	}, rubygemsVersions, false}
	mavenIndex = packageRegistry{"Maven Central", func(name string) string {
		return "https://repo1.maven.org/maven2/co/logbrew/" + name + "/maven-metadata.xml"
	}, mavenVersions, true}
	pypiIndex = packageRegistry{"PyPI", func(name string) string {
		return "https://pypi.org/pypi/" + name + "/json"
	}, pypiVersions, false}
	swiftPMIndex = packageRegistry{"the GitHub repository", func(name string) string {
		return "https://github.com/" + name + ".git/info/refs?service=git-upload-pack"
	}, gitTagVersions, true}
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
	published := map[string][]string{}
	for _, pin := range pins {
		url := pin.registry.url(pin.name)
		versions, read := published[url]
		if !read {
			var problem string
			if versions, problem = registryVersionsAt(run, registryCheck{label: pin.name, url: url,
				versions: pin.registry.versions, text: pin.registry.text}); problem != "" {
				failures = append(failures, fmt.Sprintf("%s: cannot read %s %s versions: %s", pin.place,
					pin.registry.label, pin.name, problem))
				continue
			}
			published[url] = versions
		}
		if !slices.Contains(versions, pin.version) {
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

// registryVersionsAt reads the versions a registry lists. A missing package
// lists none; other failures retry, then return the last problem.
func registryVersionsAt(run *registryRun, check registryCheck) ([]string, string) {
	problem := ""
	for attempt := range registryAttempts {
		if attempt > 0 {
			run.pause(registryRetrySeconds)
		}
		payload, status, err := run.fetch(check)
		switch {
		case status == http.StatusNotFound:
			return nil, ""
		case status != 0:
			problem = fmt.Sprintf("HTTP %d from %s", status, check.url)
		case err != nil:
			problem = err.Error()
		default:
			return check.versions(payload), ""
		}
	}
	return nil, problem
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
