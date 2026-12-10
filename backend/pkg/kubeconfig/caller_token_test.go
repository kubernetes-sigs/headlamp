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

package kubeconfig_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

// upstreamObservation records the credentials a TLS server saw.
// ClientAuth is RequestClientCert, so a missing client certificate still connects.
type upstreamObservation struct {
	url string

	mu            sync.Mutex
	authorization string
	impersonate   string
	peers         int
	peerCN        string
	hits          int
}

func newRequestClientCertServer(t *testing.T) *upstreamObservation {
	t.Helper()

	obs := &upstreamObservation{}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peers := 0
		peerCN := ""

		if r.TLS != nil {
			peers = len(r.TLS.PeerCertificates)
			if peers > 0 {
				peerCN = r.TLS.PeerCertificates[0].Subject.CommonName
			}
		}

		obs.mu.Lock()
		obs.authorization = r.Header.Get("Authorization")
		obs.impersonate = r.Header.Get("Impersonate-User")
		obs.peers = peers
		obs.peerCN = peerCN
		obs.hits++
		obs.mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"major":"1","minor":"33","gitVersion":"v1.33.0"}`))
	}))
	server.TLS = &tls.Config{ClientAuth: tls.RequestClientCert, MinVersion: tls.VersionTLS12}
	server.StartTLS()
	t.Cleanup(server.Close)

	obs.url = server.URL

	return obs
}

func (o *upstreamObservation) requireAuth(t *testing.T, authorization, impersonate string, peers int, peerCN string) {
	t.Helper()

	o.mu.Lock()
	defer o.mu.Unlock()

	require.Equal(t, 1, o.hits)
	assert.Equal(t, authorization, o.authorization)
	assert.Equal(t, impersonate, o.impersonate)
	assert.Equal(t, peers, o.peers)
	assert.Equal(t, peerCN, o.peerCN)
}

func selfSignedClientCertPEM(t *testing.T) (certPEM, keyPEM []byte) {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	template := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "admin"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}

	certDER, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	require.NoError(t, err)

	keyDER, err := x509.MarshalECPrivateKey(key)
	require.NoError(t, err)

	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certDER})
	keyPEM = pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	return certPEM, keyPEM
}

func contextWithClientCert(serverURL string, authInfo *api.AuthInfo) *kubeconfig.Context {
	return &kubeconfig.Context{
		Name:        "admin",
		KubeContext: &api.Context{Cluster: "c", AuthInfo: "u"},
		Cluster:     &api.Cluster{Server: serverURL, InsecureSkipTLSVerify: true},
		AuthInfo:    authInfo,
		Source:      kubeconfig.KubeConfig,
	}
}

func storedCredentialAuthInfo(t *testing.T, certPEM, keyPEM []byte) *api.AuthInfo {
	t.Helper()

	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenFile, []byte("stored-token"), 0o600))

	return &api.AuthInfo{
		ClientCertificateData: certPEM,
		ClientKeyData:         keyPEM,
		TokenFile:             tokenFile,
		Username:              "admin",
		Password:              "secret",
		Impersonate:           "cluster-admin",
	}
}

// TestProxyRequestCallerBearerOmitsStoredClientCert checks that a caller bearer
// token is the only credential sent to the API server. The kubeconfig client
// certificate, token file, and impersonation must not be used.
func TestProxyRequestCallerBearerOmitsStoredClientCert(t *testing.T) {
	certPEM, keyPEM := selfSignedClientCertPEM(t)

	t.Run("inline certificate", func(t *testing.T) {
		obs := newRequestClientCertServer(t)
		tokenFile := filepath.Join(t.TempDir(), "token")
		require.NoError(t, os.WriteFile(tokenFile, []byte("stored-token"), 0o600))

		ctx := contextWithClientCert(obs.url, &api.AuthInfo{
			ClientCertificateData: certPEM,
			ClientKeyData:         keyPEM,
			TokenFile:             tokenFile,
			Impersonate:           "cluster-admin",
		})

		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
		req.Header.Set("Authorization", "Bearer user-token")

		rec := httptest.NewRecorder()
		require.NoError(t, ctx.ProxyRequest(rec, req))
		require.Equal(t, http.StatusOK, rec.Code)
		obs.requireAuth(t, "Bearer user-token", "", 0, "")
		assert.Equal(t, certPEM, ctx.AuthInfo.ClientCertificateData)
		assert.Equal(t, tokenFile, ctx.AuthInfo.TokenFile)
		assert.Equal(t, "cluster-admin", ctx.AuthInfo.Impersonate)
	})

	t.Run("certificate files", func(t *testing.T) {
		obs := newRequestClientCertServer(t)
		dir := t.TempDir()
		certPath := filepath.Join(dir, "client.crt")
		require.NoError(t, os.WriteFile(certPath, certPEM, 0o600))

		keyPath := filepath.Join(dir, "client.key")
		require.NoError(t, os.WriteFile(keyPath, keyPEM, 0o600))

		ctx := contextWithClientCert(obs.url, &api.AuthInfo{
			ClientCertificate: certPath,
			ClientKey:         keyPath,
			Impersonate:       "cluster-admin",
		})

		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
		req.Header.Set("Authorization", "bearer user-token")

		rec := httptest.NewRecorder()
		require.NoError(t, ctx.ProxyRequest(rec, req))
		require.Equal(t, http.StatusOK, rec.Code)
		obs.requireAuth(t, "bearer user-token", "", 0, "")
	})
}

// TestProxyRequestWithoutCallerTokenUsesStoredClientCert checks that a request
// with no caller token still presents the kubeconfig client certificate.
func TestProxyRequestWithoutCallerTokenUsesStoredClientCert(t *testing.T) {
	certPEM, keyPEM := selfSignedClientCertPEM(t)

	t.Run("inline certificate", func(t *testing.T) {
		obs := newRequestClientCertServer(t)
		ctx := contextWithClientCert(obs.url, &api.AuthInfo{
			ClientCertificateData: certPEM,
			ClientKeyData:         keyPEM,
		})

		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
		rec := httptest.NewRecorder()
		require.NoError(t, ctx.ProxyRequest(rec, req))
		require.Equal(t, http.StatusOK, rec.Code)
		obs.requireAuth(t, "", "", 1, "admin")
	})

	t.Run("certificate files", func(t *testing.T) {
		obs := newRequestClientCertServer(t)
		dir := t.TempDir()
		certPath := filepath.Join(dir, "client.crt")
		require.NoError(t, os.WriteFile(certPath, certPEM, 0o600))

		keyPath := filepath.Join(dir, "client.key")
		require.NoError(t, os.WriteFile(keyPath, keyPEM, 0o600))

		ctx := contextWithClientCert(obs.url, &api.AuthInfo{
			ClientCertificate: certPath,
			ClientKey:         keyPath,
		})

		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
		rec := httptest.NewRecorder()
		require.NoError(t, ctx.ProxyRequest(rec, req))
		require.Equal(t, http.StatusOK, rec.Code)
		obs.requireAuth(t, "", "", 1, "admin")
	})
}

// TestProxyRequestCallerBearerDoesNotReuseClientCertConnection checks both
// orders on one proxy. A stored-certificate connection must not be reused for
// a later caller token, and a token connection must not be reused when the
// next request has no caller token.
func TestProxyRequestCallerBearerDoesNotReuseClientCertConnection(t *testing.T) {
	certPEM, keyPEM := selfSignedClientCertPEM(t)

	t.Run("certificate first", func(t *testing.T) {
		obs := newRequestClientCertServer(t)
		ctx := contextWithClientCert(obs.url, &api.AuthInfo{
			ClientCertificateData: certPEM,
			ClientKeyData:         keyPEM,
			Impersonate:           "cluster-admin",
		})

		plain := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
		require.NoError(t, ctx.ProxyRequest(httptest.NewRecorder(), plain))
		obs.requireAuth(t, "", "cluster-admin", 1, "admin")

		withToken := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
		withToken.Header.Set("Authorization", "Bearer user-token")
		require.NoError(t, ctx.ProxyRequest(httptest.NewRecorder(), withToken))

		obs.mu.Lock()
		defer obs.mu.Unlock()

		assert.Equal(t, 2, obs.hits)
		assert.Equal(t, "Bearer user-token", obs.authorization)
		assert.Empty(t, obs.impersonate)
		assert.Zero(t, obs.peers)
	})

	t.Run("token first", func(t *testing.T) {
		obs := newRequestClientCertServer(t)
		ctx := contextWithClientCert(obs.url, &api.AuthInfo{
			ClientCertificateData: certPEM,
			ClientKeyData:         keyPEM,
		})

		withToken := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
		withToken.Header.Set("Authorization", "Bearer user-token")
		require.NoError(t, ctx.ProxyRequest(httptest.NewRecorder(), withToken))
		obs.requireAuth(t, "Bearer user-token", "", 0, "")

		plain := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
		require.NoError(t, ctx.ProxyRequest(httptest.NewRecorder(), plain))

		obs.mu.Lock()
		defer obs.mu.Unlock()

		assert.Equal(t, 2, obs.hits)
		assert.Empty(t, obs.authorization)
		assert.Equal(t, 1, obs.peers)
		assert.Equal(t, "admin", obs.peerCN)
	})
}

// TestClientSetWithTokenCallerBearerOmitsStoredClientCert checks that a
// clientset built with a caller token presents that token and no kubeconfig
// client certificate, token file, basic auth, or impersonation.
func TestClientSetWithTokenCallerBearerOmitsStoredClientCert(t *testing.T) {
	certPEM, keyPEM := selfSignedClientCertPEM(t)
	obs := newRequestClientCertServer(t)
	ctx := contextWithClientCert(obs.url, storedCredentialAuthInfo(t, certPEM, keyPEM))

	clientset, err := ctx.ClientSetWithToken("user-token")
	require.NoError(t, err)

	_, err = clientset.Discovery().RESTClient().Get().AbsPath("/version").DoRaw(t.Context())
	require.NoError(t, err)
	obs.requireAuth(t, "Bearer user-token", "", 0, "")
	assert.NotEmpty(t, ctx.AuthInfo.TokenFile)
	assert.Equal(t, "admin", ctx.AuthInfo.Username)
	assert.Equal(t, certPEM, ctx.AuthInfo.ClientCertificateData)
}

// TestClientSetWithTokenWithoutCallerTokenUsesStoredClientCert checks that an
// empty token still presents the kubeconfig client certificate.
func TestClientSetWithTokenWithoutCallerTokenUsesStoredClientCert(t *testing.T) {
	certPEM, keyPEM := selfSignedClientCertPEM(t)
	obs := newRequestClientCertServer(t)
	ctx := contextWithClientCert(obs.url, &api.AuthInfo{
		ClientCertificateData: certPEM,
		ClientKeyData:         keyPEM,
	})

	clientset, err := ctx.ClientSetWithToken("")
	require.NoError(t, err)

	_, err = clientset.Discovery().RESTClient().Get().AbsPath("/version").DoRaw(t.Context())
	require.NoError(t, err)
	obs.requireAuth(t, "", "", 1, "admin")
}
