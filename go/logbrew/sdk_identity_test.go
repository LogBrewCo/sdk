package logbrew

import (
	"encoding/json"
	"runtime/debug"
	"testing"
)

func TestClientSDKIdentityDefaultsOverridesAndValidation(t *testing.T) {
	previewSDK := func(config Config) sdkInfo {
		t.Helper()
		client, err := NewClient(config)
		if err != nil {
			t.Fatalf("build client: %v", err)
		}
		payload, err := client.PreviewJSON()
		if err != nil {
			t.Fatalf("preview: %v", err)
		}
		var batch struct {
			SDK sdkInfo `json:"sdk"`
		}
		if err := json.Unmarshal([]byte(payload), &batch); err != nil {
			t.Fatalf("unmarshal preview: %v", err)
		}
		return batch.SDK
	}

	defaults := previewSDK(Config{APIKey: "LOGBREW_API_KEY"})
	if defaults.Name != "logbrew-go" || defaults.Version != "0+unknown" || defaults.Language != "go" {
		t.Fatalf("unexpected default sdk identity: %+v", defaults)
	}

	explicit := previewSDK(Config{APIKey: "LOGBREW_API_KEY", SDKName: "logbrew-go-custom", SDKVersion: "9.9.9"})
	if explicit.Name != "logbrew-go-custom" || explicit.Version != "9.9.9" || explicit.Language != "go" {
		t.Fatalf("explicit sdk identity changed: %+v", explicit)
	}

	if _, err := NewClient(Config{APIKey: "LOGBREW_API_KEY", SDKName: "  "}); err == nil {
		t.Fatal("expected whitespace sdk_name to fail validation")
	}
}

func TestSDKVersionFromBuildInfo(t *testing.T) {
	dependency := func(version string, replace *debug.Module) *debug.BuildInfo {
		return &debug.BuildInfo{
			Main: debug.Module{Path: "example.com/app", Version: "(devel)"},
			Deps: []*debug.Module{
				{Path: "github.com/LogBrewCo/sdk/go/logbrew/gin", Version: "v0.1.4"},
				{Path: sdkModulePath, Version: version, Replace: replace},
			},
		}
	}
	cases := []struct {
		name string
		info *debug.BuildInfo
		want string
	}{
		{"no build info", nil, "0+unknown"},
		{"dependency", dependency("v0.2.2", nil), "0.2.2"},
		{"replaced dependency", dependency("v0.2.2", &debug.Module{Path: sdkModulePath, Version: "v0.2.3"}), "0.2.3"},
		{"local replacement", dependency("v0.2.2", &debug.Module{Path: "../logbrew"}), "0+unknown"},
		{"main module", &debug.BuildInfo{Main: debug.Module{Path: sdkModulePath, Version: "(devel)"}}, "0+unknown"},
		{"absent", &debug.BuildInfo{Main: debug.Module{Path: "example.com/app"}}, "0+unknown"},
	}
	for _, testCase := range cases {
		if got := sdkVersionFromBuildInfo(testCase.info); got != testCase.want {
			t.Errorf("%s: got %q, want %q", testCase.name, got, testCase.want)
		}
	}
}
