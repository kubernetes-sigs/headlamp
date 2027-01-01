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

package kubeconfig

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestSingleKubeconfigPathPreservesDelimiter(t *testing.T) {
	path := filepath.Join(t.TempDir(), "managed"+string(os.PathListSeparator)+"config")
	config := api.Config{
		Clusters:  map[string]*api.Cluster{"cluster": {Server: "https://cluster.example.test"}},
		AuthInfos: map[string]*api.AuthInfo{"user": {Token: "token"}},
		Contexts:  map[string]*api.Context{"single": {Cluster: "cluster", AuthInfo: "user"}},
	}
	require.NoError(t, clientcmd.WriteToFile(config, path))
	policy := NewFilePolicy(path)
	contexts, contextErrors, err := policy.LoadContextsFromFile(path, DynamicCluster)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, contexts, 1)
	require.Equal(t, path, contexts[0].KubeConfigPath)

	plain := filepath.Join(t.TempDir(), "plain")
	require.NoError(t, clientcmd.WriteToFile(config, plain))
	loaded, defined, contextErrors, err := loadKubeConfigs(plain, KubeConfig, policy)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, loaded, 1)
	require.Len(t, defined, 1)
	require.Len(t, parseKubeConfigs(plain, KubeConfig, policy), 1)
}

func TestAPIProxyClientConfigAndDiscoveryMetadata(t *testing.T) {
	baseCfg := clientcmd.NewDefaultClientConfig(api.Config{
		Clusters:       map[string]*api.Cluster{"c1": {Server: "https://k8s.example.com"}},
		Contexts:       map[string]*api.Context{"ctx1": {Cluster: "c1", Namespace: "ns1"}},
		CurrentContext: "ctx1",
	}, &clientcmd.ConfigOverrides{})

	kc := &Context{
		Name: "ctx1",
		OidcConf: &OidcConfig{
			APIProxy: &APIProxySettings{URL: "https://proxy.example.com", SkipTLSVerify: true},
		},
	}

	wrapped := &apiProxyClientConfig{base: baseCfg, context: kc}

	raw, err := wrapped.RawConfig()
	require.NoError(t, err)
	assert.Equal(t, "ctx1", raw.CurrentContext)

	ns, overridden, err := wrapped.Namespace()
	require.NoError(t, err)
	assert.Equal(t, "ns1", ns)
	assert.False(t, overridden)
	assert.NotNil(t, wrapped.ConfigAccess())

	rc, err := wrapped.ClientConfig()
	require.NoError(t, err)
	assert.Equal(t, "https://proxy.example.com", rc.Host)
	assert.True(t, rc.Insecure)

	assert.False(t, kc.IsDiscovered())
	kc.Source = DiscoveredCluster
	assert.True(t, kc.IsDiscovered())

	require.NoError(t, kc.SetDiscoveryMetadata(map[string]json.RawMessage{
		"clusterInventory": json.RawMessage(`{"name":"inv-cluster"}`),
		"custom":           json.RawMessage(`"v"`),
	}))
	require.NotNil(t, kc.ClusterInventory)
	assert.Equal(t, `"v"`, string(kc.DiscoveryMetadata["custom"]))

	err = kc.SetDiscoveryMetadata(map[string]json.RawMessage{
		"clusterInventory": json.RawMessage(`{invalid`),
	})
	require.ErrorContains(t, err, "invalid Inventory metadata")
}

func TestRequiresUserAuthenticationAndMakeTransport(t *testing.T) {
	var nilCtx *Context
	assert.False(t, nilCtx.RequiresUserAuthentication())
	assert.False(t, (&Context{}).RequiresUserAuthentication())
	assert.True(t, (&Context{OidcConf: &OidcConfig{ClientID: "cid"}}).RequiresUserAuthentication())
	assert.False(t, (&Context{
		OidcConf: &OidcConfig{ClientID: "cid"},
		AuthInfo: &api.AuthInfo{Token: "tok"},
	}).RequiresUserAuthentication())
	assert.False(t, (&Context{
		AuthInfo: &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name:   "oidc",
				Config: map[string]string{"id-token": "jwt"},
			},
		},
	}).RequiresUserAuthentication())

	_, err := makeTransportFor(nil)
	require.ErrorContains(t, err, "cannot be nil")

	rt, err := makeTransportFor(&rest.Config{Host: "https://k8s.example.com"})
	require.NoError(t, err)
	assert.NotNil(t, rt)
}

func TestDynamicContextDestinationPolicy(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	t.Cleanup(upstream.Close)

	connection := &Context{
		Name:        "dynamic",
		Source:      DynamicCluster,
		Cluster:     &api.Cluster{Server: upstream.URL},
		KubeContext: &api.Context{},
	}
	require.NoError(t, connection.ConfigureSharedDynamic(networkpolicy.Allowances{}))

	restConfig, err := connection.RESTConfig()
	require.NoError(t, err)
	_, err = restConfig.Dial(t.Context(), "tcp", "127.0.0.1:443")
	require.ErrorContains(t, err, "disallowed address 127.0.0.1")
	proxyURL, err := restConfig.Proxy(&http.Request{URL: &url.URL{Host: "attacker.example"}})
	require.NoError(t, err)
	assert.Nil(t, proxyURL, "dynamic contexts must not use ambient or kubeconfig proxies")

	clientConfig, err := connection.ClientConfig().ClientConfig()
	require.NoError(t, err)
	require.NotNil(t, clientConfig.Dial, "the shared ClientConfig boundary must carry the policy")
	_, err = clientConfig.Dial(t.Context(), "tcp", "127.0.0.1:443")
	require.ErrorContains(t, err, "disallowed address 127.0.0.1")

	require.NoError(t, connection.ConfigureSharedDynamic(networkpolicy.Allowances{
		Networks: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
		Ports:    []networkpolicy.PortRange{{First: 1, Last: 65535}},
	}))
	restConfig, err = connection.RESTConfig()
	require.NoError(t, err)
	require.NotNil(t, restConfig.Dial)

	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = listener.Close() })

	conn, err := restConfig.Dial(t.Context(), "tcp", listener.Addr().String())
	require.NoError(t, err)
	require.NoError(t, conn.Close())
}

func TestInClusterHelpersAndProcessContext(t *testing.T) {
	oidc := newInClusterOidcConfig(
		"cid", "csec", "https://issuer.example.com", "openid,profile",
		true, "CA", "https://proxy.example.com", "PCA", true,
	)
	require.NotNil(t, oidc.CACert)
	assert.Equal(t, "CA", *oidc.CACert)
	require.NotNil(t, oidc.APIProxy)
	assert.Equal(t, "https://proxy.example.com", oidc.APIProxy.URL)
	assert.Equal(t, []string{"openid", "profile"}, oidc.Scopes)

	// Unreachable cluster config returns empty name without panicking.
	assert.Empty(t, deriveInClusterContextName(&rest.Config{Host: "http://127.0.0.1:1"}))

	rawKubeconfig := map[string]interface{}{
		"clusters": []interface{}{
			map[interface{}]interface{}{
				"name":    "c1",
				"cluster": map[interface{}]interface{}{"server": "https://k8s.example.com"},
			},
		},
		"users": []interface{}{
			map[interface{}]interface{}{
				"name": "u1",
				"user": map[interface{}]interface{}{"token": "t"},
			},
		},
	}
	rawCtx := map[interface{}]interface{}{
		"name":    "ctx1",
		"context": map[interface{}]interface{}{"cluster": "c1", "user": "u1"},
	}

	ctxObj, err := ProcessContext(rawCtx, rawKubeconfig, KubeConfig, true)
	require.NoError(t, err)
	assert.Equal(t, "ctx1", ctxObj.Name)
}

func TestFileWriteMergeAndRemoveHelpers(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "config")

	cfg1 := api.Config{
		Clusters:       map[string]*api.Cluster{"c1": {Server: "https://c1.example.com"}},
		AuthInfos:      map[string]*api.AuthInfo{"u1": {Token: "t1"}},
		Contexts:       map[string]*api.Context{"ctx1": {Cluster: "c1", AuthInfo: "u1"}},
		CurrentContext: "ctx1",
	}
	require.NoError(t, WriteToFile(cfg1, dir))

	cfg2 := api.Config{
		Clusters:  map[string]*api.Cluster{"c2": {Server: "https://c2.example.com"}},
		AuthInfos: map[string]*api.AuthInfo{"u2": {Token: "t2"}},
		Contexts:  map[string]*api.Context{"ctx2": {Cluster: "c2", AuthInfo: "u2"}},
	}
	require.NoError(t, WriteToFile(cfg2, dir))

	loaded, err := clientcmd.LoadFromFile(filePath)
	require.NoError(t, err)
	assert.Contains(t, loaded.Contexts, "ctx1")
	assert.Contains(t, loaded.Contexts, "ctx2")

	require.NoError(t, RemoveContextFromFile("ctx1", filePath))

	afterRemove, err := clientcmd.LoadFromFile(filePath)
	require.NoError(t, err)
	assert.NotContains(t, afterRemove.Contexts, "ctx1")
	assert.NotContains(t, afterRemove.Clusters, "c1")
	assert.NotContains(t, afterRemove.AuthInfos, "u1")
	assert.Contains(t, afterRemove.Contexts, "ctx2")
}

func TestLoadAndWatchFiles(t *testing.T) {
	store := NewContextStore()

	// Empty path returns immediately.
	LoadAndWatchFiles(context.Background(), store, "", KubeConfig, nil)

	kcPath := filepath.Join(t.TempDir(), "config")
	initial := `apiVersion: v1
kind: Config
clusters:
- name: c1
  cluster:
    server: https://c1.example.com
contexts:
- name: ctx1
  context:
    cluster: c1
`
	require.NoError(t, os.WriteFile(kcPath, []byte(initial), 0o600))

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	defer func() {
		cancel()
		<-done
	}()

	go func() {
		defer close(done)

		LoadAndWatchFiles(ctx, store, kcPath, KubeConfig, nil)
	}()

	updated := `apiVersion: v1
kind: Config
clusters:
- name: c1
  cluster:
    server: https://c1.example.com
contexts:
- name: ctx1
  context:
    cluster: c1
    user: u1
users:
- name: u1
  user:
    token: t1
`

	require.Eventually(t, func() bool {
		if got, err := store.GetContext("ctx1"); err == nil && got.AuthInfo != nil && got.AuthInfo.Token == "t1" {
			return true
		}

		assert.NoError(t, os.WriteFile(kcPath, []byte(updated), 0o600))

		return false
	}, 5*time.Second, 100*time.Millisecond)
}

func TestRESTConfigRestoresBearerTokenOnlyBehindHTTPSAPIProxy(t *testing.T) {
	newContext := func(proxyURL string, authInfo *api.AuthInfo) *Context {
		return &Context{
			Name:        "proxied",
			KubeContext: &api.Context{Cluster: "proxied", AuthInfo: "proxied"},
			Cluster:     &api.Cluster{Server: "http://cluster.example.test"},
			AuthInfo:    authInfo,
			OidcConf:    &OidcConfig{APIProxy: &APIProxySettings{URL: proxyURL}},
		}
	}

	t.Run("token-only credential behind an HTTPS proxy", func(t *testing.T) {
		kContext := newContext("https://proxy.example.test", &api.AuthInfo{Token: "user-token"})

		conf, err := kContext.RESTConfig()
		require.NoError(t, err)
		assert.Equal(t, "https://proxy.example.test", conf.Host)
		assert.Equal(t, "user-token", conf.BearerToken)

		raw, err := kContext.ClientConfig().RawConfig()
		require.NoError(t, err)
		assert.Equal(t, "proxied", raw.CurrentContext)
	})

	t.Run("plain HTTP proxy", func(t *testing.T) {
		conf, err := newContext("http://proxy.example.test", &api.AuthInfo{Token: "user-token"}).RESTConfig()
		require.NoError(t, err)
		assert.Empty(t, conf.BearerToken)
	})

	t.Run("token alongside a client certificate", func(t *testing.T) {
		conf, err := newContext("https://proxy.example.test", &api.AuthInfo{
			Token:                 "user-token",
			ClientCertificateData: []byte("certificate"),
			ClientKeyData:         []byte("key"),
		}).RESTConfig()
		require.NoError(t, err)
		assert.Empty(t, conf.BearerToken)
	})
}

func TestSharedDynamicProxyReportsPolicyDenialAsForbidden(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Security-Policy", "unsafe-inline")
		w.Header().Set("X-Content-Type-Options", "upstream-value")
		w.Header().Set("Set-Cookie", "headlamp-dynamic-owner=attacker; Path=/")
		w.Header().Set("Clear-Site-Data", "\"storage\"")
		_, _ = io.WriteString(w, "reached")
	}))
	t.Cleanup(upstream.Close)

	for _, test := range []struct {
		name       string
		allowances networkpolicy.Allowances
		wantStatus int
		wantBody   string
	}{
		{name: "denied", wantStatus: http.StatusForbidden, wantBody: "destination is not allowed"},
		{name: "allowed", allowances: networkpolicy.Allowances{
			Networks: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
			Ports:    []networkpolicy.PortRange{{First: 1, Last: 65535}},
		}, wantStatus: http.StatusOK, wantBody: "reached"},
	} {
		t.Run(test.name, func(t *testing.T) {
			connection := &Context{
				Name:        "dynamic",
				Source:      DynamicCluster,
				Cluster:     &api.Cluster{Server: upstream.URL},
				KubeContext: &api.Context{},
			}
			require.NoError(t, connection.ConfigureSharedDynamic(test.allowances))

			response := httptest.NewRecorder()
			require.NoError(t, connection.ProxyRequest(response,
				httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/version", nil)))

			assert.Equal(t, test.wantStatus, response.Code)
			assert.Contains(t, response.Body.String(), test.wantBody)
			assert.Equal(t, "sandbox", response.Header().Get("Content-Security-Policy"))
			assert.Equal(t, "nosniff", response.Header().Get("X-Content-Type-Options"))
			assert.Empty(t, response.Header().Get("Set-Cookie"))
			assert.Empty(t, response.Header().Get("Clear-Site-Data"))
			assert.Empty(t, response.Header().Values(ProxyErrorHeader))
		})
	}
}

func TestSharedDynamicProxyMarksAllowlistedDialFailure(t *testing.T) {
	closed := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	addr := closed.Listener.Addr().(*net.TCPAddr).AddrPort()
	closed.Close()

	connection := &Context{
		Name:        "dynamic",
		Source:      DynamicCluster,
		Cluster:     &api.Cluster{Server: closed.URL},
		KubeContext: &api.Context{},
	}
	require.NoError(t, connection.ConfigureSharedDynamic(networkpolicy.Allowances{
		Networks: []netip.Prefix{netip.PrefixFrom(addr.Addr(), addr.Addr().BitLen())},
		Ports:    []networkpolicy.PortRange{{First: addr.Port(), Last: addr.Port()}},
	}))

	response := httptest.NewRecorder()
	require.NoError(t, connection.ProxyRequest(response,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/version", nil)))

	assert.Equal(t, http.StatusBadGateway, response.Code)
	assert.Empty(t, response.Body.String())
	assert.Equal(t, "upstream_unreachable", response.Header().Get(ProxyErrorHeader))
}

func TestSharedDynamicProxyKeepsBadGatewayForUnreachableUpstreams(t *testing.T) {
	handler := sharedDynamicProxyErrorHandler("dynamic")
	response := httptest.NewRecorder()
	handler(response, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil), io.ErrUnexpectedEOF)

	assert.Equal(t, http.StatusBadGateway, response.Code)
	assert.Empty(t, response.Body.String())
	assert.Equal(t, "sandbox", response.Header().Get("Content-Security-Policy"))
	assert.Equal(t, "nosniff", response.Header().Get("X-Content-Type-Options"))
}

type cancelTrackingWriter struct {
	*httptest.ResponseRecorder
	canceled bool
}

func (c *cancelTrackingWriter) RecordProxyCanceled() {
	c.canceled = true
}

type unwrapOnlyWriter struct {
	http.ResponseWriter
}

func (u *unwrapOnlyWriter) Unwrap() http.ResponseWriter {
	return u.ResponseWriter
}

func TestProxyErrorHandlerRecordsCanceledThroughUnwrap(t *testing.T) {
	handler := proxyErrorHandler("test")

	baseCanceled := &cancelTrackingWriter{ResponseRecorder: httptest.NewRecorder()}
	handler(&unwrapOnlyWriter{ResponseWriter: baseCanceled},
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil), context.Canceled)

	assert.True(t, baseCanceled.canceled)
	assert.Equal(t, http.StatusBadGateway, baseCanceled.Code)

	baseOther := &cancelTrackingWriter{ResponseRecorder: httptest.NewRecorder()}
	handler(&unwrapOnlyWriter{ResponseWriter: baseOther},
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil), io.ErrUnexpectedEOF)

	assert.False(t, baseOther.canceled)
	assert.Equal(t, http.StatusBadGateway, baseOther.Code)
}

func TestSharedDynamicProxyErrorHandlerRecordsCanceledThroughUnwrap(t *testing.T) {
	handler := sharedDynamicProxyErrorHandler("dynamic")

	baseCanceled := &cancelTrackingWriter{ResponseRecorder: httptest.NewRecorder()}
	handler(&unwrapOnlyWriter{ResponseWriter: baseCanceled},
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil), context.Canceled)

	assert.True(t, baseCanceled.canceled)
	assert.Equal(t, http.StatusBadGateway, baseCanceled.Code)

	baseOther := &cancelTrackingWriter{ResponseRecorder: httptest.NewRecorder()}
	handler(&unwrapOnlyWriter{ResponseWriter: baseOther},
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil), io.ErrUnexpectedEOF)

	assert.False(t, baseOther.canceled)
	assert.Equal(t, http.StatusBadGateway, baseOther.Code)
}
