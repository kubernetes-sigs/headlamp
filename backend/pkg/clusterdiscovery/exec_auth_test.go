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

//nolint:testpackage // tests inspect unexported discovery source constructors.
package clusterdiscovery

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/exec"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
)

const discoveryExecHelperEnv = "HEADLAMP_TEST_DISCOVERY_EXEC_HELPER"

func TestDiscoveryExecHelperProcess(_ *testing.T) {
	if os.Getenv(discoveryExecHelperEnv) != "1" {
		return
	}

	if countFile := os.Getenv("HEADLAMP_TEST_DISCOVERY_EXEC_COUNT"); countFile != "" {
		//nolint:gosec // test counter path.
		f, err := os.OpenFile(countFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err == nil {
			_, _ = f.WriteString("1\n")
			_ = f.Close()
		}
	}

	os.Exit(1)
}

func countDiscoveryExecCalls(t *testing.T, path string) int {
	t.Helper()

	data, err := os.ReadFile(path) //nolint:gosec // test counter path.
	if os.IsNotExist(err) {
		return 0
	}

	require.NoError(t, err)

	n := 0

	for _, b := range data {
		if b == '\n' {
			n++
		}
	}

	return n
}

func newFailingExecRESTConfig(t *testing.T, countFile string) *rest.Config {
	t.Helper()

	exe, err := os.Executable()
	require.NoError(t, err)

	return &rest.Config{
		Host: "https://127.0.0.1:6443",
		ExecProvider: &api.ExecConfig{
			APIVersion: "client.authentication.k8s.io/v1beta1",
			Command:    exe,
			Args:       []string{"-test.run=^TestDiscoveryExecHelperProcess$"},
			Env: []api.ExecEnvVar{
				{Name: discoveryExecHelperEnv, Value: "1"},
				{Name: "HEADLAMP_TEST_DISCOVERY_EXEC_COUNT", Value: countFile},
			},
			InteractiveMode: api.IfAvailableExecInteractiveMode,
		},
	}
}

func TestDiscoverySourcesUseCoordinatedExecGate(t *testing.T) {
	t.Parallel()

	countFile := filepath.Join(t.TempDir(), "count")
	cfg := newFailingExecRESTConfig(t, countFile)

	capi := NewClusterAPISource().(*clusterAPISource)

	dynClient, err := capi.clientForConfig(cfg)
	require.NoError(t, err)

	_, err = dynClient.Resource(clusterAPIResource).List(context.Background(), metav1.ListOptions{})
	require.ErrorIs(t, err, exec.ErrAuthFailed)

	metaClient, err := capi.metadataForConfig(cfg)
	require.NoError(t, err)

	_, err = metaClient.Resource(secretResource).List(context.Background(), metav1.ListOptions{})
	require.ErrorIs(t, err, exec.ErrAuthPaused)

	profile := NewClusterProfileSource().(*clusterProfileSource)

	ciaClient, err := profile.clientForConfig(cfg)
	require.NoError(t, err)

	_, err = ciaClient.ApisV1alpha1().ClusterProfiles("").List(context.Background(), metav1.ListOptions{})
	require.ErrorIs(t, err, exec.ErrAuthPaused)

	assert.Equal(t, 1, countDiscoveryExecCalls(t, countFile))
}
