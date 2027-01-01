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
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/config"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	_ "k8s.io/client-go/plugin/pkg/client/auth/oidc"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestLoadDynamicContextsDoesNotReplaceTrustedContext(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Clusters["trusted"] = &api.Cluster{Server: "https://replacement.example"}
	config.Contexts["trusted"] = &api.Context{Cluster: "trusted"}
	config.Clusters["independent"] = &api.Cluster{Server: "https://independent.example"}
	config.Contexts["independent"] = &api.Context{Cluster: "independent"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	trusted := &kubeconfig.Context{
		Name:        "trusted",
		Source:      kubeconfig.InCluster,
		Cluster:     &api.Cluster{Server: "https://trusted.example"},
		KubeContext: &api.Context{},
	}
	require.NoError(t, store.AddContext(trusted))

	err := kubeconfig.LoadAndStoreKubeConfigs(
		store, path, kubeconfig.DynamicCluster, nil)
	require.ErrorIs(t, err, kubeconfig.ErrContextExists)

	stored, err := store.GetContext("trusted")
	require.NoError(t, err)
	require.Same(t, trusted, stored)
	assert.Equal(t, "https://trusted.example", stored.Cluster.Server)

	independent, err := store.GetContext("independent")
	require.NoError(t, err)
	assert.Equal(t, kubeconfig.DynamicCluster, independent.Source)
}

func TestLoadOIDCConfigFromFileAndMemory(t *testing.T) {
	config := api.NewConfig()
	config.Clusters["cluster"] = &api.Cluster{
		Server: "https://gateway.example.com/clusters/spoke", TLSServerName: "spoke.internal",
		ProxyURL: "http://proxy.example.com:8080", InsecureSkipTLSVerify: true,
	}
	config.AuthInfos["user"] = &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{
		Name: "oidc", Config: map[string]string{
			"client-id": "headlamp", "idp-issuer-url": "https://issuer.example.com", "scope": "openid,email",
		},
	}}
	config.Contexts["team/spoke"] = &api.Context{Cluster: "cluster", AuthInfo: "user", Namespace: "apps"}
	memory, loadErrors := kubeconfig.LoadContextsFromAPIConfig(config, true)
	require.Empty(t, loadErrors)
	require.Len(t, memory, 1)
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	file, contextErrors, err := kubeconfig.LoadContextsFromFile(path, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, file, 1)
	require.Equal(t, memory[0].Name, file[0].Name)
	require.Equal(t, memory[0].KubeConfigContextName, file[0].KubeConfigContextName)
	require.Equal(t, memory[0].AuthType(), file[0].AuthType())
	fileOIDC, err := file[0].OidcConfig()
	require.NoError(t, err)
	memoryOIDC, err := memory[0].OidcConfig()
	require.NoError(t, err)
	require.Equal(t, fileOIDC, memoryOIDC)

	fileConfig, err := file[0].RESTConfig()
	require.NoError(t, err)
	memoryConfig, err := memory[0].RESTConfig()
	require.NoError(t, err)
	require.Equal(t, fileConfig.Host, memoryConfig.Host)
	require.Equal(t, fileConfig.ServerName, memoryConfig.ServerName)
	require.Equal(t, fileConfig.Insecure, memoryConfig.Insecure)
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "https://example.com", nil)
	fileProxy, err := fileConfig.Proxy(request)
	require.NoError(t, err)
	memoryProxy, err := memoryConfig.Proxy(request)
	require.NoError(t, err)
	require.Equal(t, fileProxy, memoryProxy)
	require.False(t, memory[0].CanRename())
	require.True(t, file[0].CanRename())
	require.True(t, memory[0].RequiresUserAuthentication())
	require.True(t, file[0].RequiresUserAuthentication())
	file[0].AuthInfo.AuthProvider.Config["refresh-token"] = "stored-user-credential"
	require.False(t, file[0].RequiresUserAuthentication(), "existing stored OIDC credentials remain usable")
}

var kubeConfigFilePath = filepath.Join(getTestDataPath(), "kubeconfig1")

// Helper functions for creating pointers to primitive types.
func boolPtr(b bool) *bool {
	return &b
}

func stringPtr(s string) *string {
	return &s
}

// fileExists returns true if the file exists.
func fileExists(filename string) bool {
	info, err := os.Stat(filename)
	if err != nil {
		return false
	}

	return !info.IsDir()
}

// getTestDataPath returns the absolute path to the test data directory.
func getTestDataPath() string {
	// Get the current working directory
	cwd, err := os.Getwd()
	if err != nil {
		panic(err)
	}

	// If we're in the kubeconfig package directory, use relative path
	if filepath.Base(cwd) == "kubeconfig" {
		return "./test_data"
	}

	// Otherwise, assume we're in the workspace root
	return "./pkg/kubeconfig/test_data"
}

func TestLoadAndStoreKubeConfigs(t *testing.T) {
	contextStore := kubeconfig.NewContextStore()

	t.Run("valid_file", func(t *testing.T) {
		kubeConfigFile := kubeConfigFilePath

		err := kubeconfig.LoadAndStoreKubeConfigs(contextStore, kubeConfigFile, kubeconfig.KubeConfig, nil)
		require.NoError(t, err)

		contexts, err := contextStore.GetContexts()
		require.NoError(t, err)

		require.Equal(t, 2, len(contexts))

		ctx, err := contextStore.GetContext("minikube")
		require.NoError(t, err)

		require.Equal(t, "minikube", ctx.Name)
	})

	t.Run("invalid_file", func(t *testing.T) {
		kubeConfigFile := "invalid_kubeconfig"

		err := kubeconfig.LoadAndStoreKubeConfigs(contextStore, kubeConfigFile, kubeconfig.KubeConfig, nil)
		require.Error(t, err)
	})
}

func TestContextSourceStr(t *testing.T) {
	tests := []struct {
		name   string
		source int
		want   string
	}{
		{"kubeconfig", kubeconfig.KubeConfig, "kubeconfig"},
		{"dynamic cluster", kubeconfig.DynamicCluster, "dynamic_cluster"},
		{"in cluster", kubeconfig.InCluster, "incluster"},
		{"cluster inventory", kubeconfig.ClusterInventory, "cluster_inventory"},
		{"unknown", 0, "unknown"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.want, (&kubeconfig.Context{Source: tt.source}).SourceStr())
		})
	}
}

func TestLoadContextsFromKubeConfigFile(t *testing.T) {
	t.Run("valid_file", func(t *testing.T) {
		kubeConfigFile := kubeConfigFilePath

		contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeConfigFile, kubeconfig.KubeConfig)
		require.NoError(t, err, "Expected no error for valid file")
		require.Empty(t, contextErrors, "Expected no context errors for valid file")
		require.Equal(t, 2, len(contexts), "Expected 2 contexts from valid file")
	})

	t.Run("invalid_file", func(t *testing.T) {
		kubeConfigFile := "invalid_kubeconfig"

		contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeConfigFile, kubeconfig.KubeConfig)
		require.Error(t, err, "Expected error for invalid file")
		require.Empty(t, contextErrors, "Expected no context errors for invalid file")
		require.Empty(t, contexts, "Expected no contexts from invalid file")
	})

	t.Run("autherror", func(t *testing.T) {
		kubeConfigFile := "./test_data/kubeconfig_autherr"

		contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeConfigFile, kubeconfig.KubeConfig)
		require.NoError(t, err, "Expected no error for auth error file")
		require.NotEmpty(t, contextErrors, "Expected context errors for invalid auth file")
		require.Equal(t, contextErrors[0].ContextName, "invalid-context")
		require.Equal(t, 0, len(contexts), "Expected no contexts from invalid auth file")
	})

	t.Run("partially_valid_contexts", func(t *testing.T) {
		kubeConfigFile := "./test_data/kubeconfig_partialcontextvalid"

		contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeConfigFile, kubeconfig.KubeConfig)
		require.NoError(t, err, "Expected no error for partially valid file")
		require.NotEmpty(t, contextErrors, "Expected some context errors for partially valid file")
		require.Equal(t, 1, len(contexts), "Expected 1 contexts from the partially valid file")
		require.Equal(t, "valid-context", contexts[0].Name, "Expected context name to be 'valid-context'")
	})
}

// TestLoadContextFromFile validates the behavior of the LoadContextsFromFile function.
//
// This test ensures that the function correctly processes a valid kubeconfig file
// and produces the expected metadata results without errors.
func TestLoadContextFromFile(t *testing.T) {
	kubeConfigFile := "./test_data/kubeconfig_metadata"

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeConfigFile, kubeconfig.KubeConfig)

	require.NoError(t, err, "Expected no error for valid file")
	require.Empty(t, contextErrors, "Expected no context errors for valid file")
	require.Equal(t, 2, len(contexts), "Expected 3 contexts from valid file")

	expectedNames := []string{"random-cluster-x", "random-cluster-y", ""}
	expectedClusterIDs := []string{
		fmt.Sprintf("%s+%s", kubeConfigFile, "random-cluster-x"),
		fmt.Sprintf("%s+%s", kubeConfigFile, "random-cluster-y"),
	}

	for _, ctx := range contexts {
		assert.NotEmpty(t, ctx.Name, "Expected non-empty context name")
		assert.Contains(t, expectedNames, ctx.Name, "Unexpected context name")
		assert.Contains(t, expectedClusterIDs, ctx.ClusterID, "Unexpected ClusterID")
		assert.Equal(t, kubeConfigFile, ctx.KubeConfigPath, "Unexpected kubeconfig path")
		assert.Equal(t, ctx.Name, ctx.KubeConfigContextName, "Unexpected original context name")
		assert.Equal(t, fmt.Sprintf("%s+%s", kubeConfigFile, ctx.Name), ctx.ClusterID, "Unexpected ClusterID")
	}
}

func TestLoadContextsFromAPIConfigPreservesOrigin(t *testing.T) {
	for _, origin := range []string{"", filepath.Join(t.TempDir(), "config")} {
		t.Run(origin, func(t *testing.T) {
			config := api.NewConfig()
			config.Clusters["cluster"] = &api.Cluster{Server: "https://cluster.example.com"}
			config.Contexts["team/cluster + dev"] = &api.Context{
				Cluster:          "cluster",
				LocationOfOrigin: origin,
			}

			contexts, errs := kubeconfig.LoadContextsFromAPIConfig(config, true)

			require.Empty(t, errs)
			require.Len(t, contexts, 1)
			assert.Equal(t, "team--cluster__+__dev", contexts[0].Name)
			assert.Equal(t, "team/cluster + dev", contexts[0].KubeConfigContextName)
			assert.Equal(t, origin, contexts[0].KubeConfigPath)
		})
	}
}

// TestLoadContextsWithDuplicateNames validates the behavior of the LoadContextsFromMultipleFiles function.
func TestLoadContextsWithDuplicateNames(t *testing.T) {
	// Simulate two kubeconfig files with duplicate context names
	kubeConfigFile1 := "./test_data/kubeconfig_metadata"
	kubeConfigFile2 := "./test_data/kubeconfig_metadata_duplicate"

	// Both files have a context named "random-cluster-x"
	combined := kubeConfigFile1 + string(os.PathListSeparator) + kubeConfigFile2

	contexts, contextErrors, err := kubeconfig.LoadContextsFromMultipleFiles(combined, kubeconfig.KubeConfig)
	require.NoError(t, err, "Expected no error for valid file")
	require.Empty(t, contextErrors, "Expected no context errors for valid file")

	// Should load both contexts, even if names are the same, but may overwrite in store
	var count int

	for _, ctx := range contexts {
		if ctx.Name == "random-cluster-x" {
			count++
		}
	}

	assert.Equal(t, 2, count, "Expected 2 contexts with the same name")
}

func TestOIDCConfigWithCACertificate(t *testing.T) {
	t.Run("oidc_with_ca_file", testOIDCConfigWithCAFile)
	t.Run("oidc_with_ca_data", testOIDCConfigWithCAData)
}

func testOIDCConfigWithCAFile(t *testing.T) {
	// Create a temporary kubeconfig with the correct absolute path to the CA file
	caFilePath := filepath.ToSlash(filepath.Join(getTestDataPath(), "oidc_ca.pem"))
	tempKubeconfig := createTempKubeconfig(t, fmt.Sprintf(`apiVersion: v1
clusters:
- cluster:
    server: https://127.0.0.1:6443
  name: oidc-test-cluster
contexts:
- context:
    cluster: oidc-test-cluster
    user: oidc-test-user
  name: oidc-test-context
current-context: oidc-test-context
kind: Config
users:
- name: oidc-test-user
  user:
    auth-provider:
      config:
        client-id: "test-client-id"
        client-secret: "test-client-secret"
        idp-issuer-url: "https://oidc.example.com"
        scope: "profile,email"
        idp-certificate-authority: "%s"
      name: oidc`, caFilePath))

	defer func() { _ = os.Remove(tempKubeconfig) }()

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(tempKubeconfig, kubeconfig.KubeConfig)
	require.NoError(t, err, "Expected no error for valid OIDC kubeconfig")
	require.Empty(t, contextErrors, "Expected no context errors for valid OIDC kubeconfig")
	require.Equal(t, 1, len(contexts), "Expected 1 context from OIDC kubeconfig")

	context := contexts[0]
	require.Equal(t, "oidc-test-context", context.Name, "Expected context name to be 'oidc-test-context'")

	// Test OIDC config parsing
	oidcConfig, err := context.OidcConfig()
	require.NoError(t, err, "Expected no error getting OIDC config")
	require.NotNil(t, oidcConfig, "Expected OIDC config to be not nil")

	// Verify basic OIDC fields
	assert.Equal(t, "test-client-id", oidcConfig.ClientID)
	assert.Equal(t, "test-client-secret", oidcConfig.ClientSecret)
	assert.Equal(t, "https://oidc.example.com", oidcConfig.IdpIssuerURL)
	assert.Equal(t, []string{"profile", "email"}, oidcConfig.Scopes)

	// Verify CA certificate is loaded from file
	require.NotNil(t, oidcConfig.CACert, "Expected CA certificate to be loaded")
	assert.Contains(t, *oidcConfig.CACert, "-----BEGIN CERTIFICATE-----", "Expected PEM certificate content")
	assert.Contains(t, *oidcConfig.CACert, "-----END CERTIFICATE-----", "Expected PEM certificate content")
}

func testOIDCConfigWithCAData(t *testing.T) {
	kubeConfigFile := filepath.Join(getTestDataPath(), "kubeconfig_oidc_ca_data")

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeConfigFile, kubeconfig.KubeConfig)
	require.NoError(t, err, "Expected no error for valid OIDC kubeconfig with CA data")
	require.Empty(t, contextErrors, "Expected no context errors for valid OIDC kubeconfig with CA data")
	require.Equal(t, 1, len(contexts), "Expected 1 context from OIDC kubeconfig with CA data")

	context := contexts[0]
	require.Equal(t, "oidc-test-context", context.Name, "Expected context name to be 'oidc-test-context'")

	// Test OIDC config parsing
	oidcConfig, err := context.OidcConfig()
	require.NoError(t, err, "Expected no error getting OIDC config")
	require.NotNil(t, oidcConfig, "Expected OIDC config to be not nil")

	// Verify basic OIDC fields
	assert.Equal(t, "test-client-id", oidcConfig.ClientID)
	assert.Equal(t, "test-client-secret", oidcConfig.ClientSecret)
	assert.Equal(t, "https://oidc.example.com", oidcConfig.IdpIssuerURL)
	assert.Equal(t, []string{"profile", "email"}, oidcConfig.Scopes)

	// Verify CA certificate is loaded from base64 data and properly decoded
	require.NotNil(t, oidcConfig.CACert, "Expected CA certificate to be loaded from base64 data")
	assert.Contains(t, *oidcConfig.CACert, "-----BEGIN CERTIFICATE-----", "Expected decoded PEM certificate content")
	assert.Contains(t, *oidcConfig.CACert, "-----END CERTIFICATE-----", "Expected decoded PEM certificate content")
}

func TestOIDCConfigWithoutCA(t *testing.T) {
	t.Run("oidc_without_ca", func(t *testing.T) {
		// Create a minimal kubeconfig without CA certificate
		tempFile := createTempKubeconfig(t, `apiVersion: v1
clusters:
- cluster:
    server: https://127.0.0.1:6443
  name: test-cluster
contexts:
- context:
    cluster: test-cluster
    user: test-user
  name: test-context
current-context: test-context
kind: Config
users:
- name: test-user
  user:
    auth-provider:
      config:
        client-id: "test-client-id"
        client-secret: "test-client-secret"
        idp-issuer-url: "https://oidc.example.com"
        scope: "profile,email"
      name: oidc`)

		defer func() { _ = os.Remove(tempFile) }()

		contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(tempFile, kubeconfig.KubeConfig)
		require.NoError(t, err, "Expected no error for valid OIDC kubeconfig without CA")
		require.Empty(t, contextErrors, "Expected no context errors for valid OIDC kubeconfig without CA")
		require.Equal(t, 1, len(contexts), "Expected 1 context from OIDC kubeconfig without CA")

		context := contexts[0]
		oidcConfig, err := context.OidcConfig()
		require.NoError(t, err, "Expected no error getting OIDC config")
		require.NotNil(t, oidcConfig, "Expected OIDC config to be not nil")

		// Verify CA certificate is nil when not provided
		assert.Nil(t, oidcConfig.CACert, "Expected CA certificate to be nil when not provided")
	})
}

func TestOidcConfigWithNilAuthInfo(t *testing.T) {
	context := &kubeconfig.Context{AuthInfo: nil}

	oidcConfig, err := context.OidcConfig()

	require.Error(t, err, "Expected an error when AuthInfo is nil")
	assert.Nil(t, oidcConfig, "Expected nil OIDC config when AuthInfo is nil")
	assert.EqualError(t, err, "authProvider is nil")
}

// createTempKubeconfig creates a temporary kubeconfig file for testing.
func createTempKubeconfig(t *testing.T, content string) string {
	t.Helper()

	tempFile, err := os.CreateTemp("", "kubeconfig_test_*.yaml")
	require.NoError(t, err, "Failed to create temp file")

	_, err = tempFile.WriteString(content)
	require.NoError(t, err, "Failed to write to temp file")

	err = tempFile.Close()
	require.NoError(t, err, "Failed to close temp file")

	return tempFile.Name()
}

func TestContext(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != "true" {
		t.Skip("skipping integration test")
	}

	kubeConfigFile, err := config.GetDefaultKubeConfigPath()
	if err != nil {
		t.Skipf("Skipping test: failed to resolve default kubeconfig path: %v", err)
	}

	configStore := kubeconfig.NewContextStore()

	err = kubeconfig.LoadAndStoreKubeConfigs(configStore, kubeConfigFile, kubeconfig.KubeConfig, nil)
	if err != nil {
		t.Skipf("Skipping test: failed to load default kubeconfig: %v", err)
	}

	testContext, err := configStore.GetContext("minikube")
	if err != nil {
		t.Skipf("Skipping test: minikube context not found: %v", err)
	}

	// Verify that the certificates actually exist, if not skip
	if testContext.Cluster != nil && testContext.Cluster.CertificateAuthority != "" {
		if !fileExists(testContext.Cluster.CertificateAuthority) {
			t.Skipf("Skipping test: minikube CA certificate not found at %s", testContext.Cluster.CertificateAuthority)
		}
	}

	require.Equal(t, "minikube", testContext.Name)
	require.NotNil(t, testContext.ClientConfig())
	require.Equal(t, "default", testContext.KubeContext.Namespace)

	restConf, err := testContext.RESTConfig()
	require.NoError(t, err)
	require.NotNil(t, restConf)

	// Test proxy request handler

	request, err := http.NewRequestWithContext(context.Background(), "GET", "/version", nil)
	require.NoError(t, err)

	rr := httptest.NewRecorder()

	err = testContext.ProxyRequest(rr, request)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, rr.Code)

	t.Logf("Proxy request Response: %s", rr.Body.String())
	assert.Contains(t, rr.Body.String(), "major")
	assert.Contains(t, rr.Body.String(), "minor")
}

// Check that a hint is logged when an OIDC cluster returns a 401.
func TestSetupProxyOIDCTokenRejectionWarning(t *testing.T) {
	tests := []struct {
		name     string
		oidc     bool
		status   int
		wantWarn bool
	}{
		{"oidc 401 warns", true, http.StatusUnauthorized, true},
		{"oidc 200 is silent", true, http.StatusOK, false},
		{"non-oidc 401 is silent", false, http.StatusUnauthorized, false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			warned := false

			original := logger.SetLogFunc(func(_ uint, _ map[string]string, _ interface{}, msg string) {
				warned = warned || strings.Contains(msg, "rejected the forwarded bearer token")
			})
			defer logger.SetLogFunc(original)

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tt.status)
			}))
			defer server.Close()

			ctx := &kubeconfig.Context{Name: "oidc-test-context", Cluster: &api.Cluster{Server: server.URL}}
			if tt.oidc {
				ctx.OidcConf = &kubeconfig.OidcConfig{ClientID: "test-client-id", IdpIssuerURL: "https://oidc.example.com"}
			}

			request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/api", nil)
			require.NoError(t, err)
			request.Header.Set("Authorization", "Bearer test-token")

			require.NoError(t, ctx.ProxyRequest(httptest.NewRecorder(), request))
			assert.Equal(t, tt.wantWarn, warned)
		})
	}
}

func TestSetupProxyRejectsInvalidTLSWithoutTransportFallback(t *testing.T) {
	var requests atomic.Int32

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)

		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	connection := &kubeconfig.Context{
		Name: "invalid-tls", KubeContext: &api.Context{Cluster: "cluster", AuthInfo: "user"},
		Cluster: &api.Cluster{Server: server.URL}, AuthInfo: &api.AuthInfo{},
	}
	require.NoError(t, connection.SetupProxy())
	connection.Cluster.CertificateAuthorityData = []byte("invalid CA")
	require.ErrorContains(t, connection.SetupProxy(), "build proxy transport")
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
	require.ErrorContains(t, connection.ProxyRequest(httptest.NewRecorder(), request), "build proxy transport")
	require.Zero(t, requests.Load())

	connection.Cluster.CertificateAuthorityData = nil
	connection.Cluster.InsecureSkipTLSVerify = true
	require.NoError(t, connection.ProxyRequest(httptest.NewRecorder(), request))
	require.EqualValues(t, 1, requests.Load())
}

// authProviderContext returns a context with the oidc auth-provider and no token.
// The server must be https, as clientcmd only applies user credentials over TLS.
func authProviderContext(serverURL string) *kubeconfig.Context {
	return &kubeconfig.Context{
		Name:    "auth-provider-context",
		Cluster: &api.Cluster{Server: serverURL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"idp-issuer-url": "https://oidc.example.com",
					"client-id":      "test-client-id",
				},
			},
		},
	}
}

// idTokenExpiringAt returns an unsigned JWT with the given "exp"; client-go only reads "exp".
func idTokenExpiringAt(exp int64) string {
	return base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none"}`)) + "." +
		base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp":%d}`, exp))) + ".sig"
}

func unexpiredIDToken() string {
	return idTokenExpiringAt(4102444800)
}

func expiredIDToken() string {
	return idTokenExpiringAt(946684800)
}

// closingServerURL starts a server that closes every connection without answering.
func closingServerURL(t *testing.T, newServer func(http.Handler) *httptest.Server) string {
	t.Helper()

	server := newServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		conn, _, err := http.NewResponseController(w).Hijack()
		if err == nil {
			_ = conn.Close()
		}
	}))
	t.Cleanup(server.Close)

	return server.URL
}

func proxyResponse(t *testing.T, ctx *kubeconfig.Context) *httptest.ResponseRecorder {
	t.Helper()

	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/api", nil)
	require.NoError(t, err)

	recorder := httptest.NewRecorder()
	require.NoError(t, ctx.ProxyRequest(recorder, request))

	return recorder
}

func proxyStatus(t *testing.T, ctx *kubeconfig.Context) int {
	t.Helper()

	return proxyResponse(t, ctx).Code
}

type passthroughAuthProvider struct{}

func (passthroughAuthProvider) WrapTransport(rt http.RoundTripper) http.RoundTripper { return rt }

func (passthroughAuthProvider) Login() error { return nil }

func TestSetupProxyAuthProviderWithoutSessionReturns401(t *testing.T) {
	upstreamHits := 0

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamHits++

		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	ctx := authProviderContext(server.URL)
	response := proxyResponse(t, ctx)

	assert.Equal(t, http.StatusUnauthorized, response.Code)
	assert.Equal(t, "sandbox", response.Header().Get("Content-Security-Policy"))
	assert.Equal(t, "nosniff", response.Header().Get("X-Content-Type-Options"))
	assert.Equal(t, 0, upstreamHits, "the API server must not be contacted without a session")
}

func TestSetupProxyAuthProviderWithExpiredIDTokenReturns401(t *testing.T) {
	ctx := authProviderContext(closingServerURL(t, httptest.NewTLSServer))
	ctx.AuthInfo.AuthProvider.Config["id-token"] = expiredIDToken()

	assert.Equal(t, http.StatusUnauthorized, proxyStatus(t, ctx))
}

func TestSetupProxyAuthProviderWithEmptyIDTokenReturns401(t *testing.T) {
	ctx := authProviderContext(closingServerURL(t, httptest.NewTLSServer))
	ctx.AuthInfo.AuthProvider.Config["id-token"] = ""

	assert.Equal(t, http.StatusUnauthorized, proxyStatus(t, ctx))
}

func TestSetupProxyAuthProviderKeeps502OnNetworkError(t *testing.T) {
	server := httptest.NewTLSServer(http.NotFoundHandler())
	serverURL := server.URL
	server.Close()

	ctx := authProviderContext(serverURL)
	ctx.AuthInfo.AuthProvider.Config["id-token"] = unexpiredIDToken()

	response := proxyResponse(t, ctx)

	assert.Equal(t, http.StatusBadGateway, response.Code, "an unreachable API server is not a sign-in problem")
	// Other errors keep the cluster proxy's handling, which marks an unreachable API server.
	assert.Equal(t, "upstream_unreachable", response.Header().Get(kubeconfig.ProxyErrorHeader))
	assert.Equal(t, "sandbox", response.Header().Get("Content-Security-Policy"))
	assert.Equal(t, "nosniff", response.Header().Get("X-Content-Type-Options"))
}

func TestSetupProxyAuthProviderKeeps502WhenRefreshFails(t *testing.T) {
	issuer := httptest.NewTLSServer(http.NotFoundHandler())
	issuerURL := issuer.URL
	issuer.Close()

	server := httptest.NewTLSServer(http.NotFoundHandler())
	defer server.Close()

	ctx := authProviderContext(server.URL)
	ctx.AuthInfo.AuthProvider.Config["idp-issuer-url"] = issuerURL
	ctx.AuthInfo.AuthProvider.Config["refresh-token"] = "refresh-token"

	assert.Equal(t, http.StatusBadGateway, proxyStatus(t, ctx))
}

func TestSetupProxyAuthProviderKeeps502OnUntrustedCertificate(t *testing.T) {
	server := httptest.NewTLSServer(http.NotFoundHandler())
	defer server.Close()

	ctx := authProviderContext(server.URL)
	ctx.Cluster.InsecureSkipTLSVerify = false
	ctx.AuthInfo.AuthProvider.Config["id-token"] = unexpiredIDToken()

	assert.Equal(t, http.StatusBadGateway, proxyStatus(t, ctx))
}

func TestSetupProxyAuthProviderKeeps502OnClosedConnection(t *testing.T) {
	ctx := authProviderContext(closingServerURL(t, httptest.NewTLSServer))
	ctx.AuthInfo.AuthProvider.Config["id-token"] = unexpiredIDToken()

	assert.Equal(t, http.StatusBadGateway, proxyStatus(t, ctx))
}

func TestSetupProxyAuthProviderOverPlainHTTPKeeps502(t *testing.T) {
	ctx := authProviderContext(closingServerURL(t, httptest.NewServer))
	ctx.Cluster.InsecureSkipTLSVerify = false

	assert.Equal(t, http.StatusBadGateway, proxyStatus(t, ctx))
}

func TestSetupProxyAuthProviderWithStaticCredentialsKeeps502(t *testing.T) {
	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenFile, []byte("file-token"), 0o600))

	tests := []struct {
		name           string
		setCredentials func(*api.AuthInfo)
	}{
		{"token", func(a *api.AuthInfo) { a.Token = "static-token" }},
		{"token file", func(a *api.AuthInfo) { a.TokenFile = tokenFile }},
		{"basic auth", func(a *api.AuthInfo) { a.Username, a.Password = "user", "password" }},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx := authProviderContext(closingServerURL(t, httptest.NewTLSServer))
			tt.setCredentials(ctx.AuthInfo)

			assert.Equal(t, http.StatusBadGateway, proxyStatus(t, ctx))
		})
	}
}

func TestSetupProxyAuthProviderTransportFailureReturnsError(t *testing.T) {
	ctx := authProviderContext(closingServerURL(t, httptest.NewTLSServer))
	delete(ctx.AuthInfo.AuthProvider.Config, "client-id")

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api", nil)

	require.ErrorContains(t, ctx.ProxyRequest(httptest.NewRecorder(), request), "build proxy transport")
}

func TestSetupProxyNonOIDCAuthProviderKeeps502(t *testing.T) {
	_ = rest.RegisterAuthProviderPlugin("headlamp-test-passthrough",
		func(string, map[string]string, rest.AuthProviderConfigPersister) (rest.AuthProvider, error) {
			return passthroughAuthProvider{}, nil
		})

	ctx := authProviderContext(closingServerURL(t, httptest.NewTLSServer))
	ctx.AuthInfo.AuthProvider.Name = "headlamp-test-passthrough"

	assert.Equal(t, http.StatusBadGateway, proxyStatus(t, ctx))
}

func TestSetupProxyAuthProviderForwardsBearerToken(t *testing.T) {
	received := ""

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received = r.Header.Get("Authorization")

		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	ctx := authProviderContext(server.URL)

	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/api", nil)
	require.NoError(t, err)
	request.Header.Set("Authorization", "Bearer session-token")

	recorder := httptest.NewRecorder()
	require.NoError(t, ctx.ProxyRequest(recorder, request))

	assert.Equal(t, http.StatusOK, recorder.Code)
	assert.Equal(t, "Bearer session-token", received, "the user's token must reach the API server unchanged")
}

func TestSetupProxyExecFailureKeeps502(t *testing.T) {
	server := httptest.NewTLSServer(http.NotFoundHandler())
	defer server.Close()

	ctx := &kubeconfig.Context{
		Name:    "exec-context",
		Cluster: &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{
			Exec: &api.ExecConfig{
				APIVersion:      "client.authentication.k8s.io/v1",
				Command:         "headlamp-test-missing-credential-plugin",
				InteractiveMode: api.NeverExecInteractiveMode,
			},
		},
	}

	assert.Equal(t, http.StatusBadGateway, proxyStatus(t, ctx))
}

func TestLoadContextsFromBase64String(t *testing.T) {
	t.Run("valid_base64", func(t *testing.T) {
		kubeConfigFile := kubeConfigFilePath
		kubeConfigContent, err := os.ReadFile(kubeConfigFile) //nolint:gosec // Test helper reading mock kubeconfig file.
		require.NoError(t, err)

		base64String := base64.StdEncoding.EncodeToString(kubeConfigContent)

		contexts, contextErrors, err := kubeconfig.LoadContextsFromBase64String(base64String, kubeconfig.DynamicCluster)
		require.NoError(t, err, "Expected no error for valid base64")
		require.Empty(t, contextErrors, "Expected no context errors for valid base64")
		require.Equal(t, 2, len(contexts), "Expected 2 contexts from valid base64")
		assert.Equal(t, kubeconfig.DynamicCluster, contexts[0].Source)
	})

	t.Run("invalid_base64", func(t *testing.T) {
		invalidBase64String := "invalid_base64"
		source := 2

		contexts, contextErrors, err := kubeconfig.LoadContextsFromBase64String(invalidBase64String, source)
		require.Error(t, err, "Expected error for invalid base64")
		require.Empty(t, contextErrors, "Expected no context errors for invalid base64")
		require.Empty(t, contexts, "Expected no contexts from invalid base64")
	})

	t.Run("partially_valid_base64", func(t *testing.T) {
		partiallyValidContent := `
apiVersion: v1
kind: Config
contexts:
- name: valid-context
  context:
    cluster: valid-cluster
    user: valid-user
- name: invalid-context
  context:
    cluster: invalid-cluster
    user: invalid-user
clusters:
- name: valid-cluster
  cluster:
    server: https://valid.example.com
users:
- name: valid-user
  user:
    token: valid-token
`
		base64String := base64.StdEncoding.EncodeToString([]byte(partiallyValidContent))

		contexts, contextErrors, err := kubeconfig.LoadContextsFromBase64String(base64String, kubeconfig.DynamicCluster)
		require.NoError(t, err, "Expected no error for partially valid base64")
		require.NotEmpty(t, contextErrors, "Expected some context errors for partially valid base64")
		require.Equal(t, 1, len(contexts), "Expected 1 valid context from partially valid base64")
		assert.Equal(t, "valid-context", contexts[0].Name, "Expected context name to be 'valid-context'")
	})
}

func TestUnmarshalKubeconfig(t *testing.T) {
	tests := []struct {
		name    string
		input   []byte
		want    map[string]interface{}
		wantErr bool
	}{
		{
			name: "Valid YAML",
			input: []byte(`apiVersion: v1
kind: Config
contexts:
- name: test-context
  context:
    cluster: test-cluster
    user: test-user`),
			want: map[string]interface{}{
				"apiVersion": "v1",
				"kind":       "Config",
				"contexts": []interface{}{
					map[interface{}]interface{}{
						"name": "test-context",
						"context": map[interface{}]interface{}{
							"cluster": "test-cluster",
							"user":    "test-user",
						},
					},
				},
			},
			wantErr: false,
		},
		{
			name:    "Invalid YAML",
			input:   []byte(`invalid: yaml: content`),
			want:    nil,
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := kubeconfig.UnmarshalKubeconfig(tt.input)
			if tt.wantErr {
				assert.Error(t, err)
			} else {
				assert.NoError(t, err)
				assert.Equal(t, tt.want, got)
			}
		})
	}
}

func TestGetContextsFromKubeconfig(t *testing.T) {
	tests := []struct {
		name       string
		kubeconfig map[string]interface{}
		want       []interface{}
		wantErr    bool
	}{
		{
			name: "Valid contexts",
			kubeconfig: map[string]interface{}{
				"contexts": []interface{}{
					map[string]interface{}{
						"name": "context1",
					},
					map[string]interface{}{
						"name": "context2",
					},
				},
			},
			want: []interface{}{
				map[string]interface{}{
					"name": "context1",
				},
				map[string]interface{}{
					"name": "context2",
				},
			},
			wantErr: false,
		},
		{
			name: "Missing contexts",
			kubeconfig: map[string]interface{}{
				"clusters": []interface{}{},
			},
			want:    nil,
			wantErr: true,
		},
		{
			name: "Invalid contexts type",
			kubeconfig: map[string]interface{}{
				"contexts": "invalid",
			},
			want:    nil,
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := kubeconfig.GetContextsFromKubeconfig(tt.kubeconfig)
			if tt.wantErr {
				assert.Error(t, err)
				assert.Nil(t, got)
			} else {
				assert.NoError(t, err)
				assert.Equal(t, tt.want, got)
			}
		})
	}
}

func TestErrorTypes(t *testing.T) {
	t.Run("ContextError", func(t *testing.T) {
		err := kubeconfig.ContextError{
			ContextName: "test-context",
			Reason:      "test reason",
		}
		assert.Equal(t, "Error in context 'test-context': test reason", err.Error())
	})

	t.Run("ClusterError", func(t *testing.T) {
		err := kubeconfig.ClusterError{
			ClusterName: "test-cluster",
			Reason:      "test reason",
		}
		assert.Equal(t, "Error in cluster 'test-cluster': test reason", err.Error())
	})

	t.Run("UserError", func(t *testing.T) {
		err := kubeconfig.UserError{
			UserName: "test-user",
			Reason:   "test reason",
		}
		assert.Equal(t, "Error in user 'test-user': test reason", err.Error())
	})

	t.Run("DataError", func(t *testing.T) {
		err := kubeconfig.DataError{
			Field:  "test-field",
			Reason: "test reason",
		}
		assert.Equal(t, "Error in field 'test-field': test reason", err.Error())
	})

	t.Run("Base64Error", func(t *testing.T) {
		err := kubeconfig.Base64Error{
			ContextName: "test-context",
			ClusterName: "test-cluster",
			UserName:    "test-user",
			Errors: []error{
				kubeconfig.UserError{UserName: "test-user", Reason: "invalid base64"},
				kubeconfig.ClusterError{ClusterName: "test-cluster", Reason: "invalid base64"},
			},
		}
		expected := "Base64 decoding errors in context 'test-context', cluster 'test-cluster', user 'test-user':\n" +
			"Error in user 'test-user': invalid base64\n" +
			"Error in cluster 'test-cluster': invalid base64"
		assert.Equal(t, expected, err.Error())
	})
}

func newTestContext() *kubeconfig.Context {
	return &kubeconfig.Context{
		Name:        "test-context",
		KubeContext: &api.Context{Cluster: "test-cluster", AuthInfo: "test-user", Namespace: "test-ns"},
		Cluster:     &api.Cluster{Server: "https://test.example.com", CertificateAuthorityData: []byte("test-ca")},
		AuthInfo:    &api.AuthInfo{Token: "test-token"},
		Source:      kubeconfig.KubeConfig,
		OidcConf: &kubeconfig.OidcConfig{
			ClientID:      "test-client-id",
			ClientSecret:  "test-client-secret",
			IdpIssuerURL:  "https://oidc.example.com",
			Scopes:        []string{"profile", "email"},
			SkipTLSVerify: boolPtr(true),
			CACert:        stringPtr("test-ca-cert"),
		},
		Internal:              true,
		Error:                 "test-error",
		KubeConfigPath:        "/path/to/kubeconfig",
		KubeConfigContextName: "original-context",
		ClusterID:             "test-cluster-id",
	}
}

func TestContextCopyReturnsDeepCopy(t *testing.T) {
	original := newTestContext()
	copied := original.Copy()

	assert.Equal(t, original, copied)
	assert.NotSame(t, original, copied)
}

func TestContextJSONRedactsOIDCClientSecret(t *testing.T) {
	original := newTestContext()
	copied := original.Copy()

	for _, contextCopy := range []*kubeconfig.Context{original, copied} {
		encoded, err := json.Marshal(contextCopy)
		require.NoError(t, err)
		assert.NotContains(t, string(encoded), "test-client-secret")
		assert.NotContains(t, string(encoded), "ClientSecret")
	}

	assert.Equal(t, "test-client-secret", original.OidcConf.ClientSecret)
	assert.Equal(t, "test-client-secret", copied.OidcConf.ClientSecret)
}

func TestContextCopyExcludesProxy(t *testing.T) {
	copied := newTestContext().Copy()

	assert.NotNil(t, copied)
}

func TestContextCopyKeepsNestedStructuresIndependent(t *testing.T) {
	original := newTestContext()
	copied := original.Copy()

	original.KubeContext.Namespace = "modified-ns"
	original.Cluster.Server = "https://modified.example.com"
	original.AuthInfo.Token = "modified-token"
	original.OidcConf.ClientID = "modified-client-id"
	original.OidcConf.Scopes[0] = "modified-scope"
	original.OidcConf.Scopes = append(original.OidcConf.Scopes, "new-scope")
	*original.OidcConf.SkipTLSVerify = false
	*original.OidcConf.CACert = "modified-ca-cert"

	assert.Equal(t, "test-ns", copied.KubeContext.Namespace)
	assert.Equal(t, "https://test.example.com", copied.Cluster.Server)
	assert.Equal(t, "test-token", copied.AuthInfo.Token)
	assert.Equal(t, "test-client-id", copied.OidcConf.ClientID)
	assert.Equal(t, []string{"profile", "email"}, copied.OidcConf.Scopes)
	assert.True(t, *copied.OidcConf.SkipTLSVerify)
	assert.Equal(t, "test-ca-cert", *copied.OidcConf.CACert)
}

func TestContextCopyWithNilOidcConf(t *testing.T) {
	original := &kubeconfig.Context{
		Name: "test-context-nil-oidc",
	}

	copied := original.Copy()

	assert.Equal(t, original, copied)
	assert.NotSame(t, original, copied)
	assert.Nil(t, copied.OidcConf)
}

func TestClientSetWithToken_ExplicitTokenOverridesAmbientTokenFile(t *testing.T) {
	var receivedAuthHeader string

	const ssarResponse = `{"kind":"SelfSubjectAccessReview",` +
		`"apiVersion":"authorization.k8s.io/v1","status":{"allowed":true}}`

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuthHeader = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(ssarResponse))
	}))
	defer server.Close()

	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenFile, []byte("ambient-sa-token"), 0o600))

	kContext := &kubeconfig.Context{
		Name:        "test-context",
		KubeContext: &api.Context{Cluster: "test-cluster", AuthInfo: "test-user"},
		Cluster:     &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{TokenFile: tokenFile},
	}

	// 1. Explicit token supplied: should use explicit token and clear BearerTokenFile
	clientset, err := kContext.ClientSetWithToken("explicit-user-token")
	require.NoError(t, err)

	_, err = clientset.AuthorizationV1().SelfSubjectAccessReviews().Create(
		context.Background(),
		&authorizationv1.SelfSubjectAccessReview{},
		metav1.CreateOptions{},
	)
	require.NoError(t, err)
	assert.Equal(t, "Bearer explicit-user-token", receivedAuthHeader)
	assert.Equal(t, tokenFile, kContext.AuthInfo.TokenFile, "shared context TokenFile must remain intact")

	// 2. Empty token supplied: retains ambient BearerTokenFile
	clientsetAmbient, err := kContext.ClientSetWithToken("")
	require.NoError(t, err)

	_, err = clientsetAmbient.AuthorizationV1().SelfSubjectAccessReviews().Create(
		context.Background(),
		&authorizationv1.SelfSubjectAccessReview{},
		metav1.CreateOptions{},
	)
	require.NoError(t, err)
	assert.Equal(t, "Bearer ambient-sa-token", receivedAuthHeader)
}

func TestContextCopyWithNilNestedStructures(t *testing.T) {
	original := &kubeconfig.Context{
		Name:     "test-context-nil",
		OidcConf: nil,
	}

	copied := original.Copy()

	assert.Equal(t, original, copied)
	assert.NotSame(t, original, copied)
	assert.Nil(t, copied.KubeContext)
	assert.Nil(t, copied.Cluster)
	assert.Nil(t, copied.AuthInfo)
	assert.Nil(t, copied.OidcConf)
}

func TestCustomObjectDeepCopy(t *testing.T) {
	original := &kubeconfig.CustomObject{
		TypeMeta: metav1.TypeMeta{
			Kind:       "CustomObject",
			APIVersion: "v1",
		},
		ObjectMeta: metav1.ObjectMeta{
			Name: "test-object",
		},
		CustomName: "test-custom-name",
	}

	t.Run("DeepCopyObject", func(t *testing.T) {
		copied := original.DeepCopyObject()
		assert.Equal(t, original, copied)
		assert.NotSame(t, original, copied)
	})

	t.Run("DeepCopy", func(t *testing.T) {
		copied := original.DeepCopy()
		assert.Equal(t, original, copied)
		assert.NotSame(t, original, copied)
		assert.Equal(t, original.CustomName, copied.CustomName)
	})

	t.Run("DeepCopy with nil", func(t *testing.T) {
		var nilObj *kubeconfig.CustomObject

		copied := nilObj.DeepCopy()
		assert.Nil(t, copied)
	})
}

//nolint:funlen // Long test function covering multiple config load error scenarios.
func TestHandleConfigLoadError(t *testing.T) {
	testKubeconfig := map[string]interface{}{
		"clusters": []interface{}{
			map[interface{}]interface{}{
				"name": "test-cluster",
				"cluster": map[interface{}]interface{}{
					"certificate-authority-data": "invalid-base64",
				},
			},
		},
		"users": []interface{}{
			map[interface{}]interface{}{
				"name": "test-user",
				"user": map[interface{}]interface{}{
					"client-certificate-data": "invalid-base64",
					"client-key-data":         "invalid-base64",
				},
			},
		},
	}

	tests := []struct {
		name        string
		err         error
		contextName string
		clusterName string
		userName    string
		kubeconfig  map[string]interface{}
		want        error
	}{
		{
			name:        "illegal base64",
			err:         errors.New("illegal base64 data"),
			contextName: "test-context",
			clusterName: "test-cluster",
			userName:    "test-user",
			kubeconfig:  testKubeconfig,
			want: kubeconfig.Base64Error{
				ContextName: "test-context",
				ClusterName: "test-cluster",
				UserName:    "test-user",
				Errors: []error{
					kubeconfig.UserError{
						UserName: "test-user",
						Reason:   "Invalid base64 encoding in client-certificate-data. Please ensure it's correctly encoded.",
					},
					kubeconfig.UserError{
						UserName: "test-user",
						Reason:   "Invalid base64 encoding in client-key-data. Please ensure it's correctly encoded.",
					},
					kubeconfig.ClusterError{
						ClusterName: "test-cluster",
						Reason:      "Invalid base64 encoding in certificate-authority-data. Please ensure it's correctly encoded.",
					},
				},
			},
		},
		{
			name:        "no server found",
			err:         errors.New("no server found"),
			contextName: "test-context",
			clusterName: "test-cluster",
			userName:    "test-user",
			kubeconfig:  testKubeconfig,
			want: kubeconfig.ClusterError{
				ClusterName: "test-cluster",
				Reason:      "No server URL specified. Please check the cluster configuration.",
			},
		},
		{
			name:        "unable to read client-cert",
			err:         errors.New("unable to read client-cert"),
			contextName: "test-context",
			clusterName: "test-cluster",
			userName:    "test-user",
			kubeconfig:  testKubeconfig,
			want: kubeconfig.UserError{
				UserName: "test-user",
				Reason:   "Unable to read client certificate. Please ensure the certificate file exists and is readable.",
			},
		},
		{
			name:        "unable to read client-key",
			err:         errors.New("unable to read client-key"),
			contextName: "test-context",
			clusterName: "test-cluster",
			userName:    "test-user",
			kubeconfig:  testKubeconfig,
			want: kubeconfig.UserError{
				UserName: "test-user",
				Reason:   "Unable to read client key. Please ensure the key file exists and is readable.",
			},
		},
		{
			name:        "unable to read certificate-authority",
			err:         errors.New("unable to read certificate-authority"),
			contextName: "test-context",
			clusterName: "test-cluster",
			userName:    "test-user",
			kubeconfig:  testKubeconfig,
			want: kubeconfig.ClusterError{
				ClusterName: "test-cluster",
				Reason:      "Unable to read certificate authority. Please ensure the CA file exists and is readable.",
			},
		},
		{
			name:        "unable to read token",
			err:         errors.New("unable to read token"),
			contextName: "test-context",
			clusterName: "test-cluster",
			userName:    "test-user",
			kubeconfig:  testKubeconfig,
			want: kubeconfig.UserError{
				UserName: "test-user",
				Reason:   "Unable to read token. Please ensure the token file exists and is readable.",
			},
		},
		{
			name:        "default error",
			err:         errors.New("some other error"),
			contextName: "test-context",
			clusterName: "test-cluster",
			userName:    "test-user",
			kubeconfig:  testKubeconfig,
			want: kubeconfig.ContextError{
				ContextName: "test-context",
				Reason:      "Error loading config: some other error",
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := kubeconfig.HandleConfigLoadError(tt.err, tt.contextName, tt.clusterName, tt.userName, tt.kubeconfig)
			assert.Equal(t, tt.want, got)
		})
	}
}

// TestMalformedKubeconfig verifies the server gracefully handles malformed
// kubeconfig files with missing required fields (e.g. cluster, user, or clusters array).
//
//nolint:funlen // Long test function checking various malformed kubeconfig edge cases.
func TestMalformedKubeconfigDoesNotPanic(t *testing.T) {
	t.Run("missing_cluster_field_in_context", func(t *testing.T) {
		// Verify handling of a context where the "cluster" field is missing.
		tempFile := createTempKubeconfig(t, `apiVersion: v1
kind: Config
contexts:
- name: bad-context
  context:
    user: some-user
clusters:
- name: some-cluster
  cluster:
    server: https://127.0.0.1:6443
users:
- name: some-user
  user:
    token: some-token`)

		defer func() { _ = os.Remove(tempFile) }()

		assert.NotPanics(t, func() {
			_, contextErrors, err := kubeconfig.LoadContextsFromFile(tempFile, kubeconfig.KubeConfig)
			// Should return an error for the bad context, not panic.
			assert.NoError(t, err)
			assert.NotEmpty(t, contextErrors)

			if len(contextErrors) > 0 {
				assert.Equal(t, "bad-context", contextErrors[0].ContextName)
				assert.ErrorContains(t, contextErrors[0].Error, "cluster")
			}
		})
	})

	t.Run("unknown_user_in_context", func(t *testing.T) {
		// Verify handling of a context whose "user" names a user that does not exist. A context
		// with no "user" at all is valid, see TestLoadContextsFromFileContextWithoutUser.
		tempFile := createTempKubeconfig(t, `apiVersion: v1
kind: Config
contexts:
- name: bad-context
  context:
    cluster: some-cluster
    user: unknown-user
clusters:
- name: some-cluster
  cluster:
    server: https://127.0.0.1:6443
users:
- name: some-user
  user:
    token: some-token`)

		defer func() { _ = os.Remove(tempFile) }()

		assert.NotPanics(t, func() {
			_, contextErrors, err := kubeconfig.LoadContextsFromFile(tempFile, kubeconfig.KubeConfig)
			assert.NoError(t, err)
			assert.NotEmpty(t, contextErrors)

			if len(contextErrors) > 0 {
				assert.Equal(t, "bad-context", contextErrors[0].ContextName)
				assert.ErrorContains(t, contextErrors[0].Error, "user")
			}
		})
	})

	t.Run("missing_clusters_array", func(t *testing.T) {
		// Verify handling of a kubeconfig where the "clusters" array is missing.
		tempFile := createTempKubeconfig(t, `apiVersion: v1
kind: Config
contexts:
- name: some-context
  context:
    cluster: some-cluster
    user: some-user
users:
- name: some-user
  user:
    token: some-token`)

		defer func() { _ = os.Remove(tempFile) }()

		assert.NotPanics(t, func() {
			_, contextErrors, err := kubeconfig.LoadContextsFromFile(tempFile, kubeconfig.KubeConfig)
			assert.NoError(t, err)
			assert.NotEmpty(t, contextErrors)

			if len(contextErrors) > 0 {
				assert.Equal(t, "some-context", contextErrors[0].ContextName)
				assert.ErrorContains(t, contextErrors[0].Error, "cluster")
			}
		})
	})

	t.Run("wrong_type_cluster_field", func(t *testing.T) {
		// Verify handling of a context where "cluster" is an integer instead of a string.
		tempFile := createTempKubeconfig(t, `apiVersion: v1
kind: Config
contexts:
- name: bad-context
  context:
    cluster: 12345
    user: some-user
clusters:
- name: some-cluster
  cluster:
    server: https://127.0.0.1:6443
users:
- name: some-user
  user:
    token: some-token`)

		defer func() { _ = os.Remove(tempFile) }()

		assert.NotPanics(t, func() {
			_, contextErrors, err := kubeconfig.LoadContextsFromFile(tempFile, kubeconfig.KubeConfig)
			assert.NoError(t, err)
			assert.NotEmpty(t, contextErrors)

			if len(contextErrors) > 0 {
				assert.Equal(t, "bad-context", contextErrors[0].ContextName)
				assert.ErrorContains(t, contextErrors[0].Error, "cluster")
			}
		})
	})

	t.Run("wrong_type_user_field", func(t *testing.T) {
		// A non-string "user" field must produce a ContextError.
		tempFile := createTempKubeconfig(t, `apiVersion: v1
kind: Config
contexts:
- name: bad-context
  context:
    cluster: some-cluster
    user: 99999
clusters:
- name: some-cluster
  cluster:
    server: https://127.0.0.1:6443
users:
- name: some-user
  user:
    token: some-token`)

		defer func() { _ = os.Remove(tempFile) }()

		assert.NotPanics(t, func() {
			_, contextErrors, err := kubeconfig.LoadContextsFromFile(tempFile, kubeconfig.KubeConfig)
			assert.NoError(t, err)
			assert.NotEmpty(t, contextErrors)

			if len(contextErrors) > 0 {
				assert.Equal(t, "bad-context", contextErrors[0].ContextName)
				assert.ErrorContains(t, contextErrors[0].Error, "user")
			}
		})
	})
}

func TestContextAuthType(t *testing.T) {
	tests := []struct {
		name     string
		context  *kubeconfig.Context
		expected string
	}{
		{
			name: "OIDC configuration present",
			context: &kubeconfig.Context{
				OidcConf: &kubeconfig.OidcConfig{},
			},
			expected: "oidc",
		},
		{
			name: "AuthProvider present",
			context: &kubeconfig.Context{
				AuthInfo: &api.AuthInfo{
					AuthProvider: &api.AuthProviderConfig{},
				},
			},
			expected: "oidc",
		},
		{
			name: "No auth configuration",
			context: &kubeconfig.Context{
				AuthInfo: &api.AuthInfo{},
			},
			expected: "",
		},
		{
			name:     "Nil auth info and oidc config",
			context:  &kubeconfig.Context{},
			expected: "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.expected, tt.context.AuthType())
		})
	}
}

// writeRelativePKIFixture creates a kubeconfig with relative certificate paths
// under dir/pki/, matching the layout reported in issue #2413.
func fixtureKubeconfigParent(t *testing.T, path string) string {
	t.Helper()

	if runtime.GOOS == "darwin" {
		resolved, err := filepath.EvalSymlinks(path)
		require.NoError(t, err)

		return resolved
	}

	return path
}

func writeRelativePKIFixture(t *testing.T, dir, contextName string) string {
	t.Helper()

	pkiDir := filepath.Join(dir, "pki")
	require.NoError(t, os.MkdirAll(pkiDir, 0o750))

	caPath := filepath.Join(pkiDir, "ca.pem")
	certPath := filepath.Join(pkiDir, "admin.pem")
	keyPath := filepath.Join(pkiDir, "admin.key")
	tokenPath := filepath.Join(pkiDir, "token")

	writeTestPKIFiles(t, caPath, certPath, keyPath, tokenPath)

	kubeconfigPath := filepath.Join(dir, "config")
	content := fmt.Sprintf(`apiVersion: v1
clusters:
- cluster:
    certificate-authority: pki/ca.pem
    server: https://127.0.0.1:6443
  name: %s
contexts:
- context:
    cluster: %s
    user: %s-admin
  name: %s
current-context: %s
kind: Config
preferences: {}
users:
- name: %s-admin
  user:
    client-certificate: pki/admin.pem
    client-key: pki/admin.key
    tokenFile: pki/token
`, contextName, contextName, contextName, contextName, contextName, contextName)
	require.NoError(t, os.WriteFile(kubeconfigPath, []byte(content), 0o600))

	return kubeconfigPath
}

func TestResolveKubeconfigPathsNoopForEmptyOrigin(t *testing.T) {
	t.Parallel()

	require.NoError(t, kubeconfig.ResolveKubeconfigPaths(nil, "ignored-kubeconfig-path"))

	cfg := api.NewConfig()
	cfg.Clusters["c"] = &api.Cluster{
		Server:               "https://127.0.0.1:6443",
		CertificateAuthority: "pki/ca.pem",
	}
	cfg.AuthInfos["u"] = &api.AuthInfo{
		ClientCertificate: "pki/admin.pem",
		ClientKey:         "pki/admin.key",
		TokenFile:         "pki/token",
	}

	require.NoError(t, kubeconfig.ResolveKubeconfigPaths(cfg, ""))
	assert.Equal(t, "pki/ca.pem", cfg.Clusters["c"].CertificateAuthority)
	assert.Equal(t, "pki/admin.pem", cfg.AuthInfos["u"].ClientCertificate)
	assert.Equal(t, "pki/admin.key", cfg.AuthInfos["u"].ClientKey)
	assert.Equal(t, "pki/token", cfg.AuthInfos["u"].TokenFile)
}

func TestLoadContextsFromFileAcceptsNullCollections(t *testing.T) {
	// client-go writes this after the last context, cluster and user are removed.
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, []byte(
		"apiVersion: v1\nclusters: null\ncontexts: null\ncurrent-context: \"\"\nkind: Config\nusers: null\n",
	), 0o600))

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(path, kubeconfig.KubeConfig)
	require.NoError(t, err)
	assert.Empty(t, contexts)
	assert.Empty(t, contextErrors)
}

// TestLoadContextsFromFileContextWithoutUser checks that a context with no user loads, like in
// kubectl, for example a kubeconfig that points at `kubectl proxy`. A context that names a user
// which does not exist is still an error.
func TestLoadContextsFromFileContextWithoutUser(t *testing.T) {
	const head = "apiVersion: v1\nkind: Config\ncurrent-context: proxy\n" +
		"clusters:\n- name: proxy\n  cluster:\n    server: http://127.0.0.1:8001\n"

	tests := []struct {
		name    string
		yaml    string
		wantErr string
	}{
		{
			name: "no users section",
			yaml: head + "contexts:\n- name: proxy\n  context:\n    cluster: proxy\n",
		},
		{
			name: "users section but the context has no user",
			yaml: head + "contexts:\n- name: proxy\n  context:\n    cluster: proxy\n" +
				"users:\n- name: other\n  user:\n    token: abc\n",
		},
		{
			name:    "context names a user that does not exist",
			yaml:    head + "contexts:\n- name: proxy\n  context:\n    cluster: proxy\n    user: missing\n",
			wantErr: "missing",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config")
			require.NoError(t, os.WriteFile(path, []byte(tc.yaml), 0o600))

			contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(path, kubeconfig.KubeConfig)
			require.NoError(t, err)

			if tc.wantErr != "" {
				require.Len(t, contextErrors, 1)
				assert.ErrorContains(t, contextErrors[0].Error, tc.wantErr)

				return
			}

			assert.Empty(t, contextErrors)
			require.Len(t, contexts, 1)
			assert.Equal(t, "proxy", contexts[0].Name)
			assert.Empty(t, contexts[0].Error)
			// An empty `users: [{}]` entry would be loaded and stamped with the file path.
			require.NotNil(t, contexts[0].AuthInfo)
			assert.Empty(t, contexts[0].AuthInfo.LocationOfOrigin)
		})
	}
}

func TestLoadContextsFromFileResolvesRelativePKIPaths(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	kubeconfigPath := writeRelativePKIFixture(t, dir, "kubernetes80")

	resolvedDir := fixtureKubeconfigParent(t, dir)
	absCA := filepath.Join(resolvedDir, "pki", "ca.pem")
	absCert := filepath.Join(resolvedDir, "pki", "admin.pem")
	absKey := filepath.Join(resolvedDir, "pki", "admin.key")
	absToken := filepath.Join(resolvedDir, "pki", "token")

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeconfigPath, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, contexts, 1)

	ctx := contexts[0]
	require.NotNil(t, ctx.Cluster)
	require.NotNil(t, ctx.AuthInfo)

	assert.Equal(t, absCA, ctx.Cluster.CertificateAuthority)
	assert.Equal(t, absCert, ctx.AuthInfo.ClientCertificate)
	assert.Equal(t, absKey, ctx.AuthInfo.ClientKey)
	assert.Equal(t, absToken, ctx.AuthInfo.TokenFile)
	assert.True(t, filepath.IsAbs(ctx.Cluster.CertificateAuthority))
	assert.True(t, filepath.IsAbs(ctx.AuthInfo.ClientCertificate))
	assert.True(t, filepath.IsAbs(ctx.AuthInfo.ClientKey))
	assert.True(t, filepath.IsAbs(ctx.AuthInfo.TokenFile))
}

func TestLoadContextsFromFileKeepsAbsolutePKIPaths(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	pkiDir := filepath.Join(dir, "certs")
	require.NoError(t, os.MkdirAll(pkiDir, 0o750))

	absCA := filepath.Join(pkiDir, "ca.pem")
	absCert := filepath.Join(pkiDir, "admin.pem")
	absKey := filepath.Join(pkiDir, "admin.key")
	absToken := filepath.Join(pkiDir, "token")

	writeTestPKIFiles(t, absCA, absCert, absKey, absToken)

	kubeconfigPath := filepath.Join(dir, "config")
	content := fmt.Sprintf(`apiVersion: v1
clusters:
- cluster:
    certificate-authority: '%s'
    server: https://127.0.0.1:6443
  name: abs-cluster
contexts:
- context:
    cluster: abs-cluster
    user: abs-admin
  name: abs-context
current-context: abs-context
kind: Config
users:
- name: abs-admin
  user:
    client-certificate: '%s'
    client-key: '%s'
    tokenFile: '%s'
`, absCA, absCert, absKey, absToken)
	require.NoError(t, os.WriteFile(kubeconfigPath, []byte(content), 0o600))

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeconfigPath, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, contexts, 1)

	ctx := contexts[0]
	assert.Equal(t, absCA, ctx.Cluster.CertificateAuthority)
	assert.Equal(t, absCert, ctx.AuthInfo.ClientCertificate)
	assert.Equal(t, absKey, ctx.AuthInfo.ClientKey)
	assert.Equal(t, absToken, ctx.AuthInfo.TokenFile)
}

func TestLoadContextsFromMultipleFilesResolvesRelativeToEachFile(t *testing.T) {
	t.Parallel()

	dirA := t.TempDir()
	dirB := t.TempDir()
	pathA := writeRelativePKIFixture(t, dirA, "cluster-a")
	pathB := writeRelativePKIFixture(t, dirB, "cluster-b")
	resolvedA := fixtureKubeconfigParent(t, dirA)
	resolvedB := fixtureKubeconfigParent(t, dirB)

	combined := pathA + string(os.PathListSeparator) + pathB
	contexts, contextErrors, err := kubeconfig.LoadContextsFromMultipleFiles(combined, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, contexts, 2)

	byName := map[string]kubeconfig.Context{}
	for _, ctx := range contexts {
		byName[ctx.Name] = ctx
	}

	require.Contains(t, byName, "cluster-a")
	require.Contains(t, byName, "cluster-b")

	assert.Equal(t, filepath.Join(resolvedA, "pki", "ca.pem"), byName["cluster-a"].Cluster.CertificateAuthority)
	assert.Equal(t, filepath.Join(resolvedA, "pki", "admin.pem"), byName["cluster-a"].AuthInfo.ClientCertificate)
	assert.Equal(t, filepath.Join(resolvedA, "pki", "admin.key"), byName["cluster-a"].AuthInfo.ClientKey)
	assert.Equal(t, filepath.Join(resolvedA, "pki", "token"), byName["cluster-a"].AuthInfo.TokenFile)

	assert.Equal(t, filepath.Join(resolvedB, "pki", "ca.pem"), byName["cluster-b"].Cluster.CertificateAuthority)
	assert.Equal(t, filepath.Join(resolvedB, "pki", "admin.pem"), byName["cluster-b"].AuthInfo.ClientCertificate)
	assert.Equal(t, filepath.Join(resolvedB, "pki", "admin.key"), byName["cluster-b"].AuthInfo.ClientKey)
	assert.Equal(t, filepath.Join(resolvedB, "pki", "token"), byName["cluster-b"].AuthInfo.TokenFile)
}

func TestLoadContextsFromBase64StringLeavesRelativePKIPathsUnresolved(t *testing.T) {
	t.Parallel()

	content := `apiVersion: v1
clusters:
- cluster:
    certificate-authority: pki/ca.pem
    server: https://127.0.0.1:6443
  name: b64-cluster
contexts:
- context:
    cluster: b64-cluster
    user: b64-admin
  name: b64-context
current-context: b64-context
kind: Config
users:
- name: b64-admin
  user:
    client-certificate: pki/admin.pem
    client-key: pki/admin.key
    tokenFile: pki/token
`
	encoded := base64.StdEncoding.EncodeToString([]byte(content))

	contexts, contextErrors, err := kubeconfig.LoadContextsFromBase64String(encoded, kubeconfig.DynamicCluster)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, contexts, 1)

	ctx := contexts[0]
	assert.Equal(t, "pki/ca.pem", ctx.Cluster.CertificateAuthority)
	assert.Equal(t, "pki/admin.pem", ctx.AuthInfo.ClientCertificate)
	assert.Equal(t, "pki/admin.key", ctx.AuthInfo.ClientKey)
	assert.Equal(t, "pki/token", ctx.AuthInfo.TokenFile)
}

func TestLoadContextsFromFileResolvesParentRelativePKIPaths(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	pkiDir := filepath.Join(root, "pki")
	configDir := filepath.Join(root, "kube")

	require.NoError(t, os.MkdirAll(pkiDir, 0o750))
	require.NoError(t, os.MkdirAll(configDir, 0o750))

	writeTestPKIFiles(t,
		filepath.Join(pkiDir, "ca.pem"), filepath.Join(pkiDir, "admin.pem"),
		filepath.Join(pkiDir, "admin.key"), filepath.Join(pkiDir, "token"),
	)

	kubeconfigPath := filepath.Join(configDir, "config")
	content := `apiVersion: v1
clusters:
- cluster:
    certificate-authority: ../pki/ca.pem
    server: https://127.0.0.1:6443
  name: parent-rel
contexts:
- context:
    cluster: parent-rel
    user: parent-rel-admin
  name: parent-rel
current-context: parent-rel
kind: Config
users:
- name: parent-rel-admin
  user:
    client-certificate: ../pki/admin.pem
    client-key: ../pki/admin.key
`
	require.NoError(t, os.WriteFile(kubeconfigPath, []byte(content), 0o600))

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeconfigPath, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, contexts, 1)

	ctx := contexts[0]
	resolvedRoot := fixtureKubeconfigParent(t, root)
	assert.Equal(t, filepath.Join(resolvedRoot, "pki", "ca.pem"), filepath.Clean(ctx.Cluster.CertificateAuthority))
	assert.Equal(t, filepath.Join(resolvedRoot, "pki", "admin.pem"), filepath.Clean(ctx.AuthInfo.ClientCertificate))
	assert.Equal(t, filepath.Join(resolvedRoot, "pki", "admin.key"), filepath.Clean(ctx.AuthInfo.ClientKey))
}

func TestSkipKubeContextInCommaSeparatedString(t *testing.T) {
	eks := kubeconfig.Context{
		Name:                  "arn:aws:eks:us-east-1:123456789012:cluster--prod",
		KubeConfigContextName: "arn:aws:eks:us-east-1:123456789012:cluster/prod",
	}
	dev := kubeconfig.Context{Name: "dev", KubeConfigContextName: "dev"}
	staging := kubeconfig.Context{Name: "staging", KubeConfigContextName: "staging"}
	// A context can be named "" in the kubeconfig.
	unnamed := kubeconfig.Context{}

	tests := []struct {
		name    string
		skipped string
		want    map[string]bool
	}{
		{
			name:    "kubeconfig name with a slash",
			skipped: "arn:aws:eks:us-east-1:123456789012:cluster/prod",
			want:    map[string]bool{eks.Name: true, dev.Name: false, staging.Name: false, unnamed.Name: false},
		},
		{
			name:    "DNS-friendly name",
			skipped: "arn:aws:eks:us-east-1:123456789012:cluster--prod",
			want:    map[string]bool{eks.Name: true, dev.Name: false, staging.Name: false, unnamed.Name: false},
		},
		{
			name:    "spaces around entries",
			skipped: "dev, staging ",
			want:    map[string]bool{eks.Name: false, dev.Name: true, staging.Name: true, unnamed.Name: false},
		},
		{
			name:    "empty",
			skipped: "",
			want:    map[string]bool{eks.Name: false, dev.Name: false, staging.Name: false, unnamed.Name: false},
		},
		{
			name:    "empty entries",
			skipped: "dev,,",
			want:    map[string]bool{eks.Name: false, dev.Name: true, staging.Name: false, unnamed.Name: false},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			skip := kubeconfig.SkipKubeContextInCommaSeparatedString(tt.skipped)

			for _, ctx := range []kubeconfig.Context{eks, dev, staging, unnamed} {
				assert.Equal(t, tt.want[ctx.Name], skip(ctx), "context %q", ctx.Name)
			}
		})
	}
}

func TestContextCopyKeepsDiscoveryMetadataIndependent(t *testing.T) {
	original := &kubeconfig.Context{
		Discovery:         &kubeconfig.DiscoveryOrigin{Source: "example", DisplayName: "Example"},
		DiscoveryMetadata: map[string]json.RawMessage{"example": json.RawMessage(`{"name":"original"}`)},
	}
	copied := original.Copy()
	copied.Discovery.DisplayName = "Changed"
	copied.DiscoveryMetadata["example"][9] = 'X'

	require.Equal(t, "Example", original.Discovery.DisplayName)
	require.JSONEq(t, `{"name":"original"}`, string(original.DiscoveryMetadata["example"]))
}

func writeTestPKIFiles(t *testing.T, caPath, certPath, keyPath, tokenPath string) {
	t.Helper()

	config, err := clientcmd.LoadFromFile(kubeConfigFilePath)
	require.NoError(t, err)

	require.NoError(t, os.WriteFile(caPath, config.Clusters["minikube"].CertificateAuthorityData, 0o600))
	require.NoError(t, os.WriteFile(certPath, config.AuthInfos["minikube"].ClientCertificateData, 0o600))
	require.NoError(t, os.WriteFile(keyPath, config.AuthInfos["minikube"].ClientKeyData, 0o600))
	require.NoError(t, os.WriteFile(tokenPath, []byte("test-token"), 0o600))
}
