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

package kubeconfig //nolint:testpackage // tests inspect the unexported proxy transport.

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestResetProxyCancelsActiveRequest(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(cancelled)
	}))
	t.Cleanup(upstream.Close)

	kContext := &Context{
		Name:        "cancel",
		Source:      DynamicCluster,
		KubeContext: &api.Context{Cluster: "cancel", AuthInfo: "cancel"},
		Cluster:     &api.Cluster{Server: upstream.URL},
		AuthInfo:    &api.AuthInfo{},
	}
	require.NoError(t, kContext.SetupProxy())

	done := make(chan struct{})
	go func() {
		defer close(done)

		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/version", nil)
		_ = kContext.ProxyRequest(httptest.NewRecorder(), request)
	}()

	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("proxy request did not reach the upstream")
	}

	kContext.ResetProxy()

	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("reset did not cancel the active proxy request")
	}

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("proxy request did not finish after reset")
	}
}

func TestProxyRequestRejectsStaleConnectionGeneration(t *testing.T) {
	requests := atomic.Int32{}
	upstream := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		requests.Add(1)
	}))
	t.Cleanup(upstream.Close)

	kContext := &Context{
		Name:        "stale",
		Source:      DynamicCluster,
		KubeContext: &api.Context{Cluster: "stale", AuthInfo: "stale"},
		Cluster:     &api.Cluster{Server: upstream.URL},
		AuthInfo:    &api.AuthInfo{},
	}
	generation := kContext.ProxyGeneration()
	kContext.ResetProxy()

	err := kContext.ProxyRequestForGeneration(
		httptest.NewRecorder(),
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/version", nil),
		generation,
	)

	require.ErrorIs(t, err, ErrProxyReset)
	assert.Zero(t, requests.Load())
}

// minimal valid self-signed CA certificate so transport creation succeeds.
const testCACert = `-----BEGIN CERTIFICATE-----
MIIC/jCCAeagAwIBAgIBADANBgkqhkiG9w0BAQsFADAVMRMwEQYDVQQDEwprdWJl
cm5ldGVzMB4XDTIyMDgyNjExMDQ1M1oXDTMyMDgyMzExMDQ1M1owFTETMBEGA1UE
AxMKa3ViZXJuZXRlczCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBANy7
/dDC1WL7MsRXevgkTAy3pVG1UKkUPywxq/DLpOvdsBihB6hVcumcYQ93aLKlDsIs
GD4ABdPS8pAO38LotAYeCx20p1OzoKaS/VJzfRJAeTI+BcwsF8vSUWaM+yfxI0OR
gjQ49TtyJiaDrKksnwxGv4+E7iaaeEO0nySMDrzN7TobEroZNlts6GL7kiL0tLnY
J+6smHyaHhzY8ZGBY0WVQzs4CE2rtCY9y5x7awmICQa6jpWTUPk3jkDLqOwlD2Fc
psdyr8kVwQHSQEgFH6c80vzw7/QIECtdX6VQFq5o639iosxPquJWvm0ecvLyt/5p
q5vi731Y8DoEC21mKcsCAwEAAaNZMFcwDgYDVR0PAQH/BAQDAgKkMA8GA1UdEwEB
/wQFMAMBAf8wHQYDVR0OBBYEFI4QdSaRDUhv/0Z94g5yFiUuiLdpMBUGA1UdEQQO
MAyCCmt1YmVybmV0ZXMwDQYJKoZIhvcNAQELBQADggEBACzVYJAS45PPNHURh2JY
JX1rraLtcSo5n4mCW/hxNXtzB2R3ZHOSHg6avGrMxV8fZBvkAtBEiF33boE8sg5a
8aXtEN4yo9YCaYsfW+kM6VCEGmUgynmwiyma0sInTJVuGvUl5nqXcPrIuoNMUkML
t++rLBoCpclk7OUI04uvojzqshlCBb1DR9tpOK4++4PgOj+z9vt7x4w8LbXoBkoz
38BrTJ2CsjmM1KfjeyiwgGVacxOXItcmzk74iC6tJ7jVmLVcZpG9dIopY9Y0ZND4
d3f9f8gBZBsip4kx12aq2Ryw1X4eNhV6unNh+GTsa6QCJRtfOE+T867vdyOn6Lol
ad8=
-----END CERTIFICATE-----
`

// logEntry is a single logger.Log call captured by captureLogs.
type logEntry struct {
	level  uint
	fields map[string]string
	err    interface{}
	msg    string
}

// captureLogs redirects logger.Log into the returned slice for the rest of the test.
func captureLogs(t *testing.T) *[]logEntry {
	t.Helper()

	entries := &[]logEntry{}

	original := logger.SetLogFunc(func(level uint, fields map[string]string, err interface{}, msg string) {
		*entries = append(*entries, logEntry{level: level, fields: fields, err: err, msg: msg})
	})

	t.Cleanup(func() { logger.SetLogFunc(original) })

	return entries
}

// assertErrorLogged checks that the returned setup error was logged with its context.
func assertErrorLogged(t *testing.T, entries []logEntry, contextName string, want error) {
	t.Helper()

	for _, entry := range entries {
		if entry.level != logger.LevelError || entry.msg != "Failed to set up proxy transport" {
			continue
		}

		assert.Equal(t, contextName, entry.fields[logFieldContext], "the failing context should be named")
		assert.Equal(t, want, entry.err, "the setup error should be logged")

		return
	}

	t.Errorf("no error-level log for %q was written; got %v", want, entries)
}

func TestSetupProxyTransport(t *testing.T) { //nolint:funlen // test scaffolding.
	t.Run("oidc auth provider gets a transport with TLS settings", func(t *testing.T) {
		caFile := filepath.Join(t.TempDir(), "ca.crt")
		require.NoError(t, os.WriteFile(caFile, []byte(testCACert), 0o600))

		ctx := &Context{
			Name: "oidc-context",
			KubeContext: &api.Context{
				Cluster:  "oidc-cluster",
				AuthInfo: "oidc-user",
			},
			Cluster: &api.Cluster{
				Server:               "https://127.0.0.1:6443",
				CertificateAuthority: caFile,
			},
			AuthInfo: &api.AuthInfo{
				AuthProvider: &api.AuthProviderConfig{
					Name: "oidc",
					Config: map[string]string{
						"client-id":      "test-client",
						"idp-issuer-url": "https://idp.example.com",
					},
				},
			},
		}

		err := ctx.SetupProxy()
		require.NoError(t, err)
		require.NotNil(t, ctx.proxy)

		assert.NotNil(t, ctx.proxy.Transport,
			"proxy should get a transport with the kubeconfig's TLS settings")
	})

	t.Run("valid config gets a transport", func(t *testing.T) {
		caFile := filepath.Join(t.TempDir(), "ca.crt")
		require.NoError(t, os.WriteFile(caFile, []byte(testCACert), 0o600))

		ctx := &Context{
			Name: "plain-context",
			KubeContext: &api.Context{
				Cluster:  "plain-cluster",
				AuthInfo: "plain-user",
			},
			Cluster: &api.Cluster{
				Server:               "https://127.0.0.1:6443",
				CertificateAuthority: caFile,
			},
			AuthInfo: &api.AuthInfo{
				Token: "test-token",
			},
		}

		err := ctx.SetupProxy()
		require.NoError(t, err)
		require.NotNil(t, ctx.proxy)
		assert.NotNil(t, ctx.proxy.Transport)
	})

	// RESTConfig() error branch: cert files referenced by the kubeconfig don't
	// exist, so RESTConfig() fails before a transport is ever built.
	t.Run("RESTConfig failure is returned and logged", func(t *testing.T) {
		missingFiles := t.TempDir()
		ctx := &Context{
			Name: "broken-restconfig-context",
			KubeContext: &api.Context{
				Cluster:  "broken-cluster",
				AuthInfo: "broken-user",
			},
			Cluster: &api.Cluster{
				Server:               "https://127.0.0.1:6443",
				CertificateAuthority: filepath.Join(missingFiles, "ca.crt"),
			},
			AuthInfo: &api.AuthInfo{
				ClientCertificate: filepath.Join(missingFiles, "client.crt"),
				ClientKey:         filepath.Join(missingFiles, "client.key"),
			},
		}

		entries := captureLogs(t)

		err := ctx.SetupProxy()
		require.ErrorContains(t, err, "build proxy configuration")
		assert.Nil(t, ctx.proxy)
		assertErrorLogged(t, *entries, ctx.Name, err)
	})

	// makeTransportFor() error branch: RESTConfig() succeeds (the CA data is
	// stored as-is) but building the transport fails because the CA data isn't
	// valid PEM.
	t.Run("transport creation failure is returned and logged", func(t *testing.T) {
		ctx := &Context{
			Name: "broken-transport-context",
			KubeContext: &api.Context{
				Cluster:  "broken-cluster",
				AuthInfo: "broken-user",
			},
			Cluster: &api.Cluster{
				Server:                   "https://127.0.0.1:6443",
				CertificateAuthorityData: []byte("not-valid-pem-data"),
			},
			AuthInfo: &api.AuthInfo{
				Token: "test-token",
			},
		}

		entries := captureLogs(t)

		err := ctx.SetupProxy()
		require.ErrorContains(t, err, "build proxy transport")
		assert.Nil(t, ctx.proxy)
		assertErrorLogged(t, *entries, ctx.Name, err)
	})
}
