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
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestSharedDynamicKubeconfigRejectsProcessBackedAuthentication(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "exec-ran")
	executable, err := os.Executable()
	require.NoError(t, err)

	config := dynamicTestKubeconfig()
	config.AuthInfos["user"].Exec = &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1",
		Command:         executable,
		Args:            []string{"-test.run=TestDynamicKubeconfigExecHelper"},
		InteractiveMode: api.NeverExecInteractiveMode,
		Env: []api.ExecEnvVar{
			{Name: "HEADLAMP_DYNAMIC_EXEC_MARKER", Value: marker},
		},
	}

	assertDynamicKubeconfigRejected(t, config, "exec authentication")

	_, err = os.Stat(marker)
	require.ErrorIs(t, err, os.ErrNotExist, "rejected exec authentication ran a process")
}

func TestSharedDynamicKubeconfigRejectsOIDCAuthentication(t *testing.T) {
	config := dynamicTestKubeconfig()
	config.AuthInfos["user"].AuthProvider = &api.AuthProviderConfig{
		Name: "oidc",
		Config: map[string]string{
			"idp-issuer-url": "https://issuer.example.com",
			"id-token":       "inline-token",
		},
	}

	assertDynamicKubeconfigRejected(t, config, "OIDC authentication")
}

func TestContextUsesHostCredentials(t *testing.T) {
	tests := []struct {
		name    string
		cluster api.Cluster
		user    api.AuthInfo
		oidc    *OidcConfig
		want    bool
	}{
		{name: "inline token", user: api.AuthInfo{Token: "token"}},
		{
			name:    "inline certificates",
			cluster: api.Cluster{CertificateAuthorityData: []byte("ca")},
			user:    api.AuthInfo{ClientCertificateData: []byte("cert"), ClientKeyData: []byte("key")},
		},
		{name: "token file", user: api.AuthInfo{TokenFile: "/token"}, want: true},
		{name: "client certificate file", user: api.AuthInfo{ClientCertificate: "/cert"}, want: true},
		{name: "client key file", user: api.AuthInfo{ClientKey: "/key"}, want: true},
		{name: "certificate authority file", cluster: api.Cluster{CertificateAuthority: "/ca"}, want: true},
		{name: "exec plugin", user: api.AuthInfo{Exec: &api.ExecConfig{Command: "plugin"}}, want: true},
		{name: "auth provider", user: api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "oidc"}}, want: true},
		{name: "Headlamp OIDC", user: api.AuthInfo{Token: "token"}, oidc: &OidcConfig{}, want: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			kContext := &Context{Cluster: &tc.cluster, AuthInfo: &tc.user, OidcConf: tc.oidc}
			assert.Equal(t, tc.want, kContext.UsesHostCredentials())
		})
	}

	var nilContext *Context
	assert.False(t, nilContext.UsesHostCredentials())
}

func TestSharedDynamicKubeconfigRejectsFileBackedCredentials(t *testing.T) {
	root := t.TempDir()
	absolute := filepath.Join(root, "local-secret")
	require.NoError(t, os.WriteFile(absolute, []byte("secret"), 0o600))

	tests := []struct {
		name   string
		set    func(*api.Config, string)
		errMsg string
	}{
		{
			name: "token-file",
			set: func(config *api.Config, path string) {
				config.AuthInfos["user"].TokenFile = path
			},
			errMsg: "token files",
		},
		{
			name: "client-certificate",
			set: func(config *api.Config, path string) {
				config.AuthInfos["user"].ClientCertificate = path
			},
			errMsg: "client-certificate files",
		},
		{
			name: "client-key",
			set: func(config *api.Config, path string) {
				config.AuthInfos["user"].ClientKey = path
			},
			errMsg: "client-key files",
		},
		{
			name: "certificate-authority",
			set: func(config *api.Config, path string) {
				config.Clusters["cluster"].CertificateAuthority = path
			},
			errMsg: "certificate-authority files",
		},
	}

	for _, test := range tests {
		for _, path := range []struct {
			name  string
			value string
		}{
			{name: "relative", value: filepath.Join("relative", "local-secret")},
			{name: "absolute", value: absolute},
		} {
			t.Run(test.name+"-"+path.name, func(t *testing.T) {
				config := dynamicTestKubeconfig()
				test.set(config, path.value)
				assertDynamicKubeconfigRejected(t, config, test.errMsg)
			})
		}
	}
}

func TestDynamicKubeconfigUploadRejectsUnusedCredentialEntries(t *testing.T) {
	config := dynamicTestKubeconfig()
	config.AuthInfos["unused"] = &api.AuthInfo{Exec: &api.ExecConfig{
		APIVersion: "client.authentication.k8s.io/v1",
		Command:    "never-referenced",
	}}

	err := ValidateSharedDynamicKubeconfig(encodeKubeconfig(t, config))
	require.ErrorContains(t, err, "exec authentication")
}

func TestDynamicKubeconfigAllowsInlineCredentials(t *testing.T) {
	config := dynamicTestKubeconfig()
	config.AuthInfos["user"].Token = "inline-token"
	config.AuthInfos["user"].ClientCertificateData = []byte("inline-certificate")
	config.AuthInfos["user"].ClientKeyData = []byte("inline-key")
	config.Clusters["cluster"].CertificateAuthorityData = []byte("inline-ca")

	contexts, loadErrors, err := LoadContextsFromBase64String(
		encodeKubeconfig(t, config), DynamicCluster)
	require.NoError(t, err)
	require.Empty(t, loadErrors)
	require.Len(t, contexts, 1)

	restConfig, err := contexts[0].RESTConfig()
	require.NoError(t, err)
	assert.Equal(t, "inline-token", restConfig.BearerToken)
	assert.Equal(t, []byte("inline-ca"), restConfig.CAData)
	assert.Equal(t, []byte("inline-certificate"), restConfig.CertData)
	assert.Equal(t, []byte("inline-key"), restConfig.KeyData)
}

func TestPersistedDesktopDynamicKubeconfigAllowsFileBackedCredentials(t *testing.T) {
	root := t.TempDir()
	tokenPath := filepath.Join(root, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("desktop-token"), 0o600))

	config := dynamicTestKubeconfig()
	config.AuthInfos["user"].TokenFile = tokenPath
	path := filepath.Join(root, "config")
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	contexts, loadErrors, err := LoadContextsFromFile(path, DynamicCluster)
	require.NoError(t, err)
	require.Empty(t, loadErrors)
	require.Len(t, contexts, 1)
	assert.False(t, contexts[0].SharedDynamicCluster)
	assert.Equal(t, tokenPath, contexts[0].AuthInfo.TokenFile)
}

func TestTrustedKubeconfigAllowsExecAuthentication(t *testing.T) {
	config := dynamicTestKubeconfig()
	config.AuthInfos["user"].Exec = &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1",
		Command:         "trusted-local-plugin",
		InteractiveMode: api.NeverExecInteractiveMode,
	}

	contexts, loadErrors, err := loadContextsFromFileDataForTest(t, config, KubeConfig)
	require.NoError(t, err)
	require.Empty(t, loadErrors)
	require.Len(t, contexts, 1)

	restConfig, err := contexts[0].RESTConfig()
	require.NoError(t, err)
	require.NotNil(t, restConfig.ExecProvider)
	assert.Equal(t, "trusted-local-plugin", restConfig.ExecProvider.Command)
}

func TestModifyConfigFileRollsBackFailedPublication(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	original := api.NewConfig()
	original.CurrentContext = "before"
	require.NoError(t, clientcmd.WriteToFile(*original, path))

	err := ModifyConfigFile(
		path,
		func(config *api.Config) error {
			config.CurrentContext = "after"
			return nil
		},
		func(*api.Config) error {
			return assert.AnError
		},
	)
	require.ErrorIs(t, err, assert.AnError)

	persisted, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	assert.Equal(t, "before", persisted.CurrentContext)
}

//nolint:funlen // Each consumer is exercised against the same post-ingestion mutation.
func TestSharedDynamicKubeconfigRevalidatesEveryTransportBoundary(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "exec-ran")
	executable, err := os.Executable()
	require.NoError(t, err)

	connection := &Context{
		Name:        "dynamic",
		Source:      DynamicCluster,
		KubeContext: &api.Context{Cluster: "cluster", AuthInfo: "user"},
		Cluster:     &api.Cluster{Server: "https://public.example.com"},
		AuthInfo:    &api.AuthInfo{Token: "inline-token"},
	}
	require.NoError(t, connection.ConfigureSharedDynamic(networkpolicy.Allowances{}))
	connection.AuthInfo.Exec = &api.ExecConfig{
		APIVersion: "client.authentication.k8s.io/v1",
		Command:    executable,
		Args:       []string{"-test.run=TestDynamicKubeconfigExecHelper"},
		Env: []api.ExecEnvVar{
			{Name: "HEADLAMP_DYNAMIC_EXEC_MARKER", Value: marker},
		},
	}

	consumers := []struct {
		name string
		use  func() error
	}{
		{
			name: "client-config",
			use: func() error {
				_, err := connection.ClientConfig().ClientConfig()

				return err
			},
		},
		{
			name: "rest-config",
			use: func() error {
				_, err := connection.RESTConfig()

				return err
			},
		},
		{
			name: "direct-proxy",
			use:  connection.SetupProxy,
		},
		{
			name: "cache",
			use: func() error {
				_, err := connection.ClientSetWithOwnTransport("")

				return err
			},
		},
	}

	for _, consumer := range consumers {
		t.Run(consumer.name, func(t *testing.T) {
			require.ErrorContains(t, consumer.use(), "exec authentication")
		})
	}

	_, err = os.Stat(marker)
	require.ErrorIs(t, err, os.ErrNotExist, "a consumer executed rejected credentials")
}

func TestSharedDynamicRESTConfigRejectsUnsafeTransportFields(t *testing.T) {
	execProvider := &api.ExecConfig{
		APIVersion: "client.authentication.k8s.io/v1",
		Command:    "not-executed",
	}
	configs := []struct {
		name   string
		config *rest.Config
	}{
		{
			name:   "exec-provider",
			config: &rest.Config{ExecProvider: execProvider},
		},
		{
			name: "auth-provider",
			config: &rest.Config{
				AuthProvider: &api.AuthProviderConfig{
					Name: "oidc",
					Config: map[string]string{
						"idp-certificate-authority": "issuer-ca.pem",
					},
				},
			},
		},
		{
			name:   "token-file",
			config: &rest.Config{BearerTokenFile: "token"},
		},
		{
			name:   "ca-file",
			config: &rest.Config{TLSClientConfig: rest.TLSClientConfig{CAFile: "ca"}},
		},
		{
			name:   "certificate-file",
			config: &rest.Config{TLSClientConfig: rest.TLSClientConfig{CertFile: "cert"}},
		},
		{
			name:   "key-file",
			config: &rest.Config{TLSClientConfig: rest.TLSClientConfig{KeyFile: "key"}},
		},
		{
			name: "auth-persister",
			config: &rest.Config{
				AuthConfigPersister: dynamicTestPersister{},
			},
		},
	}

	for _, test := range configs {
		t.Run(test.name, func(t *testing.T) {
			err := validateDynamicRESTConfig(true, test.config)
			require.Error(t, err)
		})
	}
}

func TestDynamicKubeconfigExecHelper(t *testing.T) {
	marker := os.Getenv("HEADLAMP_DYNAMIC_EXEC_MARKER")
	if marker == "" {
		return
	}

	require.NoError(t, os.WriteFile(marker, []byte("executed"), 0o600)) //nolint:gosec // Test subprocess marker.
}

// dynamicTestPersister is a no-op client-go auth config persister.
type dynamicTestPersister struct{}

// Persist discards the credentials.
func (dynamicTestPersister) Persist(map[string]string) error {
	return nil
}

// dynamicTestKubeconfig returns a minimal kubeconfig for a public server with
// inline-only credentials, for tests to add forbidden sources to.
func dynamicTestKubeconfig() *api.Config {
	return &api.Config{
		Clusters: map[string]*api.Cluster{
			"cluster": {Server: "https://public.example.com"},
		},
		AuthInfos: map[string]*api.AuthInfo{
			"user": {},
		},
		Contexts: map[string]*api.Context{
			"context": {Cluster: "cluster", AuthInfo: "user"},
		},
		CurrentContext: "context",
	}
}

// loadContextsFromFileDataForTest loads config as if read from a kubeconfig
// file with the given source.
func loadContextsFromFileDataForTest(
	t *testing.T, config *api.Config, source int,
) ([]Context, []ContextLoadError, error) {
	t.Helper()

	data, err := clientcmd.Write(*config)
	require.NoError(t, err)

	return loadContextsFromData(data, source, true, "")
}

// encodeKubeconfig returns config serialized and base64 encoded, as a browser
// sends it.
func encodeKubeconfig(t *testing.T, config *api.Config) string {
	t.Helper()

	data, err := clientcmd.Write(*config)
	require.NoError(t, err)

	return base64.StdEncoding.EncodeToString(data)
}

// assertDynamicKubeconfigRejected asserts that config is rejected as a shared
// dynamic kubeconfig with an error containing want, either while loading or
// when the context is configured for shared use.
func assertDynamicKubeconfigRejected(t *testing.T, config *api.Config, want string) {
	t.Helper()

	contexts, loadErrors, err := LoadContextsFromBase64String(
		encodeKubeconfig(t, config), DynamicCluster)
	require.NoError(t, err)

	if len(loadErrors) != 0 {
		require.Empty(t, contexts)
		require.Len(t, loadErrors, 1)
		assert.ErrorContains(t, loadErrors[0].Error, want)

		return
	}

	require.Len(t, contexts, 1)
	assert.ErrorContains(t, contexts[0].ConfigureSharedDynamic(networkpolicy.Allowances{}), want)
}

func TestValidateSharedDynamicKubeconfigRejectsUnreadableInput(t *testing.T) {
	require.ErrorContains(t, ValidateSharedDynamicKubeconfig("!!!not-base64"), "decoding base64")
	require.ErrorContains(t,
		ValidateSharedDynamicKubeconfig(base64.StdEncoding.EncodeToString([]byte("clusters: ["))),
		"loading kubeconfig")
}

func TestValidateTransportRejectsMalformedTLSData(t *testing.T) {
	connection := &Context{
		Name:   "manual",
		Source: DynamicCluster,
		Cluster: &api.Cluster{
			Server:                   "https://api.example.com",
			CertificateAuthorityData: []byte("not a certificate"),
		},
		KubeContext: &api.Context{},
		AuthInfo:    &api.AuthInfo{},
	}

	require.Error(t, connection.ValidateTransport())

	connection.Cluster.CertificateAuthorityData = nil
	require.NoError(t, connection.ValidateTransport())
}
