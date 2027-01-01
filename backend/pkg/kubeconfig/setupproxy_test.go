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
	"context"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/http/httputil"
	"net/textproto"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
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
		w.Header().Set("Referrer-Policy", "unsafe-url")
		w.Header().Add("Set-Cookie", "workload=1; Path=/")
		w.Header().Add("Set-Cookie", "headlamp-auth-test=forged; Path=/clusters/test")
		w.Header().Set("Clear-Site-Data", `"cookies", "storage"`)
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
			rec.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
			rec.Header().Add("Set-Cookie", "headlamp-auth-test.0=refreshed; Path=/clusters/test; HttpOnly")

			require.NoError(t, kContext.ProxyRequest(rec, req))

			assert.Equal(t, http.StatusUnauthorized, rec.Code)
			assert.Equal(t, "<p>workload page</p>", rec.Body.String())
			assert.Equal(t, []string{"sandbox"}, rec.Header().Values("Content-Security-Policy"))
			assert.Empty(t, rec.Header().Values("Content-Security-Policy-Report-Only"))
			assert.Equal(t, []string{"nosniff"}, rec.Header().Values("X-Content-Type-Options"))
			assert.Equal(t, []string{"strict-origin-when-cross-origin"}, rec.Header().Values("Referrer-Policy"))
			assert.Equal(t, []string{"headlamp-auth-test.0=refreshed; Path=/clusters/test; HttpOnly"},
				rec.Header().Values("Set-Cookie"))
			assert.Empty(t, rec.Header().Values("Clear-Site-Data"))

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

type proxyTestTransport func(*http.Request) (*http.Response, error)

func (f proxyTestTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestProxyErrorCodeUsesOnlyObservedUpstreamFailures(t *testing.T) {
	dns := &net.DNSError{Name: "cluster.test", Err: "no such host"}
	otherDNS := &net.DNSError{Name: "proxy.test", Err: "no such host"}
	refused := &net.OpError{Op: "dial", Net: "tcp", Err: syscall.ECONNREFUSED}
	upstream, err := url.Parse("https://cluster.test")
	require.NoError(t, err)

	for _, tt := range []struct {
		name  string
		addr  string
		trace error
		err   error
		want  string
	}{
		{"DNS", "cluster.test:443", dns, fmt.Errorf("lookup: %w", dns), "upstream_unreachable"},
		{"dial", "cluster.test:443", refused, refused, "upstream_unreachable"},
		{"exec credentials", "", nil, &exec.Error{Name: "plugin", Err: exec.ErrNotFound}, ""},
		{"x509", "cluster.test:443", nil, x509.UnknownAuthorityError{}, ""},
		{"canceled", "cluster.test:443", dns, fmt.Errorf("%w: %w", dns, context.Canceled), ""},
		{"unobserved dial", "cluster.test:443", nil, refused, ""},
		{"other DNS host", "cluster.test:443", otherDNS, otherDNS, ""},
		{"forward proxy", "proxy.test:443", dns, dns, ""},
		{"same-address proxy", "cluster.test:443", refused, &net.OpError{Op: "proxyconnect", Err: refused}, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			base := proxyTestTransport(func(req *http.Request) (*http.Response, error) {
				trace := httptrace.ContextClientTrace(req.Context())
				trace.GetConn(tt.addr)

				if dns, ok := tt.trace.(*net.DNSError); ok {
					trace.DNSDone(httptrace.DNSDoneInfo{Err: dns})
				} else {
					trace.ConnectDone("tcp", "192.0.2.1:443", tt.trace)
				}

				return nil, tt.err
			})
			transport := &traceUpstreamDial{target: upstream, base: base}
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/version", nil)

			resp, err := transport.RoundTrip(req)
			if resp != nil {
				require.NoError(t, resp.Body.Close())
			}

			require.ErrorIs(t, err, tt.err)

			for _, handler := range []func(http.ResponseWriter, *http.Request, error){
				proxyErrorHandler("test"), sharedDynamicProxyErrorHandler("test"),
			} {
				recorder := httptest.NewRecorder()
				handler(recorder, req, err)
				assert.Equal(t, http.StatusBadGateway, recorder.Code)
				assert.Equal(t, tt.want, recorder.Header().Get("X-Headlamp-Proxy-Error"))
				assert.Empty(t, recorder.Body.String())
			}
		})
	}
}

func TestProxyErrorCodeForResolverFailure(t *testing.T) {
	for _, host := range []string{"cluster.test.", "clüstér.test."} {
		t.Run(host, func(t *testing.T) {
			// Fail the resolver's connection without using the machine's DNS servers.
			resolver := &net.Resolver{
				PreferGo: true,
				Dial: func(context.Context, string, string) (net.Conn, error) {
					return nil, syscall.ECONNREFUSED
				},
			}
			base := &http.Transport{DialContext: (&net.Dialer{Resolver: resolver}).DialContext}
			upstream := &url.URL{Scheme: "http", Host: host}
			proxy := httputil.NewSingleHostReverseProxy(upstream)
			proxy.Transport = &traceUpstreamDial{base: base, target: upstream}
			proxy.ErrorHandler = proxyErrorHandler("test")

			recorder := httptest.NewRecorder()
			proxy.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/version", nil))
			assert.Equal(t, http.StatusBadGateway, recorder.Code)
			assert.Equal(t, "upstream_unreachable", recorder.Header().Get(ProxyErrorHeader))
		})
	}
}

func TestProxyRequestStripsUpstreamErrorCode(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Headlamp-Proxy-Error", "upstream_unreachable")
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer upstream.Close()

	connection := &Context{Name: "upstream-502", Cluster: &api.Cluster{Server: upstream.URL}}
	recorder := httptest.NewRecorder()
	require.NoError(t, connection.ProxyRequest(recorder,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/version", nil)))

	assert.Equal(t, http.StatusBadGateway, recorder.Code)
	assert.Empty(t, recorder.Header().Values("X-Headlamp-Proxy-Error"))
}

func TestProxyRequestStripsUpstreamInformationalErrorCode(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(ProxyErrorHeader, "upstream_unreachable")
		w.Header().Set("Link", "</style.css>; rel=preload; as=style")
		w.WriteHeader(http.StatusEarlyHints)
		w.Header().Del("Link")
		w.WriteHeader(http.StatusBadGateway)
	}))
	t.Cleanup(upstream.Close)

	proxy := newClusterProxyTestServer(t, upstream.URL)

	var hints []http.Header

	trace := &httptrace.ClientTrace{Got1xxResponse: func(code int, header textproto.MIMEHeader) error {
		if code == http.StatusEarlyHints {
			hints = append(hints, http.Header(header))
		}

		return nil
	}}

	resp := getClusterProxyTestResponse(t, proxy, httptrace.WithClientTrace(t.Context(), trace))
	defer func() { assert.NoError(t, resp.Body.Close()) }()

	assert.Equal(t, http.StatusBadGateway, resp.StatusCode)
	require.Len(t, hints, 1)
	assert.NotEmpty(t, hints[0].Get("Link"))
	assert.Empty(t, hints[0].Values(ProxyErrorHeader))
	assert.Empty(t, resp.Header.Values(ProxyErrorHeader))
}

func TestProxyRequestStripsUpstreamTrailerErrorCode(t *testing.T) {
	for _, mode := range []string{"announced", "unannounced"} {
		t.Run(mode, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				const safeTrailer = "X-Test-Trailer"
				w.Header().Add("Trailer", safeTrailer)

				key := ProxyErrorHeader
				if mode == "announced" {
					w.Header().Add("Trailer", key)
				} else {
					key = http.TrailerPrefix + key
				}

				w.WriteHeader(http.StatusBadGateway)
				_, _ = io.WriteString(w, "upstream response")
				w.Header().Set(key, "upstream_unreachable")
				w.Header().Set(safeTrailer, "preserved")
			}))
			t.Cleanup(upstream.Close)

			resp := getClusterProxyTestResponse(t, newClusterProxyTestServer(t, upstream.URL), t.Context())
			defer func() { assert.NoError(t, resp.Body.Close()) }()

			assert.Equal(t, http.StatusBadGateway, resp.StatusCode)
			assert.NotContains(t, resp.Trailer, ProxyErrorHeader, "must not announce the reserved trailer")
			body, err := io.ReadAll(resp.Body)
			require.NoError(t, err)
			assert.Equal(t, "upstream response", string(body))
			assert.Equal(t, "preserved", resp.Trailer.Get("X-Test-Trailer"))
			assert.NotContains(t, resp.Trailer, ProxyErrorHeader)
		})
	}
}

func newClusterProxyTestServer(t *testing.T, upstream string) *httptest.Server {
	t.Helper()

	connection := &Context{Name: "upstream-502", Cluster: &api.Cluster{Server: upstream}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := connection.ProxyRequest(w, r); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(server.Close)

	return server
}

func getClusterProxyTestResponse(t *testing.T, server *httptest.Server, ctx context.Context) *http.Response {
	t.Helper()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/version", nil)
	require.NoError(t, err)
	resp, err := server.Client().Do(req)
	require.NoError(t, err)

	return resp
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
	assert.Equal(t, "upstream_unreachable", rec.Header().Get("X-Headlamp-Proxy-Error"))
	assert.Empty(t, rec.Body.String())
	assert.Equal(t, []string{"sandbox"}, rec.Header().Values("Content-Security-Policy"))
	assert.Equal(t, []string{"nosniff"}, rec.Header().Values("X-Content-Type-Options"))
	assert.Equal(t, []string{"strict-origin-when-cross-origin"}, rec.Header().Values("Referrer-Policy"))
}

func TestProxyRequestPreservesReferrerPolicyAfterEarlyHints(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Link", "</app.css>; rel=preload; as=style")
		w.WriteHeader(http.StatusEarlyHints)

		w.Header().Set("Referrer-Policy", "unsafe-url")
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "ok")
	}))
	defer upstream.Close()

	kContext := &Context{
		Name:     "early-hints",
		Cluster:  &api.Cluster{Server: upstream.URL},
		AuthInfo: &api.AuthInfo{Token: "token"},
	}

	frontend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
		require.NoError(t, kContext.ProxyRequest(w, r))
	}))
	defer frontend.Close()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, frontend.URL+"/version", nil)
	require.NoError(t, err)

	resp, err := frontend.Client().Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)

	assert.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Equal(t, "ok", string(body))
	assert.Equal(t, []string{"sandbox"}, resp.Header.Values("Content-Security-Policy"))
	assert.Equal(t, []string{"nosniff"}, resp.Header.Values("X-Content-Type-Options"))
	assert.Equal(t, []string{"strict-origin-when-cross-origin"}, resp.Header.Values("Referrer-Policy"))
}
