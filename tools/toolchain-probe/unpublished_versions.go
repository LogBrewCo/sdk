package main

import (
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
)

const (
	unpublishedVersionsMode  = "unpublished-versions"
	unpublishedVersionsUsage = "usage: unpublished-versions [ROOT]\n"
)

var (
	cratesIndex = packageRegistry{"crates.io", func(name string) string {
		return "https://index.crates.io/" + name[:2] + "/" + name[2:4] + "/" + name
	}, cratesVersions, true, nil}
	nugetIndex = packageRegistry{"NuGet", func(name string) string {
		return "https://api.nuget.org/v3-flatcontainer/" + strings.ToLower(name) + "/index.json"
	}, nugetVersions, false, nil}
	// The Publish Packages vscode job publishes to Open VSX only after the
	// VS Code Marketplace takes the version, so Open VSX speaks for both.
	openVSXIndex = packageRegistry{"Open VSX", func(name string) string {
		return "https://open-vsx.org/api/" + strings.Replace(name, ".", "/", 1)
	}, openVSXVersions, false, nil}
	mergedIndexes = map[string]packageRegistry{"pypi": pypiIndex, "crates": cratesIndex, "rubygems": rubyGemsIndex,
		"maven": mavenIndex}
)

// mergedPackage is a package that a Publish Packages target publishes from
// its manifest version. npm packages release through scripts/npm_release.sh,
// and Packagist reads Git tags, so neither is listed.
type mergedPackage struct {
	target, name, manifest string
	registry               packageRegistry
}

func mergedPackages(catalog releaseCatalog) []mergedPackage {
	packages := []mergedPackage{}
	for _, entry := range catalog.RepoWide {
		if registry, found := mergedIndexes[entry[0]]; found {
			packages = append(packages, mergedPackage{entry[0], strings.TrimPrefix(entry[1], "co.logbrew:"), entry[2],
				registry})
		}
	}
	for _, release := range catalog.NuGet {
		packages = append(packages, mergedPackage{"nuget", release.ID, release.project(), nugetIndex})
	}
	return append(packages, mergedPackage{"vscode", "logbrew.logbrew", "apps/vscode/package.json", openVSXIndex})
}

// checkUnpublishedVersions fails when a registry does not have the version
// that a package manifest under ROOT names. It prints each such package to
// output as "TARGET NAME VERSION", the Publish Packages target first.
func checkUnpublishedVersions(arguments []string, transport http.RoundTripper, sleep func(float64),
	output, diagnostic io.Writer,
) int {
	if len(arguments) > 1 {
		return writeText(diagnostic, unpublishedVersionsUsage, exitUsage)
	}
	root := "."
	if len(arguments) == 1 {
		root = arguments[0]
	}
	catalog, err := loadReleaseCatalog(releaseCatalogText)
	if err != nil {
		return writeText(diagnostic, "release catalog is invalid: "+err.Error()+"\n", exitFailure)
	}
	run := &registryRun{transport: transport, sleep: sleep, timeout: 20}
	packages := mergedPackages(catalog)
	unpublished, failures := []string{}, []string{}
	for _, merged := range packages {
		version, err := readManifestVersion(root, merged.manifest)
		if err != nil {
			failures = append(failures, err.Error())
			continue
		}
		versions, problem := listedVersions(merged.registry, merged.name, version, func(url string) ([]string, string) {
			return registryVersionsAt(run, registryCheck{label: merged.name, url: url,
				versions: merged.registry.versions, text: merged.registry.text})
		})
		switch {
		case problem != "":
			failures = append(failures, fmt.Sprintf("cannot read %s %s versions: %s", merged.registry.label,
				merged.name, problem))
		case !slices.Contains(versions, version):
			unpublished = append(unpublished, merged.target+" "+merged.name+" "+version+"\n")
			failures = append(failures, fmt.Sprintf("%s names %s %s, which %s does not have. Publish it with "+
				"Publish Packages target %s.", merged.manifest, merged.name, version, merged.registry.label, merged.target))
		}
	}
	if len(failures) > 0 {
		writeText(output, strings.Join(unpublished, ""), exitFailure)
		return writeText(diagnostic, strings.Join(failures, "\n")+"\n", exitFailure)
	}
	return writeText(output, fmt.Sprintf("registries have the merged versions of %d packages\n", len(packages)), exitOK)
}

// openVSXVersions reads the versions of an Open VSX extension, without the
// latest alias.
func openVSXVersions(payload any) []string {
	versions, _ := field(payload, "allVersions").(map[string]any)
	return slices.DeleteFunc(slices.Collect(maps.Keys(versions)), func(version string) bool { return version == "latest" })
}
