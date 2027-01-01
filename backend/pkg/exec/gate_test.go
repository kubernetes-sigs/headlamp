/*
Copyright 2025 The Kubernetes Authors.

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

package exec_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	headlampexec "github.com/kubernetes-sigs/headlamp/backend/pkg/exec"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/transport"
)

const (
	gatePluginHelperEnv = "HEADLAMP_TEST_EXEC_GATE_HELPER"
	gatePluginStateEnv  = "HEADLAMP_TEST_EXEC_GATE_STATE"
	gatePluginCountEnv  = "HEADLAMP_TEST_EXEC_GATE_COUNT"
	gatePluginDelayEnv  = "HEADLAMP_TEST_EXEC_GATE_DELAY"
)

// TestExecGatePluginProcess acts as a deterministic exec credential plugin binary when
// invoked in a subprocess during gate tests.
func TestExecGatePluginProcess(t *testing.T) {
	if os.Getenv(gatePluginHelperEnv) != "1" {
		return
	}

	if delayStr := os.Getenv(gatePluginDelayEnv); delayStr != "" {
		if delay, err := time.ParseDuration(delayStr); err == nil && delay > 0 {
			time.Sleep(delay)
		}
	}

	if countFile := os.Getenv(gatePluginCountEnv); countFile != "" {
		f, err := os.OpenFile(countFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600) //nolint:gosec // test counter path.
		if err == nil {
			_, _ = f.WriteString("1\n")
			_ = f.Close()
		}
	}

	modeBytes, err := os.ReadFile(os.Getenv(gatePluginStateEnv)) //nolint:gosec // test state file.
	if err != nil {
		os.Exit(2)
	}

	mode := string(modeBytes)
	switch mode {
	case "fail":
		os.Exit(1)
	case "stale-then-fail":
		var info struct {
			Spec struct {
				Response *struct {
					Code int `json:"code"`
				} `json:"response"`
			} `json:"spec"`
		}

		_ = json.Unmarshal([]byte(os.Getenv("KUBERNETES_EXEC_INFO")), &info)

		if info.Spec.Response != nil && info.Spec.Response.Code == http.StatusUnauthorized {
			os.Exit(1)
		}

		writeExecCredentialJSON("stale-token")
	case "token-2":
		writeExecCredentialJSON("fresh-token")
	default:
		writeExecCredentialJSON(mode)
	}

	os.Exit(0)
}

func writeExecCredentialJSON(token string) {
	payload, err := json.Marshal(map[string]any{
		"kind":       "ExecCredential",
		"apiVersion": "client.authentication.k8s.io/v1beta1",
		"status": map[string]any{
			"token":               token,
			"expirationTimestamp": time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		},
	})
	if err != nil {
		os.Exit(3)
	}

	fmt.Print(string(payload))
}

func countLines(t *testing.T, path string) int {
	t.Helper()

	data, err := os.ReadFile(path) //nolint:gosec // test path.
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}

	require.NoError(t, err)

	n := 0

	for _, b := range data {
		if b == '\n' {
			n++
		}
	}

	return n
}

func newSubprocessExecConfig(
	t *testing.T,
	stateFile string,
	countFile string,
	delay time.Duration,
) *api.ExecConfig {
	t.Helper()

	exe, err := os.Executable()
	require.NoError(t, err)

	env := []api.ExecEnvVar{
		{Name: gatePluginHelperEnv, Value: "1"},
		{Name: gatePluginStateEnv, Value: stateFile},
		{Name: gatePluginCountEnv, Value: countFile},
	}
	if delay > 0 {
		env = append(env, api.ExecEnvVar{Name: gatePluginDelayEnv, Value: delay.String()})
	}

	return &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         exe,
		Args:            []string{"-test.run=^TestExecGatePluginProcess$"},
		Env:             env,
		InteractiveMode: api.IfAvailableExecInteractiveMode,
	}
}

func wrapRoundTripper(t *testing.T, auth *headlampexec.Authenticator) http.RoundTripper {
	t.Helper()

	tc := &transport.Config{}
	require.NoError(t, auth.UpdateTransportConfig(tc))

	return tc.WrapTransport(http.DefaultTransport)
}

func doGateRoundTrip(
	t *testing.T,
	ctx context.Context,
	rt http.RoundTripper,
	url string,
) (int, error) {
	t.Helper()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	require.NoError(t, err)

	resp, err := rt.RoundTrip(req)
	if resp != nil {
		_ = resp.Body.Close()
		return resp.StatusCode, err
	}

	return 0, err
}

func runConcurrentGateRequests(t *testing.T, rt http.RoundTripper, url string, callers int) {
	t.Helper()

	var wg sync.WaitGroup

	errs := make(chan error, callers)

	for range callers {
		wg.Add(1)

		go func() {
			defer wg.Done()

			req, reqErr := http.NewRequestWithContext(context.Background(), http.MethodGet, url, nil)
			if reqErr != nil {
				errs <- reqErr
				return
			}

			resp, rtErr := rt.RoundTrip(req)
			if resp != nil {
				_ = resp.Body.Close()
			}

			if rtErr != nil {
				errs <- rtErr
				return
			}

			if resp.StatusCode != http.StatusOK {
				errs <- fmt.Errorf("unexpected status %d", resp.StatusCode)
			}
		}()
	}

	wg.Wait()
	close(errs)

	for err := range errs {
		require.NoError(t, err)
	}
}

func TestSingleFlightSharesExecAcrossConcurrentRequests(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("shared-token"), 0o600))

	cfg := newSubprocessExecConfig(t, stateFile, countFile, 75*time.Millisecond)
	auth, err := headlampexec.GetAuthenticator(cfg, nil)
	require.NoError(t, err)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer shared-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	rt := wrapRoundTripper(t, auth)
	runConcurrentGateRequests(t, rt, srv.URL, 8)
	assert.Equal(t, 1, countLines(t, countFile))
}

func TestFailurePausesAutomaticExecUntilForceRetry(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("fail"), 0o600))

	cfg := newSubprocessExecConfig(t, stateFile, countFile, 0)
	auth, err := headlampexec.GetAuthenticator(cfg, nil)
	require.NoError(t, err)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fresh-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	rt := wrapRoundTripper(t, auth)

	_, err = doGateRoundTrip(t, context.Background(), rt, srv.URL)
	require.Error(t, err)
	require.ErrorIs(t, err, headlampexec.ErrAuthFailed)
	assert.True(t, headlampexec.IsAuthError(err))
	assert.Equal(t, 1, countLines(t, countFile))

	for range 6 {
		_, rtErr := doGateRoundTrip(t, context.Background(), rt, srv.URL)
		require.Error(t, rtErr)
		require.ErrorIs(t, rtErr, headlampexec.ErrAuthPaused)
		assert.True(t, headlampexec.IsAuthError(rtErr))
	}

	assert.Equal(t, 1, countLines(t, countFile), "paused authenticator must not re-invoke exec automatically")

	require.NoError(t, os.WriteFile(stateFile, []byte("token-2"), 0o600))

	retryCtx := headlampexec.WithForceRetry(context.Background())
	code, err := doGateRoundTrip(t, retryCtx, rt, srv.URL)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, code)
	assert.Equal(t, 2, countLines(t, countFile))
}

func TestUnauthorizedRefreshFailureClearsStaleTokenAndMarksTracker(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("stale-token"), 0o600))

	var upstreamHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)

		if r.Header.Get("Authorization") != "Bearer fresh-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cfg := newSubprocessExecConfig(t, stateFile, countFile, 0)
	auth, err := headlampexec.GetAuthenticator(cfg, nil)
	require.NoError(t, err)

	rt := wrapRoundTripper(t, auth)

	// Populate cached stale-token while initial mode succeeds, then expire upstream.
	warmCode, err := doGateRoundTrip(t, context.Background(), rt, srv.URL)
	require.NoError(t, err)
	require.Equal(t, http.StatusUnauthorized, warmCode)

	// Switch mode to fail on next 401 refresh.
	require.NoError(t, os.WriteFile(stateFile, []byte("fail"), 0o600))

	reqCtx, tracker := headlampexec.WithRefreshTracker(context.Background())
	failCode, err := doGateRoundTrip(t, reqCtx, rt, srv.URL)
	require.NoError(t, err)
	assert.Equal(t, http.StatusUnauthorized, failCode)
	assert.True(t, tracker.Failed())

	beforeSuppressed := countLines(t, countFile)
	hitsBeforeSuppressed := upstreamHits.Load()

	// Next calls must not replay the rejected stale token OR spawn exec.
	_, err = doGateRoundTrip(t, context.Background(), rt, srv.URL)
	require.ErrorIs(t, err, headlampexec.ErrAuthPaused)
	assert.Equal(t, beforeSuppressed, countLines(t, countFile))
	assert.Equal(t, hitsBeforeSuppressed, upstreamHits.Load())

	// ResetAuthenticator also clears pause cleanly.
	require.NoError(t, os.WriteFile(stateFile, []byte("token-2"), 0o600))
	require.True(t, headlampexec.ResetAuthenticator(cfg, nil))

	recCode, err := doGateRoundTrip(t, context.Background(), rt, srv.URL)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, recCode)
}

func TestCancelledCallerDoesNotAbortInFlightExec(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("delayed-token"), 0o600))

	cfg := newSubprocessExecConfig(t, stateFile, countFile, 200*time.Millisecond)
	auth, err := headlampexec.GetAuthenticator(cfg, nil)
	require.NoError(t, err)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer delayed-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	rt := wrapRoundTripper(t, auth)

	shortCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()

	_, err = doGateRoundTrip(t, shortCtx, rt, srv.URL)
	require.Error(t, err)
	assert.ErrorIs(t, err, context.DeadlineExceeded)

	// Wait for the still-running flight to complete cleanly and populate cache.
	code, err := doGateRoundTrip(t, context.Background(), rt, srv.URL)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, code)
	assert.Equal(t, 1, countLines(t, countFile))
}

func TestValidateAndEnforcePluginPolicy(t *testing.T) {
	t.Parallel()

	require.NoError(t, headlampexec.ValidatePluginPolicy(api.PluginPolicy{}))
	require.NoError(t, headlampexec.ValidatePluginPolicy(api.PluginPolicy{PolicyType: api.PluginPolicyDenyAll}))
	require.Error(t, headlampexec.ValidatePluginPolicy(api.PluginPolicy{PolicyType: api.PluginPolicyAllowlist}))
	require.Error(t, headlampexec.ValidatePluginPolicy(api.PluginPolicy{PolicyType: "Bogus"}))

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("token-2"), 0o600))

	cfg := newSubprocessExecConfig(t, stateFile, countFile, 0)
	cfg.PluginPolicy = api.PluginPolicy{PolicyType: api.PluginPolicyDenyAll}

	auth, err := headlampexec.GetAuthenticator(cfg, nil)
	require.NoError(t, err)

	rt := wrapRoundTripper(t, auth)
	_, err = doGateRoundTrip(t, context.Background(), rt, "https://example.invalid")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "not allowed")
	assert.Equal(t, 0, countLines(t, countFile))
}
