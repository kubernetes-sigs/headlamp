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
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// writeMissingUserKubeConfig writes a kubeconfig whose context references a
// user entry, including it only when includeUser is set. A partial rewrite can
// leave the context stanza referencing a user that has not been written back
// yet. If customName is set the context is renamed in Headlamp, so it is
// stored under that name instead.
func writeMissingUserKubeConfig(t *testing.T, kubeConfigPath, customName string, includeUser bool) {
	t.Helper()

	users := "users: []"
	if includeUser {
		users = `users:
- name: test-user
  user:
    token: test-token`
	}

	extensions := ""
	if customName != "" {
		extensions = `
    extensions:
    - name: headlamp_info
      extension:
        customName: ` + customName
	}

	require.NoError(t, os.WriteFile(kubeConfigPath, []byte(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://127.0.0.1:6443
`+users+`
contexts:
- name: test-context
  context:
    cluster: test-cluster
    user: test-user`+extensions+"\n"), 0o600))
}

// writeUnnamedContextKubeConfig writes a kubeconfig whose single context
// stanza carries a name only when named is set. A reload can catch the file
// after the stanza is written but before its name is.
func writeUnnamedContextKubeConfig(t *testing.T, kubeConfigPath string, named bool) {
	t.Helper()

	contextEntry := `- context:
    cluster: test-cluster
    user: test-user`
	if named {
		contextEntry = `- name: test-context
  context:
    cluster: test-cluster
    user: test-user`
	}

	require.NoError(t, os.WriteFile(kubeConfigPath, []byte(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://127.0.0.1:6443
users:
- name: test-user
  user:
    token: test-token
contexts:
`+contextEntry+"\n"), 0o600))
}

func readInlineTestCredentials(t *testing.T) ([]byte, []byte) {
	t.Helper()

	dir := t.TempDir()
	certPath, keyPath := filepath.Join(dir, "client.crt"), filepath.Join(dir, "client.key")
	writeClientCertificate(t, certPath, keyPath, "test-client")

	cert, err := os.ReadFile(filepath.Clean(certPath))
	require.NoError(t, err)

	key, err := os.ReadFile(filepath.Clean(keyPath))
	require.NoError(t, err)

	return cert, key
}

func inlineCertificateConfig(cert, key []byte, customName string) (*clientcmdapi.Config, string) {
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{
		Server: "https://127.0.0.1:6443", CertificateAuthorityData: cert,
	}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{ClientCertificateData: cert, ClientKeyData: key}

	ctx := &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user", Namespace: "team"}
	config.Contexts["context"] = ctx

	if customName == "" {
		return config, "context"
	}

	ctx.Extensions = map[string]k8sruntime.Object{
		"headlamp_info": &k8sruntime.Unknown{Raw: []byte(`{"customName":"` + customName + `"}`)},
	}

	return config, customName
}

func writeInvalidInlineData(t *testing.T, path string, config *clientcmdapi.Config, field string, value []byte) {
	t.Helper()

	data, err := clientcmd.Write(*config)
	require.NoError(t, err)

	encoded := []byte(field + ": " + base64.StdEncoding.EncodeToString(value))
	require.Contains(t, string(data), string(encoded))

	data = bytes.Replace(data, encoded, []byte(field+`: "!!!!"`), 1)
	require.NoError(t, os.WriteFile(path, data, 0o600))
}

// TestSyncContextsKeepsContextWhileReferencedUserIsMissing checks that a
// reload that cannot resolve the context's user entry keeps the stored
// context, under its kubeconfig name and under a custom name.
func TestSyncContextsKeepsContextWhileReferencedUserIsMissing(t *testing.T) {
	for _, customName := range []string{"", "renamed-context"} {
		name := "stored under its kubeconfig name"
		storeKey := "test-context"

		if customName != "" {
			name = "stored under its custom name"
			storeKey = customName
		}

		t.Run(name, func(t *testing.T) {
			kubeConfigPath := filepath.Join(t.TempDir(), "kubeconfig")
			writeMissingUserKubeConfig(t, kubeConfigPath, customName, true)

			store := kubeconfig.NewContextStore()
			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

			stored, err := store.GetContext(storeKey)
			require.NoError(t, err)

			writeMissingUserKubeConfig(t, kubeConfigPath, customName, false)
			require.Error(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

			kept, err := store.GetContext(storeKey)
			require.NoError(t, err, "the context should be kept while its user entry is missing")
			require.Same(t, stored, kept)
		})
	}
}

// TestSyncContextsKeepsContextWhileReloadEntryHasNoName checks that a reload
// catching a context stanza before its name is written keeps that file's
// stored contexts, since a nameless entry cannot say which context failed.
func TestSyncContextsKeepsContextWhileReloadEntryHasNoName(t *testing.T) {
	kubeConfigPath := filepath.Join(t.TempDir(), "kubeconfig")
	writeUnnamedContextKubeConfig(t, kubeConfigPath, true)

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)

	writeUnnamedContextKubeConfig(t, kubeConfigPath, false)
	require.Error(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	kept, err := store.GetContext("test-context")
	require.NoError(t, err, "the context should be kept while the reload entry has no name")
	require.Same(t, stored, kept)
}

// TestSyncContextsRemovesOtherFilesContextWhenReloadEntryHasNoName checks that
// retaining a file whose entry has no name does not keep contexts genuinely
// removed from a different kubeconfig.
func TestSyncContextsRemovesOtherFilesContextWhenReloadEntryHasNoName(t *testing.T) {
	tempDir := t.TempDir()
	unnamedPath := filepath.Join(tempDir, "unnamed")
	otherPath := filepath.Join(tempDir, "other")

	writeUnnamedContextKubeConfig(t, unnamedPath, true)
	require.NoError(t, os.WriteFile(otherPath, []byte(`apiVersion: v1
kind: Config
clusters:
- name: other-cluster
  cluster:
    server: https://127.0.0.1:6444
users:
- name: other-user
  user:
    token: other-token
contexts:
- name: other-context
  context:
    cluster: other-cluster
    user: other-user
`), 0o600))

	paths := strings.Join([]string{unnamedPath, otherPath}, string(os.PathListSeparator))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, paths, kubeconfig.KubeConfig, nil))

	_, err := store.GetContext("other-context")
	require.NoError(t, err)

	writeUnnamedContextKubeConfig(t, unnamedPath, false)
	require.NoError(t, os.WriteFile(otherPath, []byte(`apiVersion: v1
kind: Config
clusters: []
users: []
contexts: []
`), 0o600))
	require.Error(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))

	_, err = store.GetContext("test-context")
	require.NoError(t, err, "the context of the file whose entry has no name should be kept")

	_, err = store.GetContext("other-context")
	require.Error(t, err, "a context removed from another kubeconfig should still be removed")
}

// TestSyncContextsWithInvalidInlineCertificateData checks that a reload which
// interrupts inline certificate data keeps an otherwise-unchanged context, but
// not one whose readable configuration genuinely changed.
func TestSyncContextsWithInvalidInlineCertificateData(t *testing.T) {
	cert, key := readInlineTestCredentials(t)

	for _, tc := range []struct {
		name       string
		field      string
		value      []byte
		customName string
		change     func(*clientcmdapi.Config)
	}{
		{name: "ordinary context", field: "certificate-authority-data", value: cert},
		{name: "renamed context", field: "client-certificate-data", value: cert, customName: "renamed"},
		{name: "client key", field: "client-key-data", value: key},
		{
			name: "changed server", field: "certificate-authority-data", value: cert,
			change: func(config *clientcmdapi.Config) { config.Clusters["cluster"].Server = "https://other.example.com" },
		},
		{
			name: "changed namespace", field: "client-certificate-data", value: cert,
			change: func(config *clientcmdapi.Config) { config.Contexts["context"].Namespace = "other" },
		},
		{
			name: "changed token", field: "client-key-data", value: key,
			change: func(config *clientcmdapi.Config) { config.AuthInfos["user"].Token = "rotated" },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "kubeconfig")
			config, name := inlineCertificateConfig(cert, key, tc.customName)
			require.NoError(t, clientcmd.WriteToFile(*config, path))

			store := kubeconfig.NewContextStore()
			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, path, kubeconfig.KubeConfig, nil))

			stored, err := store.GetContext(name)
			require.NoError(t, err)

			if tc.change != nil {
				tc.change(config)
			}

			writeInvalidInlineData(t, path, config, tc.field, tc.value)
			require.ErrorContains(t, kubeconfig.SyncContexts(store, path, kubeconfig.KubeConfig, nil), "Base64 decoding")

			kept, err := store.GetContext(name)
			if tc.change != nil {
				require.Error(t, err, "a changed definition must not keep the old context")
				return
			}

			require.NoError(t, err)
			require.Same(t, stored, kept)
		})
	}
}

// TestSyncContextsKeepsFailedContextWhenDuplicateLoads checks that a failed
// reload retains the currently stored context even when another kubeconfig
// defines a context of the same store name.
func TestSyncContextsKeepsFailedContextWhenDuplicateLoads(t *testing.T) {
	for _, customName := range []bool{false, true} {
		name := "same context name"
		if customName {
			name = "same custom name"
		}

		t.Run(name, func(t *testing.T) {
			tempDir := t.TempDir()
			firstPath := filepath.Join(tempDir, "first")
			secondPath := filepath.Join(tempDir, "second")

			writeConfig := func(path, contextName, clusterName, server string, includeCluster bool) {
				config := clientcmdapi.NewConfig()
				if includeCluster {
					config.Clusters[clusterName] = &clientcmdapi.Cluster{Server: server}
				}

				config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "token"}

				kubeContext := &clientcmdapi.Context{Cluster: clusterName, AuthInfo: "user"}
				if customName {
					kubeContext.Extensions = map[string]k8sruntime.Object{
						"headlamp_info": &k8sruntime.Unknown{Raw: []byte(`{"customName":"shared"}`)},
					}
				}

				config.Contexts[contextName] = kubeContext
				require.NoError(t, clientcmd.WriteToFile(*config, path))
			}

			firstContextName := "shared"
			secondContextName := "shared"

			if customName {
				firstContextName = "context-a"
				secondContextName = "context-b"
			}

			writeConfig(firstPath, firstContextName, "cluster-a", "https://cluster-a.example.com", true)

			store := kubeconfig.NewContextStore()
			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, firstPath, kubeconfig.KubeConfig, nil))

			stored, err := store.GetContext("shared")
			require.NoError(t, err)
			require.Equal(t, "https://cluster-a.example.com", stored.Cluster.Server)

			writeConfig(secondPath, secondContextName, "cluster-b", "https://cluster-b.example.com", true)
			writeConfig(firstPath, firstContextName, "cluster-a", "https://cluster-a.example.com", false)
			paths := strings.Join([]string{firstPath, secondPath}, string(os.PathListSeparator))
			require.Error(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))

			retained, err := store.GetContext("shared")
			require.NoError(t, err, "a failed reload must retain the currently stored duplicate")
			require.Same(t, stored, retained)
		})
	}
}

// TestSyncContextsKeepsFailedNamelessContextWhenDuplicateLoads checks that a
// reload catching a file before its context's name is written does not let
// another kubeconfig's same-named context take the retained context's place,
// which would silently switch its server and credentials.
func TestSyncContextsKeepsFailedNamelessContextWhenDuplicateLoads(t *testing.T) {
	tempDir := t.TempDir()
	firstPath := filepath.Join(tempDir, "first")
	secondPath := filepath.Join(tempDir, "second")

	writeUnnamedContextKubeConfig(t, firstPath, true)

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, firstPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Equal(t, "https://127.0.0.1:6443", stored.Cluster.Server)

	require.NoError(t, os.WriteFile(secondPath, []byte(`apiVersion: v1
kind: Config
clusters:
- name: other-cluster
  cluster:
    server: https://127.0.0.1:6500
users:
- name: other-user
  user:
    token: other-token
contexts:
- name: test-context
  context:
    cluster: other-cluster
    user: other-user
`), 0o600))
	writeUnnamedContextKubeConfig(t, firstPath, false)

	paths := strings.Join([]string{firstPath, secondPath}, string(os.PathListSeparator))
	require.Error(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))

	retained, err := store.GetContext("test-context")
	require.NoError(t, err, "a failed nameless reload must retain the currently stored duplicate")
	require.Same(t, stored, retained)
	require.Equal(t, "https://127.0.0.1:6443", retained.Cluster.Server,
		"the retained context must not take another file's server")
}
