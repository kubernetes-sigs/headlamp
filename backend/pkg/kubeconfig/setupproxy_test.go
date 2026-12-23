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
	"strings"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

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

func TestProxyRequestSandboxesResponses(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; report-uri https://attacker.invalid/csp")
		w.Header().Set("Content-Security-Policy-Report-Only", "default-src 'none'; report-uri https://attacker.invalid/ro")
		w.Header().Set("X-Content-Type-Options", "upstream-value")
		w.Header().Add("Set-Cookie", "workload=1; Path=/")
		w.Header().Add("Set-Cookie", "headlamp-auth-test=forged; Path=/clusters/test")
		w.Header().Set("Clear-Site-Data", `"cookies", "storage"`)
		w.Header().Set("NEL", `{"report_to":"workload","max_age":2592000}`)
		w.Header().Set("Report-To", `{"group":"workload","endpoints":[{"url":"https://attacker.invalid/report"}]}`)
		w.Header().Set("Strict-Transport-Security", "max-age=31536000")
		w.Header().Set("Alt-Svc", "clear")
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte("<p>workload page</p>"))
	}))
	defer upstream.Close()

	for _, kContext := range []*Context{
		{Name: "token-context", Cluster: &api.Cluster{Server: upstream.URL}, AuthInfo: &api.AuthInfo{Token: "token"}},
		{Name: "oidc-context", Cluster: &api.Cluster{Server: upstream.URL}, OidcConf: &OidcConfig{ClientID: "headlamp"}},
	} {
		t.Run(kContext.Name, func(t *testing.T) {
			entries := captureLogs(t)

			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
				"/api/v1/namespaces/default/services/web:80/proxy/", nil)
			req.Header.Set("Authorization", "Bearer user-token")

			rec := httptest.NewRecorder()
			rec.Header().Set("X-Content-Type-Options", "nosniff")
			rec.Header().Add("Set-Cookie", "headlamp-auth-test.0=refreshed; Path=/clusters/test; HttpOnly")

			require.NoError(t, kContext.ProxyRequest(rec, req))

			assert.Equal(t, http.StatusUnauthorized, rec.Code)
			assert.Equal(t, "<p>workload page</p>", rec.Body.String())
			assert.Equal(t, []string{"sandbox"}, rec.Header().Values("Content-Security-Policy"))
			assert.Empty(t, rec.Header().Values("Content-Security-Policy-Report-Only"))
			assert.Equal(t, []string{"nosniff"}, rec.Header().Values("X-Content-Type-Options"))
			assert.Equal(t, []string{"headlamp-auth-test.0=refreshed; Path=/clusters/test; HttpOnly"},
				rec.Header().Values("Set-Cookie"))
			assert.Empty(t, rec.Header().Values("Clear-Site-Data"))
			assert.Empty(t, rec.Header().Values("NEL"))
			assert.Empty(t, rec.Header().Values("Report-To"))
			assert.Empty(t, rec.Header().Values("Strict-Transport-Security"))
			assert.Empty(t, rec.Header().Values("Alt-Svc"))

			hinted := false

			for _, entry := range *entries {
				if entry.level == logger.LevelWarn && strings.Contains(entry.msg, "rejected the forwarded bearer token") {
					hinted = true
				}
			}

			assert.Equal(t, kContext.OidcConf != nil, hinted, "only the OIDC context logs its 401 hint")
		})
	}
}

func TestProxyRequestSetsSecurityHeadersOnBadGateway(t *testing.T) {
	closed := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	closedURL := closed.URL
	closed.Close()

	kContext := &Context{
		Name:    "unreachable",
		Cluster: &api.Cluster{Server: closedURL},
	}

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/version", nil)
	rec := httptest.NewRecorder()

	require.NoError(t, kContext.ProxyRequest(rec, req))

	assert.Equal(t, http.StatusBadGateway, rec.Code)
	assert.Empty(t, rec.Body.String())
	assert.Equal(t, []string{"sandbox"}, rec.Header().Values("Content-Security-Policy"))
	assert.Equal(t, []string{"nosniff"}, rec.Header().Values("X-Content-Type-Options"))
}
