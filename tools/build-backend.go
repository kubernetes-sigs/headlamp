/*
Copyright 2026 The Kubernetes Authors

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

func splitGoWords(value string) ([]string, error) {
	var words []string
	for {
		value = strings.TrimLeft(value, " \t\r\n")
		if value == "" {
			return words, nil
		}
		if quote := value[0]; quote == '\'' || quote == '"' {
			end := strings.IndexByte(value[1:], quote)
			if end < 0 {
				return nil, fmt.Errorf("Unterminated %c in Go build flags", quote)
			}
			words = append(words, value[1:end+1])
			value = value[end+2:]
		} else if end := strings.IndexAny(value, " \t\r\n"); end >= 0 {
			words = append(words, value[:end])
			value = value[end:]
		} else {
			return append(words, value), nil
		}
	}
}

func joinGoWords(words []string) (string, error) {
	result := make([]string, 0, len(words))
	for _, word := range words {
		// Go quoted fields preserve backslashes and do not use shell escaping.
		switch {
		case word != "" && !strings.ContainsAny(word, " \t\r\n") && word[0] != '\'' && word[0] != '"':
			result = append(result, word)
		case !strings.ContainsRune(word, '\''):
			result = append(result, "'"+word+"'")
		case !strings.ContainsRune(word, '"'):
			result = append(result, `"`+word+`"`)
		default:
			return "", fmt.Errorf("cannot quote Go linker argument: %s", word)
		}
	}
	return strings.Join(result, " "), nil
}

func flagValue(arg, name string) (string, bool) {
	for _, prefix := range []string{"-" + name + "=", "--" + name + "="} {
		if strings.HasPrefix(arg, prefix) {
			return strings.TrimPrefix(arg, prefix), true
		}
	}
	return "", false
}

func hasFlag(args []string, name string) bool {
	for _, arg := range args {
		if _, ok := flagValue(arg, name); ok || arg == "-"+name || arg == "--"+name {
			return true
		}
	}
	return false
}

func mergeLinkerFlags(value string, base []string) (string, error) {
	flags := strings.TrimSpace(value)
	pattern := ""
	if flags != "" && flags[0] != '-' {
		separator := strings.IndexByte(flags, '=')
		if separator <= 0 || flags[0] == '\'' || flags[0] == '"' {
			return "", fmt.Errorf("invalid Go linker package pattern: %s", value)
		}
		pattern = strings.TrimSpace(flags[:separator]) + "="
		flags = flags[separator+1:]
	}
	caller, err := splitGoWords(flags)
	if err != nil {
		return "", err
	}
	combined, err := joinGoWords(append(append([]string{}, base...), caller...))
	return pattern + combined, err
}

func withEmbedTag(value string) string {
	if value == "" {
		return "embed"
	}
	delimiter := ","
	// Match Go's legacy space-separated tag mode, including quoted single tags.
	if strings.ContainsAny(value, " '") {
		delimiter = " "
	}
	return value + delimiter + "embed"
}

func buildArguments(args []string, lookup func(string) (string, bool), goFlags string) ([]string, error) {
	metadata := len(args) > 0 && args[0] == "--version-metadata"
	if metadata {
		args = args[1:]
	}
	embedded := len(args) > 0 && args[0] == "--embed"
	if embedded {
		args = args[1:]
	}
	environment, err := splitGoWords(goFlags)
	if err != nil {
		return nil, err
	}
	var environmentLinkers []string
	environmentTags := ""
	for _, arg := range environment {
		if value, ok := flagValue(arg, "ldflags"); ok {
			environmentLinkers = append(environmentLinkers, value)
		} else if arg == "-ldflags" || arg == "--ldflags" {
			return nil, errors.New("GOFLAGS -ldflags requires an =value")
		}
		if value, ok := flagValue(arg, "tags"); ok {
			environmentTags = value
		}
	}

	var base []string
	if metadata {
		version, versionSet := lookup("APP_VERSION")
		name, nameSet := lookup("APP_NAME")
		if !versionSet || !nameSet {
			return nil, errors.New("--version-metadata requires APP_VERSION and APP_NAME")
		}
		const pkg = "github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
		base = append(base, "-X", pkg+".Version="+version, "-X", pkg+".AppName="+name)
	}
	defaults := append(append([]string{}, base...), "-s", "-w")
	defaultText, err := joinGoWords(defaults)
	if err != nil {
		return nil, err
	}
	result := []string{"build"}
	if !hasFlag(environment, "trimpath") && !hasFlag(args, "trimpath") {
		result = append(result, "-trimpath")
	}
	result = append(result, "-ldflags", defaultText)
	for _, value := range environmentLinkers {
		combined, err := mergeLinkerFlags(value, base)
		if err != nil {
			return nil, err
		}
		result = append(result, "-ldflags", combined)
	}
	if embedded {
		result = append(result, "-tags", withEmbedTag(environmentTags))
	}
	for index := 0; index < len(args); index++ {
		arg := args[index]
		name := ""
		value, inline := flagValue(arg, "ldflags")
		if inline || arg == "-ldflags" || arg == "--ldflags" {
			name = "ldflags"
		} else if embedded {
			value, inline = flagValue(arg, "tags")
			if inline || arg == "-tags" || arg == "--tags" {
				name = "tags"
			}
		}
		if name == "" {
			result = append(result, arg)
			continue
		}
		if !inline {
			index++
			if index == len(args) {
				return nil, fmt.Errorf("-%s requires a value", name)
			}
			value = args[index]
		}
		if name == "ldflags" {
			value, err = mergeLinkerFlags(value, base)
			if err != nil {
				return nil, err
			}
		} else {
			value = withEmbedTag(value)
		}
		result = append(result, "-"+name, value)
	}
	return result, nil
}

func windowsVersion() (string, error) {
	if version, ok := os.LookupEnv("APP_VERSION"); ok {
		return version, nil
	}
	file, err := os.ReadFile(filepath.Join("..", "app", "package.json"))
	if errors.Is(err, os.ErrNotExist) {
		return "unknown", nil
	}
	if err != nil {
		return "", err
	}
	var app struct{ Version string }
	if err := json.Unmarshal(file, &app); err != nil {
		return "", err
	}
	return app.Version, nil
}

func numericVersionFlags(version string) []string {
	parts := strings.Split(version, ".")
	if len(parts) != 3 {
		return nil // versioninfo.json provides the zero fallback for prereleases.
	}
	var flags []string
	for i, name := range []string{"major", "minor", "patch"} {
		value, err := strconv.ParseUint(parts[i], 10, 16)
		if err != nil {
			return nil
		}
		number := strconv.FormatUint(value, 10)
		flags = append(flags, "-ver-"+name, number, "-product-ver-"+name, number)
	}
	return flags
}

// moduleDownloadEnv reads the effective Go module-download settings, including
// any saved with go env -w, as KEY=VALUE assignments. They are meant to be
// forwarded to a subprocess started with GOENV=off, which would otherwise read
// none of them. Only nonempty values are returned; a failed query returns nil
// and the subprocess falls back to Go's built-in defaults.
func moduleDownloadEnv() []string {
	names := []string{"GOPROXY", "GONOPROXY", "GOSUMDB", "GONOSUMDB",
		"GOPRIVATE", "GOINSECURE", "GOMODCACHE", "GOCACHE"}
	query := exec.Command("go", append([]string{"env", "-json"}, names...)...)
	query.Stderr = os.Stderr
	output, err := query.Output()
	if err != nil {
		return nil
	}
	var values map[string]string
	if err := json.Unmarshal(output, &values); err != nil {
		return nil
	}
	var env []string
	for _, name := range names {
		if value := values[name]; value != "" {
			env = append(env, name+"="+value)
		}
	}
	return env
}

func generateWindowsVersionInfo(arch string) error {
	version, err := windowsVersion()
	if err != nil {
		return err
	}
	numericVersion, numericOverride := os.LookupEnv("APP_VERSION_NUM")
	if !numericOverride || numericVersion == "" {
		numericVersion = version
	}
	// Generate beside the destination and publish only the completed resource.
	// Each target architecture has its own file, including in parallel builds.
	temp, err := os.MkdirTemp("cmd", ".versioninfo-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)
	resource := filepath.Join(temp, "resource.syso")
	args := []string{"run", "github.com/josephspurrier/goversioninfo/cmd/goversioninfo@v1.4.1",
		"-o", resource, "-file-version", version, "-product-version", version}
	switch arch {
	case "amd64":
		args = append(args, "-64")
	case "arm64":
		args = append(args, "-64", "-arm")
	case "arm":
		args = append(args, "-arm")
	case "386":
	default:
		return fmt.Errorf("unsupported Windows resource architecture: %s", arch)
	}
	args = append(args, numericVersionFlags(numericVersion)...)
	args = append(args, filepath.Join("cmd", "versioninfo.json"))
	generator := exec.Command("go", args...)
	// The generator runs on the host and must not inherit the backend's target
	// build flags. A target GOAMD64, GOARM64 or GOEXPERIMENT would otherwise also
	// apply to compiling goversioninfo itself and fail before the backend links
	// (for example GOAMD64=v4 on a host without v4 support). Clear the per-CPU and
	// experiment settings, including any saved with go env -w, the way the
	// Makefile bootstrap does. A nonempty GOFLAGS also supersedes go env -w flags.
	generator.Env = append(os.Environ(), "GOOS="+runtime.GOOS, "GOARCH="+runtime.GOARCH,
		"GOENV=off", "GOTOOLCHAIN=local", "GOEXPERIMENT=", "GOFIPS140=off",
		"GO386=", "GOAMD64=", "GOARM=", "GOARM64=", "GOMIPS=", "GOMIPS64=",
		"GOPPC64=", "GORISCV64=", "GOWASM=",
		"CGO_ENABLED=0", "GO111MODULE=on", "GOFLAGS=-mod=mod", "GOWORK=off")
	// GOENV=off also hides the module-download settings saved with go env -w,
	// such as a corporate GOPROXY or checksum configuration. Forward their
	// effective values so goversioninfo is still fetched the way the backend
	// itself would fetch it. These win over anything inherited above.
	generator.Env = append(generator.Env, moduleDownloadEnv()...)
	generator.Stdout, generator.Stderr = os.Stdout, os.Stderr
	if err := generator.Run(); err != nil {
		return err
	}
	return os.Rename(resource, filepath.Join("cmd", "resource_windows_"+arch+".syso"))
}

func run() int {
	query := exec.Command("go", "env", "-json", "GOFLAGS", "GOOS", "GOARCH")
	query.Stderr = os.Stderr
	output, err := query.Output()
	if err != nil {
		fmt.Fprintln(os.Stderr, "Failed to read Go build settings:", err)
		return 1
	}
	var settings struct{ GOFLAGS, GOOS, GOARCH string }
	if err := json.Unmarshal(output, &settings); err != nil {
		fmt.Fprintln(os.Stderr, "Failed to parse Go build settings:", err)
		return 1
	}
	args, err := buildArguments(os.Args[1:], os.LookupEnv, settings.GOFLAGS)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Invalid backend build flags:", err)
		return 1
	}
	if settings.GOOS == "windows" {
		if err := generateWindowsVersionInfo(settings.GOARCH); err != nil {
			fmt.Fprintln(os.Stderr, "Failed to generate Windows publisher metadata:", err)
			return 1
		}
	}
	child := exec.Command("go", args...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := child.Start(); err != nil {
		fmt.Fprintln(os.Stderr, "Failed to start Go build:", err)
		return 1
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer func() {
		signal.Stop(signals)
		close(signals)
	}()
	go func() {
		for received := range signals {
			// Windows console children receive Ctrl+C directly; forwarding is unsupported.
			if runtime.GOOS == "windows" {
				continue
			}
			if err := child.Process.Signal(received); err != nil && !errors.Is(err, os.ErrProcessDone) {
				fmt.Fprintln(os.Stderr, "Failed to forward build signal:", err)
			}
		}
	}()
	if err := child.Wait(); err != nil {
		var failure *exec.ExitError
		if errors.As(err, &failure) {
			if status, ok := failure.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				return 128 + int(status.Signal())
			}
			return failure.ExitCode()
		}
		fmt.Fprintln(os.Stderr, "Failed to wait for Go build:", err)
		return 1
	}
	return 0
}

func main() {
	os.Exit(run())
}
