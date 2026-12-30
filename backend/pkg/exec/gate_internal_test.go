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

package exec

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/util/sets"
	"k8s.io/client-go/tools/clientcmd/api"
)

func selfSignedCertPairPEM(t *testing.T, serial int64) (certPEM, keyPEM string) {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: "headlamp-exec-test"},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	require.NoError(t, err)

	keyDER, err := x509.MarshalECPrivateKey(key)
	require.NoError(t, err)

	certPEM = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
	keyPEM = string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}))

	return certPEM, keyPEM
}

func TestForceRetryCancelsStaleFlightAndRestarts(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("restarted-token"), 0o600))

	exe, err := os.Executable()
	require.NoError(t, err)

	cfg := &api.ExecConfig{
		APIVersion: "client.authentication.k8s.io/v1beta1",
		Command:    exe,
		Args:       []string{"-test.run=^TestExecGatePluginProcess$"},
		Env: []api.ExecEnvVar{
			{Name: "HEADLAMP_TEST_EXEC_GATE_HELPER", Value: "1"},
			{Name: "HEADLAMP_TEST_EXEC_GATE_STATE", Value: stateFile},
			{Name: "HEADLAMP_TEST_EXEC_GATE_COUNT", Value: countFile},
		},
		InteractiveMode: api.IfAvailableExecInteractiveMode,
	}

	a, err := newAuthenticator(newCache(), func(int) bool { return false }, cfg, nil)
	require.NoError(t, err)

	canceled := make(chan struct{})
	oldFlight := &authFlight{
		done:      make(chan struct{}),
		startedAt: time.Now().Add(-(forceRetryRestartGrace + time.Second)),
	}
	oldFlight.cancel = func() {
		close(canceled)

		go func() {
			a.mu.Lock()
			a.pausedErr = context.Canceled
			a.inFlight = nil
			a.mu.Unlock()
			close(oldFlight.done)
		}()
	}

	a.mu.Lock()
	a.inFlight = oldFlight
	a.mu.Unlock()

	creds, err := a.getCredsContext(WithForceRetry(context.Background()))
	require.NoError(t, err)
	require.NotNil(t, creds)
	assert.Equal(t, "restarted-token", creds.token)
	<-canceled
}

func openTrackedLoopbackConn(t *testing.T, a *Authenticator) net.Conn {
	t.Helper()

	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = ln.Close() })

	accepted := make(chan net.Conn, 1)

	go func() {
		conn, acceptErr := ln.Accept()
		if acceptErr == nil {
			accepted <- conn
		}
	}()

	tracked, err := a.dial.Dial(t.Context(), "tcp", ln.Addr().String())
	require.NoError(t, err)
	t.Cleanup(func() { _ = tracked.Close() })

	peer := <-accepted

	t.Cleanup(func() { _ = peer.Close() })

	return tracked
}

func execCertPayload(t *testing.T, certPEM, keyPEM string) []byte {
	t.Helper()

	b, err := json.Marshal(map[string]any{
		"kind":       "ExecCredential",
		"apiVersion": "client.authentication.k8s.io/v1beta1",
		"status": map[string]any{
			"clientCertificateData": certPEM,
			"clientKeyData":         keyPEM,
			"expirationTimestamp":   time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		},
	})
	require.NoError(t, err)

	return b
}

func TestCommitExecOutputTracksCertRotationAfterCacheClear(t *testing.T) {
	t.Parallel()

	cfg := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "kubectl",
		InteractiveMode: api.NeverExecInteractiveMode,
	}

	a, err := newAuthenticator(newCache(), func(int) bool { return false }, cfg, nil)
	require.NoError(t, err)

	tracked := openTrackedLoopbackConn(t, a)
	cert1, key1 := selfSignedCertPairPEM(t, 1)
	cert2, key2 := selfSignedCertPairPEM(t, 2)

	require.NoError(t, tracked.SetReadDeadline(time.Now().Add(200*time.Millisecond)))

	a.mu.Lock()
	require.NoError(t, a.commitExecOutputLocked(execCertPayload(t, cert1, key1)))
	// Simulate 401 refresh or failed flight clearing usable cachedCreds.
	a.cachedCreds = nil
	a.exp = time.Time{}
	require.NoError(t, a.commitExecOutputLocked(execCertPayload(t, cert2, key2)))
	a.mu.Unlock()

	_, readErr := tracked.Read(make([]byte, 1))
	require.ErrorIs(
		t,
		readErr,
		net.ErrClosed,
		"rotated cert must close pooled connections even after cachedCreds was cleared",
	)
}

func TestWaitFlightCredsReturnsFlightResultAfterCacheClear(t *testing.T) {
	t.Parallel()

	cfg := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "kubectl",
		InteractiveMode: api.NeverExecInteractiveMode,
	}

	a, err := newAuthenticator(newCache(), func(int) bool { return false }, cfg, nil)
	require.NoError(t, err)

	expected := &credentials{token: "flight-token"}
	flight := &authFlight{
		done:  make(chan struct{}),
		creds: expected,
	}
	close(flight.done)

	// Simulate another waiter clearing the shared cache before this waiter resumes.
	a.mu.Lock()
	a.cachedCreds = nil
	a.mu.Unlock()

	got, err := a.waitFlightCreds(context.Background(), flight)
	require.NoError(t, err)
	assert.Same(t, expected, got)
}

func waitForFile(t *testing.T, path string, timeout time.Duration) []byte {
	t.Helper()

	deadline := time.Now().Add(timeout)

	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path) //nolint:gosec // test marker path.
		if err == nil && len(data) > 0 {
			return data
		}

		time.Sleep(10 * time.Millisecond)
	}

	t.Fatalf("timed out waiting for %s", path)

	return nil
}

func killPIDFromFile(path string) {
	data, err := os.ReadFile(path) //nolint:gosec // test pidfile path.
	if err != nil {
		return
	}

	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 {
		return
	}

	if proc, findErr := os.FindProcess(pid); findErr == nil {
		_ = proc.Signal(syscall.SIGKILL)
	}
}

func writeExecPluginScript(t *testing.T, dir, token, exp string) {
	t.Helper()

	body, err := json.Marshal(map[string]any{
		"kind":       "ExecCredential",
		"apiVersion": "client.authentication.k8s.io/v1beta1",
		"status": map[string]any{
			"token":               token,
			"expirationTimestamp": exp,
		},
	})
	require.NoError(t, err)

	script := "#!/bin/sh\nprintf '%s\\n' '" + string(body) + "'\n"
	//nolint:gosec // test executable script.
	require.NoError(t, os.WriteFile(filepath.Join(dir, "plugin"), []byte(script), 0o700))
}

func TestCommandPreservedVerbatimAndAllowlistMatches(t *testing.T) {
	cfg := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "./plugin",
		InteractiveMode: api.NeverExecInteractiveMode,
	}

	a, err := newAuthenticator(newCache(), func(int) bool { return false }, cfg, nil)
	require.NoError(t, err)
	assert.Equal(t, "./plugin", a.cmd)

	// Allowlist entry for "plugin" must not match "./plugin" via path cleaning.
	policyCfg := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "./plugin",
		InteractiveMode: api.NeverExecInteractiveMode,
		PluginPolicy: api.PluginPolicy{
			PolicyType: api.PluginPolicyAllowlist,
			Allowlist:  []api.AllowlistEntry{{Command: "plugin"}},
		},
	}

	aAllow, err := newAuthenticator(newCache(), func(int) bool { return false }, policyCfg, nil)
	require.NoError(t, err)
	assert.Equal(t, "./plugin", aAllow.cmd)

	if goruntime.GOOS != "windows" {
		cwdDir := t.TempDir()
		pathDir := t.TempDir()
		exp := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)

		writeExecPluginScript(t, cwdDir, "cwd-plugin", exp)
		writeExecPluginScript(t, pathDir, "path-decoy", exp)
		t.Chdir(cwdDir)
		t.Setenv("PATH", pathDir)

		aAllow.mu.Lock()
		_, _, err = aAllow.prepareCommandLocked(context.Background())
		aAllow.mu.Unlock()
		require.ErrorContains(t, err, "not permitted by the credential plugin allowlist")

		creds, execErr := a.getCredsContext(context.Background())
		require.NoError(t, execErr)
		assert.Equal(t, "cwd-plugin", creds.token)
	}

	aAllow.mu.Lock()
	aAllow.allowlistLookup = sets.New("./plugin")
	cmd, _, err := aAllow.prepareCommandLocked(context.Background())
	aAllow.mu.Unlock()
	require.NoError(t, err)
	assert.Equal(t, "./plugin", cmd.Path)
}

func newInternalHelperConfig(t *testing.T, stateFile, countFile string) *api.ExecConfig {
	t.Helper()

	exe, err := os.Executable()
	require.NoError(t, err)

	return &api.ExecConfig{
		APIVersion: "client.authentication.k8s.io/v1beta1",
		Command:    exe,
		Args:       []string{"-test.run=^TestExecGatePluginProcess$"},
		Env: []api.ExecEnvVar{
			{Name: "HEADLAMP_TEST_EXEC_GATE_HELPER", Value: "1"},
			{Name: "HEADLAMP_TEST_EXEC_GATE_STATE", Value: stateFile},
			{Name: "HEADLAMP_TEST_EXEC_GATE_COUNT", Value: countFile},
		},
		InteractiveMode: api.IfAvailableExecInteractiveMode,
	}
}

func newBadTokenAuthenticator(t *testing.T) (*Authenticator, string) {
	t.Helper()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("bad-token"), 0o600))

	a, err := newAuthenticator(
		newCache(),
		func(int) bool { return false },
		newInternalHelperConfig(t, stateFile, countFile),
		nil,
	)
	require.NoError(t, err)

	return a, countFile
}

func TestForceRetryDoesNotClearFreshPauseOn401Refresh(t *testing.T) {
	t.Parallel()

	a, countFile := newBadTokenAuthenticator(t)

	a.mu.Lock()
	a.pausedErr = errors.New("old pause")
	a.mu.Unlock()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		a.mu.Lock()
		a.pausedErr = errors.New("fresh pause")
		a.mu.Unlock()

		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()

	ctx, tracker := WithRefreshTracker(WithForceRetry(context.Background()))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, nil)
	require.NoError(t, err)

	rt := &roundTripper{a: a, base: http.DefaultTransport}
	resp, err := rt.RoundTrip(req)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	assert.True(t, tracker.Failed())
	assert.False(t, consumeForceRetryFromContext(ctx))

	data, err := os.ReadFile(countFile) //nolint:gosec // test counter path.
	require.NoError(t, err)
	assert.Equal(t, 1, strings.Count(string(data), "\n"))

	a.mu.Lock()
	pausedErr := a.pausedErr
	a.mu.Unlock()
	require.EqualError(t, pausedErr, "fresh pause")
}

func TestForceRetryDoesNotCancelStaleFlightOn401Refresh(t *testing.T) {
	t.Parallel()

	a, countFile := newBadTokenAuthenticator(t)

	var canceled atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		stale := &authFlight{
			done:      make(chan struct{}),
			startedAt: time.Now().Add(-(forceRetryRestartGrace + time.Second)),
			cancel:    func() { canceled.Store(true) },
		}

		a.mu.Lock()
		a.inFlight = stale
		a.mu.Unlock()

		go func() {
			time.Sleep(25 * time.Millisecond)

			a.mu.Lock()
			stale.err = ErrAuthFailed
			a.inFlight = nil
			a.mu.Unlock()
			close(stale.done)
		}()

		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()

	ctx, tracker := WithRefreshTracker(WithForceRetry(context.Background()))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, nil)
	require.NoError(t, err)

	rt := &roundTripper{a: a, base: http.DefaultTransport}
	resp, err := rt.RoundTrip(req)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	assert.False(t, canceled.Load())
	assert.True(t, tracker.Failed())

	data, err := os.ReadFile(countFile) //nolint:gosec // test counter path.
	require.NoError(t, err)
	assert.Equal(t, 1, strings.Count(string(data), "\n"))
}

func TestSupersededFlightDoesNotPauseAuth(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("shell marker test requires POSIX sh")
	}

	t.Parallel()

	markerFile := filepath.Join(t.TempDir(), "started")
	cfg := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "sh",
		Args:            []string{"-c", `echo 1 > "$1"; sleep 5`, "sh", markerFile},
		InteractiveMode: api.NeverExecInteractiveMode,
	}

	a, err := newAuthenticator(newCache(), func(int) bool { return false }, cfg, nil)
	require.NoError(t, err)

	a.waitDelay = 100 * time.Millisecond

	a.mu.Lock()
	flight := a.startFlightLocked()
	a.mu.Unlock()

	waitForFile(t, markerFile, 2*time.Second)

	a.mu.Lock()
	flight.startedAt = time.Now().Add(-(forceRetryRestartGrace + time.Second))
	forceRetry := true
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	_, prepErr := a.prepareAuthStateLocked(canceledCtx, &forceRetry)
	require.ErrorIs(t, prepErr, context.Canceled)

	<-flight.done

	a.mu.Lock()
	pausedErr := a.pausedErr
	inFlight := a.inFlight
	a.mu.Unlock()

	assert.Nil(t, pausedErr)
	assert.Nil(t, inFlight)
	require.ErrorIs(t, flight.err, ErrAuthFailed)
}

func TestWaitDelayBoundsCanceledChildHoldingStdout(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("shell stdout-inheritance test requires POSIX sh")
	}

	t.Parallel()

	pidFile := filepath.Join(t.TempDir(), "child.pid")
	t.Cleanup(func() { killPIDFromFile(pidFile) })

	cfg := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "sh",
		Args:            []string{"-c", `sleep 5 & echo $! > "$1"; wait`, "sh", pidFile},
		InteractiveMode: api.NeverExecInteractiveMode,
	}

	a, err := newAuthenticator(newCache(), func(int) bool { return false }, cfg, nil)
	require.NoError(t, err)

	a.waitDelay = 100 * time.Millisecond

	a.mu.Lock()
	flight := a.startFlightLocked()
	a.mu.Unlock()

	waitForFile(t, pidFile, 2*time.Second)

	started := time.Now()

	a.mu.Lock()
	flight.superseded = true
	flight.cancel()
	a.mu.Unlock()

	<-flight.done
	assert.Less(t, time.Since(started), 2*time.Second)

	a.mu.Lock()
	pausedErr := a.pausedErr
	a.mu.Unlock()
	assert.Nil(t, pausedErr)
}

func TestFlightTimeoutCancelsHungPluginAndPausesAuth(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("shell stdout-inheritance test requires POSIX sh")
	}

	t.Parallel()

	pidFile := filepath.Join(t.TempDir(), "child.pid")
	t.Cleanup(func() { killPIDFromFile(pidFile) })

	cfg := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "sh",
		Args:            []string{"-c", `sleep 5 & echo $! > "$1"; wait`, "sh", pidFile},
		InteractiveMode: api.NeverExecInteractiveMode,
	}

	a, err := newAuthenticator(newCache(), func(int) bool { return false }, cfg, nil)
	require.NoError(t, err)

	a.flightTimeout = 150 * time.Millisecond
	a.waitDelay = 100 * time.Millisecond

	started := time.Now()
	_, err = a.getCredsContext(context.Background())
	require.ErrorIs(t, err, ErrAuthFailed)
	assert.Less(t, time.Since(started), 2*time.Second)

	a.mu.Lock()
	pausedErr := a.pausedErr
	a.mu.Unlock()
	assert.NotNil(t, pausedErr)
}
