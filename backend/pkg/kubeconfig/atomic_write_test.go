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
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func newKubeConfigWithContexts(count int) *clientcmdapi.Config {
	config := clientcmdapi.NewConfig()

	for i := range count {
		name := fmt.Sprintf("c-%d", i)
		config.Clusters[name] = &clientcmdapi.Cluster{Server: "https://" + name + ".example.com"}
		config.AuthInfos[name] = &clientcmdapi.AuthInfo{Token: "tok-" + name}
		config.Contexts[name] = &clientcmdapi.Context{Cluster: name, AuthInfo: name}
	}

	return config
}

// toggleChurnContext adds the "churn" context, or removes it if it is there.
func toggleChurnContext(config *clientcmdapi.Config) error {
	if _, ok := config.Contexts["churn"]; ok {
		delete(config.Contexts, "churn")
	} else {
		config.Contexts["churn"] = &clientcmdapi.Context{Cluster: "c-0", AuthInfo: "c-0"}
	}

	return nil
}

// TestModifyConfigFileReaderNeverSeesPartialFile checks that a reader that
// doesn't take the kubeconfig lock never observes an empty or half-written
// file while ModifyConfigFile rewrites it.
func TestModifyConfigFileReaderNeverSeesPartialFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")

	require.NoError(t, clientcmd.WriteToFile(*newKubeConfigWithContexts(400), path))

	stop := make(chan struct{})

	var wg sync.WaitGroup

	wg.Add(1)

	go func() {
		defer wg.Done()

		for {
			select {
			case <-stop:
				return
			default:
			}

			_ = kubeconfig.ModifyConfigFile(path, toggleChurnContext)
		}
	}()

	empty, invalid := 0, 0

	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		data, err := os.ReadFile(filepath.Clean(path))
		if err != nil {
			continue
		}

		if len(data) == 0 {
			empty++

			continue
		}

		if _, err := clientcmd.Load(data); err != nil {
			invalid++
		}
	}

	close(stop)
	wg.Wait()

	require.Zero(t, empty, "reader saw an empty kubeconfig")
	require.Zero(t, invalid, "reader saw a partially written kubeconfig")
}
