//go:build !windows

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

package auth_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestVerifyHelmRequestUserRejectsNamedPipeTokenFileWithoutBlocking(t *testing.T) {
	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, syscall.Mkfifo(tokenFile, 0o600))

	request := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/dynamic/helm/repositories",
		nil,
	)
	kContext := &kubeconfig.Context{
		KubeContext: &api.Context{Cluster: "dynamic", AuthInfo: "dynamic"},
		Cluster:     &api.Cluster{Server: "https://cluster.example.test"},
		AuthInfo:    &api.AuthInfo{TokenFile: tokenFile},
	}

	result := make(chan error, 1)

	go func() {
		_, err := auth.VerifyHelmRequestUser(request.Context(), request, kContext, false)
		result <- err
	}()

	select {
	case err := <-result:
		require.Error(t, err)
	case <-time.After(time.Second):
		t.Fatal("token-file verification blocked on a named pipe")
	}
}
