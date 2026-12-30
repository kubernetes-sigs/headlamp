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

package kubeconfig_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/textproto"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/exec"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
)

const (
	kcPluginHelperEnv = "HEADLAMP_TEST_KC_GATE_HELPER"
	kcPluginStateEnv  = "HEADLAMP_TEST_KC_GATE_STATE"
	kcPluginCountEnv  = "HEADLAMP_TEST_KC_GATE_COUNT"
)

// TestKubeconfigExecGatePluginProcess is the subprocess helper used by exec gate tests.
func TestKubeconfigExecGatePluginProcess(t *testing.T) {
	if os.Getenv(kcPluginHelperEnv) != "1" {
		return
	}

	if countFile := os.Getenv(kcPluginCountEnv); countFile != "" {
		f, err := os.OpenFile(countFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600) //nolint:gosec // test counter path.
		if err == nil {
			_, _ = f.WriteString("1\n")
			_ = f.Close()
		}
	}

	modeBytes, err := os.ReadFile(os.Getenv(kcPluginStateEnv)) //nolint:gosec // test state file.
	if err != nil {
		os.Exit(2)
	}

	mode := string(modeBytes)
	switch mode {
	case "fail":
		os.Exit(1)
	case "rotate-then-fail":
		calls := countFileLinesForHelper(os.Getenv(kcPluginCountEnv))
		switch calls {
		case 1:
			writeKubeconfigExecCred("stale-token")
		case 2:
			writeKubeconfigExecCred("rotated-stale-token")
		default:
			os.Exit(1)
		}
	case "ok":
		writeKubeconfigExecCred("valid-token")
	default:
		writeKubeconfigExecCred(mode)
	}

	os.Exit(0)
}

func countFileLinesForHelper(path string) int {
	if path == "" {
		return 0
	}

	data, err := os.ReadFile(path) //nolint:gosec // test path.
	if err != nil {
		return 0
	}

	n := 0

	for _, b := range data {
		if b == '\n' {
			n++
		}
	}

	return n
}

func writeKubeconfigExecCred(token string) {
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

func countFileLines(t *testing.T, path string) int {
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

func newExecGateContext(t *testing.T, upstreamURL, stateFile, countFile string) *kubeconfig.Context {
	t.Helper()

	exe, err := os.Executable()
	require.NoError(t, err)

	return &kubeconfig.Context{
		Name:   "exec-gate-cluster",
		Source: kubeconfig.KubeConfig,
		KubeContext: &api.Context{
			Cluster:  "exec-cluster",
			AuthInfo: "exec-user",
		},
		Cluster: &api.Cluster{
			Server:                upstreamURL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{
			Exec: &api.ExecConfig{
				APIVersion: "client.authentication.k8s.io/v1beta1",
				Command:    exe,
				Args:       []string{"-test.run=^TestKubeconfigExecGatePluginProcess$"},
				Env: []api.ExecEnvVar{
					{Name: kcPluginHelperEnv, Value: "1"},
					{Name: kcPluginStateEnv, Value: stateFile},
					{Name: kcPluginCountEnv, Value: countFile},
				},
				InteractiveMode: api.IfAvailableExecInteractiveMode,
			},
		},
	}
}

func proxyExecTestRequest(
	t *testing.T,
	kCtx *kubeconfig.Context,
	method string,
	path string,
	retryHeader bool,
) *httptest.ResponseRecorder {
	t.Helper()

	req := httptest.NewRequestWithContext(context.Background(), method, path, nil)
	if retryHeader {
		req.Header.Set(kubeconfig.RetryExecHeader, "true")
	}

	rec := httptest.NewRecorder()
	require.NoError(t, kCtx.ProxyRequest(rec, req))

	return rec
}

func newExecGateUpstream(t *testing.T, sawRetryHeader *atomic.Bool) *httptest.Server {
	t.Helper()

	return httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if sawRetryHeader != nil && r.Header.Get(kubeconfig.RetryExecHeader) != "" {
			sawRetryHeader.Store(true)
		}

		if r.Header.Get("Authorization") != "Bearer valid-token" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"kind":"Status","code":401}`))

			return
		}

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
}

func TestProxyDoesNotRetryFailed401ExecRefreshAndRecoversOnManualRetry(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("stale-token"), 0o600))

	var sawRetryHeader atomic.Bool

	upstream := newExecGateUpstream(t, &sawRetryHeader)
	defer upstream.Close()

	kCtx := newExecGateContext(t, upstream.URL, stateFile, countFile)
	require.True(t, kCtx.HasExecAuth())
	require.NoError(t, kCtx.SetupProxy())

	// Warm initial stale-token response so the proxy's authenticator caches stale-token.
	recWarm := proxyExecTestRequest(t, kCtx, http.MethodGet, "/api/v1/pods", false)
	require.Equal(t, http.StatusUnauthorized, recWarm.Code)
	warmCount := countFileLines(t, countFile)

	// Switch exec plugin to fail (simulating browser timeout overnight).
	require.NoError(t, os.WriteFile(stateFile, []byte("fail"), 0o600))

	// A single 401 request invokes exec once for its failed refresh and pauses.
	rec1 := proxyExecTestRequest(t, kCtx, http.MethodGet, "/api/v1/pods", false)
	assert.Equal(t, http.StatusUnauthorized, rec1.Code)
	assert.Equal(t, "true", rec1.Header().Get(kubeconfig.ExecAuthErrorHeader))
	assert.Equal(t, warmCount+1, countFileLines(t, countFile))

	// Subsequent automated /healthz polls return 401 + ExecAuthErrorHeader without running exec.
	for range 5 {
		recPoll := proxyExecTestRequest(t, kCtx, http.MethodGet, "/healthz", false)
		assert.Equal(t, http.StatusUnauthorized, recPoll.Code)
		assert.Equal(t, "true", recPoll.Header().Get(kubeconfig.ExecAuthErrorHeader))
	}

	assert.Equal(t, warmCount+1, countFileLines(t, countFile))

	// ClientSetWithToken shares the same pause gate and does not invoke exec.
	cs, err := kCtx.ClientSetWithToken("")
	require.NoError(t, err)

	_, listErr := cs.CoreV1().Pods("default").List(context.Background(), metav1.ListOptions{})
	require.Error(t, listErr)
	assert.Equal(t, warmCount+1, countFileLines(t, countFile))

	// Simulate user completing login and clicking Try Again (POST with RetryExecHeader).
	require.NoError(t, os.WriteFile(stateFile, []byte("ok"), 0o600))

	recRetry := proxyExecTestRequest(
		t,
		kCtx,
		http.MethodPost,
		"/apis/authorization.k8s.io/v1/selfsubjectrulesreviews",
		true,
	)
	assert.Equal(t, http.StatusOK, recRetry.Code)
	assert.Equal(t, warmCount+2, countFileLines(t, countFile))
	assert.False(t, sawRetryHeader.Load(), "internal retry header must be stripped before upstream")
}

func TestProxyMapsInitialExecFailureToUnauthorizedAndSharesClientGate(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("fail"), 0o600))

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	kCtx := newExecGateContext(t, upstream.URL, stateFile, countFile)
	require.NoError(t, kCtx.SetupProxy())

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()
	require.NoError(t, kCtx.ProxyRequest(rec, req))

	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Equal(t, "true", rec.Header().Get(kubeconfig.ExecAuthErrorHeader))
	assert.Contains(t, rec.Body.String(), `"code":401`)
	assert.Equal(t, 1, countFileLines(t, countFile))

	// Non-exec transport helpers remain safe on nil/valid configs.
	_, err := kubeconfig.MakeTransportFor(nil)
	require.Error(t, err)

	_, err = kubeconfig.HTTPClientFor(nil)
	require.Error(t, err)

	tlsCfg, err := kubeconfig.TLSConfigFor(&rest.Config{Host: upstream.URL})
	require.NoError(t, err)
	assert.Nil(t, tlsCfg)
}

func TestProxyMarksExecAuthErrorOnRetry401(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("rotate-then-fail"), 0o600))

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"kind":"Status","code":401}`))
	}))
	defer upstream.Close()

	kCtx := newExecGateContext(t, upstream.URL, stateFile, countFile)
	require.NoError(t, kCtx.SetupProxy())

	// First request gets 401 on stale-token, refreshes to rotated-stale-token, retries,
	// gets 401 again, and fails the second refresh — the returned 401 must be marked.
	rec := proxyExecTestRequest(t, kCtx, http.MethodGet, "/api/v1/pods", false)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Equal(t, "true", rec.Header().Get(kubeconfig.ExecAuthErrorHeader))
	assert.Equal(t, 3, countFileLines(t, countFile))
}

func TestBindExecTransportUsesCoordinatedGate(t *testing.T) {
	t.Parallel()

	boundNil, err := kubeconfig.BindExecTransport(nil)
	require.NoError(t, err)
	assert.Nil(t, boundNil)

	plain := &rest.Config{Host: "https://127.0.0.1:6443"}
	boundPlain, err := kubeconfig.BindExecTransport(plain)
	require.NoError(t, err)
	assert.Same(t, plain, boundPlain)

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("fail"), 0o600))

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	kCtx := newExecGateContext(t, upstream.URL, stateFile, countFile)
	cfg, err := kCtx.RESTConfig()
	require.NoError(t, err)

	bound, err := kubeconfig.BindExecTransport(cfg)
	require.NoError(t, err)
	assert.Nil(t, bound.ExecProvider)
	assert.NotNil(t, bound.Transport)

	client, err := rest.HTTPClientFor(bound)
	require.NoError(t, err)

	req1, err := http.NewRequestWithContext(t.Context(), http.MethodGet, upstream.URL+"/version", nil)
	require.NoError(t, err)

	resp1, err1 := client.Do(req1)
	if resp1 != nil {
		_ = resp1.Body.Close()
	}

	require.Error(t, err1)
	assert.Equal(t, 1, countFileLines(t, countFile))

	req2, err := http.NewRequestWithContext(t.Context(), http.MethodGet, upstream.URL+"/version", nil)
	require.NoError(t, err)

	resp2, err2 := client.Do(req2)
	if resp2 != nil {
		_ = resp2.Body.Close()
	}

	require.ErrorIs(t, err2, exec.ErrAuthPaused)
	assert.Equal(t, 1, countFileLines(t, countFile))
}

func assertProxyStripsSpoofedExecHeaders(t *testing.T, kCtx *kubeconfig.Context) {
	t.Helper()

	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := kCtx.ProxyRequest(w, r); err != nil {
			t.Error(err)
		}
	}))
	defer proxy.Close()

	var hints []http.Header

	trace := &httptrace.ClientTrace{
		Got1xxResponse: func(code int, header textproto.MIMEHeader) error {
			if code == http.StatusEarlyHints {
				hints = append(hints, http.Header(header))
			}

			return nil
		},
	}

	for _, path := range []string{"/pods", "/hints"} {
		req, err := http.NewRequestWithContext(
			httptrace.WithClientTrace(t.Context(), trace),
			http.MethodGet,
			proxy.URL+path,
			nil,
		)
		require.NoError(t, err)

		resp, err := (&http.Client{}).Do(req)
		require.NoError(t, err)

		_, readErr := io.ReadAll(resp.Body)
		require.NoError(t, readErr)
		require.NoError(t, resp.Body.Close())

		assert.Empty(t, resp.Header.Values(kubeconfig.ExecAuthErrorHeader))
		assert.NotContains(t, resp.Trailer, kubeconfig.ExecAuthErrorHeader)
	}

	require.Len(t, hints, 1)
	assert.Empty(t, hints[0].Values(kubeconfig.ExecAuthErrorHeader))
}

func TestProxyStripsSpoofedExecAuthErrorHeaders(t *testing.T) {
	t.Parallel()

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(kubeconfig.ExecAuthErrorHeader, "true")

		if r.URL.Path == "/hints" {
			w.WriteHeader(http.StatusEarlyHints)
			w.WriteHeader(http.StatusOK)

			return
		}

		w.Header().Add("Trailer", kubeconfig.ExecAuthErrorHeader)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, "unauthorized")
		w.Header().Set(kubeconfig.ExecAuthErrorHeader, "true")
	}))
	defer upstream.Close()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("ok"), 0o600))

	execCtx := newExecGateContext(t, upstream.URL, stateFile, countFile)
	nonExecCtx := &kubeconfig.Context{
		Name:    "non-exec",
		Cluster: &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: true},
	}

	for _, tc := range []struct {
		name string
		kCtx *kubeconfig.Context
	}{
		{name: "exec-ok", kCtx: execCtx},
		{name: "non-exec", kCtx: nonExecCtx},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertProxyStripsSpoofedExecHeaders(t, tc.kCtx)
		})
	}
}

func makeExecAuthTestContext(authInfo *api.AuthInfo, server string) *kubeconfig.Context {
	return &kubeconfig.Context{
		Name:        "mixed-auth",
		Source:      kubeconfig.KubeConfig,
		KubeContext: &api.Context{Cluster: "c", AuthInfo: "u"},
		Cluster:     &api.Cluster{Server: server},
		AuthInfo:    authInfo,
	}
}

type execAuthPrecedenceCase struct {
	name            string
	kCtx            *kubeconfig.Context
	want            bool
	wantValidConfig bool
}

func buildExecAuthPrecedenceCases(tokenFile, certFile, keyFile string) []execAuthPrecedenceCase {
	execCfg := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "kubectl",
		InteractiveMode: api.IfAvailableExecInteractiveMode,
	}
	httpsURL := "https://k8s.example.com"
	mk := func(auth *api.AuthInfo) *kubeconfig.Context {
		return makeExecAuthTestContext(auth, httpsURL)
	}
	withProxy := func(auth *api.AuthInfo) *kubeconfig.Context {
		ctx := mk(auth)
		ctx.TrustedDynamicAPIProxy = &kubeconfig.APIProxySettings{URL: "https://proxy.example.com"}

		return ctx
	}

	sharedDynamic := mk(&api.AuthInfo{Exec: execCfg})
	sharedDynamic.SharedDynamicCluster = true

	return []execAuthPrecedenceCase{
		{"exec-only", mk(&api.AuthInfo{Exec: execCfg}), true, true},
		{"static-token", mk(&api.AuthInfo{Exec: execCfg, Token: "tok"}), false, true},
		{"token-file", mk(&api.AuthInfo{Exec: execCfg, TokenFile: tokenFile}), false, true},
		{"missing-token-file", mk(&api.AuthInfo{Exec: execCfg, TokenFile: tokenFile + ".missing"}), false, false},
		{"basic-auth", mk(&api.AuthInfo{Exec: execCfg, Username: "alice"}), false, true},
		{"password-only", mk(&api.AuthInfo{Exec: execCfg, Password: "secret"}), true, true},
		{"client-cert", mk(&api.AuthInfo{
			Exec: execCfg, ClientCertificateData: []byte("cert"), ClientKeyData: []byte("key"),
		}), false, true},
		{"client-cert-file", mk(&api.AuthInfo{
			Exec: execCfg, ClientCertificate: certFile, ClientKey: keyFile,
		}), false, true},
		{"client-cert-without-key", mk(&api.AuthInfo{
			Exec: execCfg, ClientCertificateData: []byte("cert"),
		}), false, false},
		{"client-cert-overridden-by-api-proxy", withProxy(&api.AuthInfo{
			Exec: execCfg, ClientCertificateData: []byte("cert-pem"), ClientKeyData: []byte("key-pem"),
		}), true, true},
		{"static-token-with-api-proxy", withProxy(&api.AuthInfo{Exec: execCfg, Token: "tok"}), false, true},
		{"auth-provider-conflict", mk(&api.AuthInfo{
			Exec: execCfg, AuthProvider: &api.AuthProviderConfig{Name: "oidc"},
		}), false, false},
		{"plain-http", makeExecAuthTestContext(&api.AuthInfo{Exec: execCfg}, "http://127.0.0.1:8080"), false, false},
		{"shared-dynamic", sharedDynamic, false, false},
		{"invalid-exec-config", mk(&api.AuthInfo{Exec: &api.ExecConfig{Command: "kubectl"}}), false, false},
	}
}

func TestHasExecAuthRespectsCredentialPrecedenceAndAPIProxy(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	tokenFile := filepath.Join(tmpDir, "token")
	certFile := filepath.Join(tmpDir, "client.crt")
	keyFile := filepath.Join(tmpDir, "client.key")

	require.NoError(t, os.WriteFile(tokenFile, []byte("file-token"), 0o600))
	require.NoError(t, os.WriteFile(certFile, []byte("cert-pem"), 0o600))
	require.NoError(t, os.WriteFile(keyFile, []byte("key-pem"), 0o600))

	for _, tc := range buildExecAuthPrecedenceCases(tokenFile, certFile, keyFile) {
		t.Run(tc.name, func(t *testing.T) {
			if tc.wantValidConfig {
				_, err := tc.kCtx.RESTConfig()
				require.NoError(t, err)
			}

			assert.Equal(t, tc.want, tc.kCtx.HasExecAuth())
		})
	}
}

func TestMixedAuthStaticTokenBypassesExecAndStripsSpoofedHeader(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	stateFile := filepath.Join(tmpDir, "mode")
	countFile := filepath.Join(tmpDir, "count")

	require.NoError(t, os.WriteFile(stateFile, []byte("fail"), 0o600))

	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(kubeconfig.ExecAuthErrorHeader, "true")
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer upstream.Close()

	kCtx := newExecGateContext(t, upstream.URL, stateFile, countFile)
	kCtx.AuthInfo.Token = "static-token"

	assert.False(t, kCtx.HasExecAuth())
	require.NoError(t, kCtx.SetupProxy())

	rec := proxyExecTestRequest(t, kCtx, http.MethodGet, "/api/v1/pods", false)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Empty(t, rec.Header().Get(kubeconfig.ExecAuthErrorHeader))
	assert.Equal(t, 0, countFileLines(t, countFile))

	restConf, err := kCtx.RESTConfig()
	require.NoError(t, err)

	bound, err := kubeconfig.BindExecTransport(restConf)
	require.NoError(t, err)
	assert.Same(t, restConf, bound)

	_, err = kubeconfig.TransportConfigFor(&rest.Config{
		Host:         upstream.URL,
		ExecProvider: &api.ExecConfig{Command: "kubectl"},
		AuthProvider: &api.AuthProviderConfig{Name: "oidc"},
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "cannot be used in combination")
}
