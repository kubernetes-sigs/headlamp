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
