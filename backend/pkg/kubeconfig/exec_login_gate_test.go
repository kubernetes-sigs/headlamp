/*
Copyright 2026 The Kubernetes Authors.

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

package kubeconfig //nolint:testpackage // tests inspect the unexported login gate.

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

// The gate tests run in synctest bubbles. synctest.Wait returns once every
// request is blocked, so checks that a request was held back need no sleeps,
// and a bubble fails if a goroutine is left behind.

// gateTestTimeout bounds each request so a deadlock fails instead of hanging.
const gateTestTimeout = 5 * time.Second

var errGateTestLogin = errors.New("login failed")

// gateTestReply is what a blocked base round trip returns.
type gateTestReply struct {
	status int
	body   io.ReadCloser
	err    error
}

// gateTestBase is a base transport whose round trips block until answered.
type gateTestBase struct {
	mu      sync.Mutex
	started int
	replies chan gateTestReply
}

func newGateTestBase() *gateTestBase {
	return &gateTestBase{replies: make(chan gateTestReply)}
}

func (b *gateTestBase) RoundTrip(req *http.Request) (*http.Response, error) {
	b.mu.Lock()
	b.started++
	b.mu.Unlock()

	select {
	case reply := <-b.replies:
		if reply.err != nil {
			return nil, reply.err
		}

		if reply.body == nil {
			reply.body = http.NoBody
		}

		return &http.Response{StatusCode: reply.status, Body: reply.body, Request: req}, nil
	case <-req.Context().Done():
		return nil, req.Context().Err()
	}
}

// calls returns how many round trips have reached the base transport once every
// request in the bubble is blocked.
func (b *gateTestBase) calls() int {
	synctest.Wait()

	b.mu.Lock()
	defer b.mu.Unlock()

	return b.started
}

func (b *gateTestBase) reply(statuses ...int) {
	for _, status := range statuses {
		b.replies <- gateTestReply{status: status}
	}
}

// gateTestResult is the outcome of one request, available once done is closed.
type gateTestResult struct {
	done   chan struct{}
	status int
	err    error
}

func (r *gateTestResult) requireStatus(t *testing.T, status int) {
	t.Helper()
	<-r.done
	require.NoError(t, r.err)
	require.Equal(t, status, r.status)
}

func newGateTestRequest(ctx context.Context) *http.Request {
	return httptest.NewRequestWithContext(ctx, http.MethodGet, "https://cluster.example/api", nil)
}

// sendGateTestRequest sends req in the background.
func sendGateTestRequest(gate http.RoundTripper, req *http.Request) *gateTestResult {
	result := &gateTestResult{done: make(chan struct{})}

	go func() {
		defer close(result.done)

		resp, err := gate.RoundTrip(req)
		if err != nil {
			result.err = err

			return
		}

		defer func() { _ = resp.Body.Close() }()

		result.status = resp.StatusCode
	}()

	return result
}

// gateTestBubble runs test with two contexts, a and b, that share a login slot.
func gateTestBubble(t *testing.T, test func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper)) {
	t.Helper()

	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), gateTestTimeout)
		defer cancel()

		slot := make(chan struct{}, 1)

		test(t, ctx,
			&execLoginGateRoundTripper{base: newGateTestBase(), callerTransport: newGateTestBase(), slot: slot},
			&execLoginGateRoundTripper{base: newGateTestBase(), callerTransport: newGateTestBase(), slot: slot})
	})
}

func baseOf(t *testing.T, gate *execLoginGateRoundTripper) *gateTestBase {
	t.Helper()

	return asGateTestBase(t, gate.base)
}

func asGateTestBase(t *testing.T, roundTripper http.RoundTripper) *gateTestBase {
	t.Helper()

	base, ok := roundTripper.(*gateTestBase)
	require.True(t, ok)

	return base
}

func TestExecLoginGateSerializesFirstContactAcrossContexts(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
		first := sendGateTestRequest(a, newGateTestRequest(ctx))
		require.Equal(t, 1, baseOf(t, a).calls())

		second := sendGateTestRequest(b, newGateTestRequest(ctx))
		require.Equal(t, 0, baseOf(t, b).calls(), "b must wait for a's login")

		baseOf(t, a).reply(http.StatusOK)
		first.requireStatus(t, http.StatusOK)
		require.Equal(t, 1, baseOf(t, b).calls())

		baseOf(t, b).reply(http.StatusOK)
		second.requireStatus(t, http.StatusOK)
	})
}

func TestExecLoginGateDoesNotHoldBackReadyContext(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
		login := sendGateTestRequest(a, newGateTestRequest(ctx))

		baseOf(t, a).reply(http.StatusOK)
		login.requireStatus(t, http.StatusOK)

		other := sendGateTestRequest(b, newGateTestRequest(ctx))
		require.Equal(t, 1, baseOf(t, b).calls())

		// b is still logging in, yet both requests to a are in flight.
		later := []*gateTestResult{
			sendGateTestRequest(a, newGateTestRequest(ctx)),
			sendGateTestRequest(a, newGateTestRequest(ctx)),
		}
		require.Equal(t, 3, baseOf(t, a).calls())

		// A ready context stays ready, whatever later requests return.
		baseOf(t, a).reply(http.StatusForbidden, http.StatusForbidden)

		for _, result := range later {
			result.requireStatus(t, http.StatusForbidden)
		}

		require.True(t, a.ready.Load())

		baseOf(t, b).reply(http.StatusOK)
		other.requireStatus(t, http.StatusOK)
	})
}

func TestExecLoginGateForbiddenFirstContactIsReady(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
		login := sendGateTestRequest(a, newGateTestRequest(ctx))
		require.Equal(t, 1, baseOf(t, a).calls())

		waiting := sendGateTestRequest(a, newGateTestRequest(ctx))
		other := sendGateTestRequest(b, newGateTestRequest(ctx))
		require.Equal(t, 0, baseOf(t, b).calls())

		baseOf(t, a).reply(http.StatusForbidden)
		login.requireStatus(t, http.StatusForbidden)

		require.Equal(t, 1, baseOf(t, b).calls())

		// b holds the slot now, yet neither a's waiting nor its next request waits.
		later := sendGateTestRequest(a, newGateTestRequest(ctx))
		require.Equal(t, 3, baseOf(t, a).calls())

		baseOf(t, a).reply(http.StatusOK, http.StatusOK)
		waiting.requireStatus(t, http.StatusOK)
		later.requireStatus(t, http.StatusOK)

		baseOf(t, b).reply(http.StatusOK)
		other.requireStatus(t, http.StatusOK)
	})
}

func TestExecLoginGateRequeuesAfterFailedFirstContact(t *testing.T) {
	tests := []struct {
		name  string
		reply gateTestReply
	}{
		{name: "error", reply: gateTestReply{err: errGateTestLogin}},
		{name: "unauthorized", reply: gateTestReply{status: http.StatusUnauthorized}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
				failed := sendGateTestRequest(a, newGateTestRequest(ctx))
				require.Equal(t, 1, baseOf(t, a).calls())

				other := sendGateTestRequest(b, newGateTestRequest(ctx))
				require.Equal(t, 0, baseOf(t, b).calls())

				baseOf(t, a).replies <- tt.reply

				<-failed.done
				require.ErrorIs(t, failed.err, tt.reply.err)
				require.Equal(t, tt.reply.status, failed.status)
				require.False(t, a.ready.Load())
				require.Equal(t, 1, baseOf(t, b).calls(), "the failure must free the slot")

				retry := sendGateTestRequest(a, newGateTestRequest(ctx))
				require.Equal(t, 1, baseOf(t, a).calls(), "the retry must queue behind b's login")

				baseOf(t, b).reply(http.StatusOK)
				other.requireStatus(t, http.StatusOK)

				baseOf(t, a).reply(http.StatusOK)
				retry.requireStatus(t, http.StatusOK)
				require.True(t, a.ready.Load())
			})
		})
	}
}

func TestExecLoginGateSharesSlotWithinContext(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
		results := make([]*gateTestResult, 0, 3)
		for range 3 {
			results = append(results, sendGateTestRequest(a, newGateTestRequest(ctx)))
		}

		require.Equal(t, 1, baseOf(t, a).calls(), "only one request may log in")

		other := sendGateTestRequest(b, newGateTestRequest(ctx))
		require.Equal(t, 0, baseOf(t, b).calls())

		// One success lets a's other requests through and hands the slot to b.
		baseOf(t, a).reply(http.StatusOK)
		require.Equal(t, 3, baseOf(t, a).calls())
		require.Equal(t, 1, baseOf(t, b).calls(), "b must not wait for a's other requests")

		baseOf(t, a).reply(http.StatusOK, http.StatusOK)

		for _, result := range results {
			result.requireStatus(t, http.StatusOK)
		}

		baseOf(t, b).reply(http.StatusOK)
		other.requireStatus(t, http.StatusOK)
	})
}

func TestExecLoginGatePromotesOneWaiterAfterFailure(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, _ *execLoginGateRoundTripper) {
		results := make([]*gateTestResult, 0, 3)
		for range 3 {
			results = append(results, sendGateTestRequest(a, newGateTestRequest(ctx)))
		}

		require.Equal(t, 1, baseOf(t, a).calls())

		baseOf(t, a).reply(http.StatusUnauthorized)
		require.Equal(t, 2, baseOf(t, a).calls(), "exactly one waiter must take over")
		require.False(t, a.ready.Load())

		baseOf(t, a).reply(http.StatusOK)
		require.Equal(t, 3, baseOf(t, a).calls())
		baseOf(t, a).reply(http.StatusOK)

		statuses := make([]int, 0, len(results))

		for _, result := range results {
			<-result.done
			require.NoError(t, result.err)

			statuses = append(statuses, result.status)
		}

		require.ElementsMatch(t, []int{http.StatusUnauthorized, http.StatusOK, http.StatusOK}, statuses)
	})
}

// gateTestBody records whether a request body was closed.
type gateTestBody struct {
	io.Reader
	closed chan struct{}
}

func (b *gateTestBody) Close() error {
	close(b.closed)

	return nil
}

func TestExecLoginGateCancelWhileWaitingForSlot(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
		login := sendGateTestRequest(a, newGateTestRequest(ctx))
		require.Equal(t, 1, baseOf(t, a).calls())

		waitCtx, cancelWait := context.WithCancel(ctx)
		defer cancelWait()

		body := &gateTestBody{Reader: strings.NewReader("{}"), closed: make(chan struct{})}
		req := httptest.NewRequestWithContext(waitCtx, http.MethodPost, "https://cluster.example/api", body)
		canceled := sendGateTestRequest(b, req)
		require.Equal(t, 0, baseOf(t, b).calls())

		started := time.Now()

		cancelWait()
		<-canceled.done
		require.ErrorIs(t, canceled.err, context.Canceled)
		require.Zero(t, time.Since(started), "cancellation must not wait for a's login")
		<-body.closed

		// a still holds the slot, and b's next request gets it afterwards.
		next := sendGateTestRequest(b, newGateTestRequest(ctx))
		require.Equal(t, 0, baseOf(t, b).calls())

		baseOf(t, a).reply(http.StatusOK)
		login.requireStatus(t, http.StatusOK)
		require.Equal(t, 1, baseOf(t, b).calls())

		baseOf(t, b).reply(http.StatusOK)
		next.requireStatus(t, http.StatusOK)
	})
}

func TestExecLoginGateCancelWhileWaitingForSameContext(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, _ *execLoginGateRoundTripper) {
		login := sendGateTestRequest(a, newGateTestRequest(ctx))
		require.Equal(t, 1, baseOf(t, a).calls())

		waitCtx, cancelWait := context.WithCancel(ctx)
		defer cancelWait()

		canceled := sendGateTestRequest(a, newGateTestRequest(waitCtx))
		require.Equal(t, 1, baseOf(t, a).calls())

		started := time.Now()

		cancelWait()
		<-canceled.done
		require.ErrorIs(t, canceled.err, context.Canceled)
		require.Zero(t, time.Since(started), "cancellation must not wait for the login")

		baseOf(t, a).reply(http.StatusOK)
		login.requireStatus(t, http.StatusOK)
		require.Equal(t, 1, baseOf(t, a).calls())
	})
}

func TestExecLoginGateDoesNotLogInForCanceledRequest(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
		canceledCtx, cancel := context.WithCancel(ctx)
		cancel()

		// The slot is free and the context is done, so either can be picked.
		// Repeat until both have almost certainly been.
		for range 50 {
			result := sendGateTestRequest(a, newGateTestRequest(canceledCtx))
			<-result.done
			require.ErrorIs(t, result.err, context.Canceled)
		}

		require.Equal(t, 0, baseOf(t, a).calls())

		next := sendGateTestRequest(b, newGateTestRequest(ctx))

		baseOf(t, b).reply(http.StatusOK)
		next.requireStatus(t, http.StatusOK)
	})
}

func TestExecLoginGateFreesSlotWhileBodyStreams(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
		reader, writer := io.Pipe()

		go func() {
			baseOf(t, a).replies <- gateTestReply{status: http.StatusOK, body: reader}
		}()

		watch, err := a.RoundTrip(newGateTestRequest(ctx))
		require.NoError(t, err)

		defer func() { _ = watch.Body.Close() }()

		// The watch is still open while b logs in.
		login := sendGateTestRequest(b, newGateTestRequest(ctx))
		require.Equal(t, 1, baseOf(t, b).calls())

		baseOf(t, b).reply(http.StatusOK)
		login.requireStatus(t, http.StatusOK)

		go func() {
			_, _ = io.WriteString(writer, "event")
			_ = writer.Close()
		}()

		events, err := io.ReadAll(watch.Body)
		require.NoError(t, err)
		require.Equal(t, "event", string(events))
	})
}

func TestExecLoginGatePassesCallerCredential(t *testing.T) {
	gateTestBubble(t, func(t *testing.T, ctx context.Context, a, b *execLoginGateRoundTripper) {
		login := sendGateTestRequest(b, newGateTestRequest(ctx))
		require.Equal(t, 1, baseOf(t, b).calls())

		req := newGateTestRequest(ctx)
		req.Header.Set("Authorization", "Bearer caller-token")

		caller := asGateTestBase(t, a.callerTransport)
		result := sendGateTestRequest(a, req)

		require.Equal(t, 1, caller.calls(), "no plugin login is needed")
		require.Equal(t, 0, baseOf(t, a).calls(), "the exec transport must not be used")

		caller.reply(http.StatusOK)
		result.requireStatus(t, http.StatusOK)
		require.False(t, a.ready.Load(), "the exec credential has not been used")

		baseOf(t, b).reply(http.StatusOK)
		login.requireStatus(t, http.StatusOK)
	})
}

func TestSetupProxyTransportGatesOnlyExecLogins(t *testing.T) {
	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenFile, []byte("file-token"), 0o600))

	certPEM, keyPEM := gateTestKeyPair(t)
	execConfig := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1",
		Command:         "must-not-run",
		InteractiveMode: api.NeverExecInteractiveMode,
	}
	oidcProvider := &api.AuthProviderConfig{Name: "oidc", Config: map[string]string{
		"client-id":      "test-client",
		"idp-issuer-url": "https://idp.example.com",
	}}

	tests := []struct {
		name  string
		auth  api.AuthInfo
		gated bool
	}{
		{name: "exec", auth: api.AuthInfo{Exec: execConfig}, gated: true},
		{name: "no credentials"},
		{name: "token", auth: api.AuthInfo{Token: "static-token"}},
		{name: "token file", auth: api.AuthInfo{TokenFile: tokenFile}},
		{name: "basic auth", auth: api.AuthInfo{Username: "user", Password: "password"}},
		{name: "client certificate", auth: api.AuthInfo{
			ClientCertificateData: certPEM, ClientKeyData: keyPEM,
		}},
		{name: "oidc auth provider", auth: api.AuthInfo{AuthProvider: oidcProvider}},
		{name: "client certificate and exec", auth: api.AuthInfo{
			ClientCertificateData: certPEM, ClientKeyData: keyPEM, Exec: execConfig,
		}},
		{name: "token and exec", auth: api.AuthInfo{Token: "static-token", Exec: execConfig}},
		{name: "token file and exec", auth: api.AuthInfo{TokenFile: tokenFile, Exec: execConfig}},
		{name: "basic auth and exec", auth: api.AuthInfo{Username: "user", Password: "password", Exec: execConfig}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			proxy := &httputil.ReverseProxy{}
			require.NoError(t, newGateTestContext("https://127.0.0.1:6443", &tt.auth).setupProxyTransport(proxy))

			outer, ok := proxy.Transport.(*userAgentRoundTripper)
			require.True(t, ok)

			gate, gated := outer.base.(*execLoginGateRoundTripper)
			require.Equal(t, tt.gated, gated)

			if gated {
				assert.Equal(t, execLoginSlot, gate.slot, "contexts must share one slot")
				assert.IsType(t, &execCredentialRetryRoundTripper{}, gate.base)
			}
		})
	}
}

// gateTestKeyPair returns httptest's certificate and key in PEM form.
func gateTestKeyPair(t *testing.T) (certPEM, keyPEM []byte) {
	t.Helper()

	server := httptest.NewTLSServer(http.NotFoundHandler())
	defer server.Close()

	pair := server.TLS.Certificates[0]

	key, err := x509.MarshalPKCS8PrivateKey(pair.PrivateKey)
	require.NoError(t, err)

	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: pair.Certificate[0]}),
		pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key})
}

func newGateTestContext(server string, auth *api.AuthInfo) *Context {
	return &Context{
		Name:        "gate-test",
		KubeContext: &api.Context{Cluster: "cluster", AuthInfo: "user"},
		Cluster:     &api.Cluster{Server: server, InsecureSkipTLSVerify: true},
		AuthInfo:    auth,
	}
}

// TestExecLoginPluginProcess is not a test of its own. It is the exec plugin of
// TestProxyRequestSerializesExecPlugins. Like an SSO plugin that listens on a
// fixed port, it fails when another instance is running.
func TestExecLoginPluginProcess(t *testing.T) {
	portDir := os.Getenv("HEADLAMP_EXEC_LOGIN_PORT_DIR")
	if portDir == "" {
		t.Skip("only runs as an exec plugin")
	}

	if err := os.Mkdir(portDir, 0o700); err != nil { //nolint:gosec // The test sets the path.
		os.Exit(1)
	}

	// Stay long enough for an unserialized plugin to overlap.
	time.Sleep(300 * time.Millisecond)

	if err := os.Remove(portDir); err != nil { //nolint:gosec // The test sets the path.
		os.Exit(1)
	}

	err := json.NewEncoder(os.Stdout).Encode(map[string]any{
		"apiVersion": "client.authentication.k8s.io/v1",
		"kind":       "ExecCredential",
		"status":     map[string]string{"token": os.Getenv("HEADLAMP_EXEC_LOGIN_TOKEN")},
	})
	if err != nil {
		os.Exit(1)
	}

	os.Exit(0)
}

func TestProxyRequestSerializesExecPlugins(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if !strings.HasPrefix(req.Header.Get("Authorization"), "Bearer token-") {
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer server.Close()

	portDir := filepath.Join(t.TempDir(), "port")
	statuses := make(chan int)
	tokens := []string{"token-one", "token-two", "token-three"}

	for _, token := range tokens {
		cluster := newGateTestContext(server.URL, &api.AuthInfo{Exec: &api.ExecConfig{
			APIVersion:      "client.authentication.k8s.io/v1",
			Command:         os.Args[0],
			Args:            []string{"-test.run=^TestExecLoginPluginProcess$"},
			InteractiveMode: api.NeverExecInteractiveMode,
			Env: []api.ExecEnvVar{
				{Name: "HEADLAMP_EXEC_LOGIN_PORT_DIR", Value: portDir},
				{Name: "HEADLAMP_EXEC_LOGIN_TOKEN", Value: token},
			},
		}})

		go func() {
			recorder := httptest.NewRecorder()
			if err := cluster.ProxyRequest(recorder,
				httptest.NewRequestWithContext(ctx, http.MethodGet, "/version", nil)); err != nil {
				recorder.Code = http.StatusInternalServerError
			}

			select {
			case statuses <- recorder.Code:
			case <-ctx.Done():
			}
		}()
	}

	for range tokens {
		select {
		case status := <-statuses:
			assert.Equal(t, http.StatusOK, status)
		case <-ctx.Done():
			t.Fatal("the exec logins did not finish in time")
		}
	}
}

// TestProxyRequestWithCallerCredentialDoesNotRunExecPlugin uses a server that
// asks for a client certificate, which client-go gets from the exec plugin.
func TestProxyRequestWithCallerCredentialDoesNotRunExecPlugin(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Header.Get("Authorization") != "Bearer caller-token" {
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	server.TLS = &tls.Config{ClientAuth: tls.RequestClientCert, MinVersion: tls.VersionTLS12}

	server.StartTLS()
	defer server.Close()

	// The missing command makes the request fail if the plugin is started.
	cluster := newGateTestContext(server.URL, &api.AuthInfo{Exec: &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1",
		Command:         filepath.Join(t.TempDir(), "must-not-run"),
		InteractiveMode: api.NeverExecInteractiveMode,
	}})

	req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/version", nil)
	req.Header.Set("Authorization", "Bearer caller-token")

	recorder := httptest.NewRecorder()
	require.NoError(t, cluster.ProxyRequest(recorder, req))
	require.Equal(t, http.StatusOK, recorder.Code)
}
