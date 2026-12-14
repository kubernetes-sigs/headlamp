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

package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestKubeConfigPersistenceCannotUseAdministratorPath(t *testing.T) {
	for _, existing := range []bool{false, true} {
		t.Run(map[bool]string{false: "missing", true: "existing"}[existing], func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "config")
			store := kubeconfig.NewContextStore()
			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						KubeConfigDir:   dir,
						KubeConfigPath:  path,
						KubeConfigStore: store,
					},
				},
			}

			upload := api.NewConfig()
			upload.Clusters["uploaded"] = &api.Cluster{Server: "https://uploaded.example.test"}
			upload.AuthInfos["uploaded"] = &api.AuthInfo{Token: "token"}
			upload.Contexts["uploaded"] = &api.Context{Cluster: "uploaded", AuthInfo: "uploaded"}
			encoded, err := clientcmd.Write(*upload)
			require.NoError(t, err)

			if existing {
				require.NoError(t, clientcmd.WriteToFile(*upload, path))
			}

			loadKubeConfigClusters(config, path, nil)

			contexts, err := store.GetContexts()
			require.NoError(t, err)
			require.Empty(t, contexts)

			_, err = config.writeKubeConfig(base64.StdEncoding.EncodeToString(encoded))
			require.ErrorIs(t, err, kubeconfig.ErrPersistenceOverlap)
		})
	}
}

func TestKubeConfigPersistenceRejectsDirectorySymlinkAlias(t *testing.T) {
	trustedDir := t.TempDir()
	trustedPath := filepath.Join(trustedDir, "config")
	managedDir := filepath.Join(t.TempDir(), "state")

	if err := os.Symlink(trustedDir, managedDir); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	upload := api.NewConfig()
	upload.Clusters["uploaded"] = &api.Cluster{Server: "https://uploaded.example.test"}
	upload.AuthInfos["uploaded"] = &api.AuthInfo{Token: "token"}
	upload.Contexts["uploaded"] = &api.Context{Cluster: "uploaded", AuthInfo: "uploaded"}
	require.NoError(t, clientcmd.WriteToFile(*upload, trustedPath))

	store := kubeconfig.NewContextStore()
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigDir:   managedDir,
				KubeConfigPath:  trustedPath,
				KubeConfigStore: store,
			},
		},
	}

	loadKubeConfigClusters(config, trustedPath, nil)
	loadDynamicClusters(config, filepath.Join(managedDir, "config"), nil)

	contexts, err := store.GetContexts()
	require.NoError(t, err)
	require.Empty(t, contexts)
}

func TestKubeConfigPersistenceRejectsManagedDirectoryRetarget(t *testing.T) {
	trustedDir := t.TempDir()
	trustedPath := filepath.Join(trustedDir, "config")
	initialManagedDir := t.TempDir()
	managedDir := filepath.Join(t.TempDir(), "state")

	if err := os.Symlink(initialManagedDir, managedDir); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	trusted := api.NewConfig()
	trusted.Clusters["trusted"] = &api.Cluster{Server: "https://trusted.example.test"}
	trusted.AuthInfos["trusted"] = &api.AuthInfo{Token: "trusted-token"}
	trusted.Contexts["trusted"] = &api.Context{Cluster: "trusted", AuthInfo: "trusted"}
	require.NoError(t, clientcmd.WriteToFile(*trusted, trustedPath))

	original, err := os.ReadFile(trustedPath) //nolint:gosec // Test-owned temporary kubeconfig.
	require.NoError(t, err)

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigDir:   managedDir,
				KubeConfigPath:  trustedPath,
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
		},
	}
	loadKubeConfigClusters(config, trustedPath, nil)

	contexts, err := config.KubeConfigStore.GetContexts()
	require.NoError(t, err)
	require.Len(t, contexts, 1)
	require.Equal(t, "trusted", contexts[0].Name)

	require.NoError(t, os.Remove(managedDir))
	require.NoError(t, os.Symlink(trustedDir, managedDir))

	incoming := api.NewConfig()
	incoming.Clusters["injected"] = &api.Cluster{Server: "https://injected.example.test"}
	incoming.AuthInfos["injected"] = &api.AuthInfo{Token: "injected-token"}
	incoming.Contexts["injected"] = &api.Context{Cluster: "injected", AuthInfo: "injected"}
	encoded, err := clientcmd.Write(*incoming)
	require.NoError(t, err)

	_, err = config.writeKubeConfig(base64.StdEncoding.EncodeToString(encoded))
	require.ErrorIs(t, err, kubeconfig.ErrPersistenceOverlap)

	after, err := os.ReadFile(trustedPath) //nolint:gosec // Test-owned temporary kubeconfig.
	require.NoError(t, err)
	require.Equal(t, original, after)
}

func TestKubeConfigPolicyAllowsBenignAdministratorParentTraversal(t *testing.T) {
	root := t.TempDir()
	trustedDir := filepath.Join(root, "trusted")
	nestedDir := filepath.Join(trustedDir, "nested")
	require.NoError(t, os.MkdirAll(nestedDir, 0o700))

	link := filepath.Join(root, "link")
	if err := os.Symlink(nestedDir, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	trustedPath := link + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "config"
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigDir:   t.TempDir(),
				KubeConfigPath:  trustedPath,
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
		},
	}

	_, err := config.kubeConfigFilePolicy()
	require.NoError(t, err)
}
