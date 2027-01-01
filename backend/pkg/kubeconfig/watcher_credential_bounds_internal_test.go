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
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestCredentialFileUnavailableBoundsReads(t *testing.T) {
	dir := t.TempDir()
	kubeconfigPath := filepath.Join(dir, "config")

	t.Run("at limit token file is available", func(t *testing.T) {
		tokenPath := filepath.Join(dir, "token-exact")

		require.NoError(t, os.WriteFile(tokenPath, bytes.Repeat([]byte("a"), int(maxCredentialFileSize)), 0o600))

		ctx := &Context{
			KubeConfigPath: kubeconfigPath,
			AuthInfo:       &api.AuthInfo{TokenFile: tokenPath},
		}

		assert.False(t, credentialFileUnavailable(ctx))
	})

	t.Run("oversized token file is unavailable", func(t *testing.T) {
		tokenPath := filepath.Join(dir, "token-oversized")

		require.NoError(t, os.WriteFile(tokenPath, bytes.Repeat([]byte("a"), int(maxCredentialFileSize)+1), 0o600))

		ctx := &Context{
			KubeConfigPath: kubeconfigPath,
			AuthInfo:       &api.AuthInfo{TokenFile: tokenPath},
		}

		assert.True(t, credentialFileUnavailable(ctx))
	})

	t.Run("directory token path is unavailable", func(t *testing.T) {
		tokenDir := filepath.Join(dir, "token-dir")

		require.NoError(t, os.Mkdir(tokenDir, 0o700))

		ctx := &Context{
			KubeConfigPath: kubeconfigPath,
			AuthInfo:       &api.AuthInfo{TokenFile: tokenDir},
		}

		assert.True(t, credentialFileUnavailable(ctx))
	})
}

func TestClientKeyPairMismatchedBoundsReads(t *testing.T) {
	dir := t.TempDir()
	kubeconfigPath := filepath.Join(dir, "config")
	keyPath := filepath.Join(dir, "client.key")

	require.NoError(t, os.WriteFile(keyPath, []byte("not-a-key"), 0o600))

	t.Run("oversized client certificate is skipped safely", func(t *testing.T) {
		certPath := filepath.Join(dir, "cert-oversized.pem")

		require.NoError(t, os.WriteFile(certPath, bytes.Repeat([]byte("x"), int(maxCredentialFileSize)+1), 0o600))

		ctx := &Context{
			KubeConfigPath: kubeconfigPath,
			AuthInfo: &api.AuthInfo{
				ClientCertificate: certPath,
				ClientKey:         keyPath,
			},
		}

		assert.False(t, clientKeyPairMismatched(ctx))
	})

	t.Run("directory client certificate is skipped safely", func(t *testing.T) {
		certDir := filepath.Join(dir, "cert-dir")

		require.NoError(t, os.Mkdir(certDir, 0o700))

		ctx := &Context{
			KubeConfigPath: kubeconfigPath,
			AuthInfo: &api.AuthInfo{
				ClientCertificate: certDir,
				ClientKey:         keyPath,
			},
		}

		assert.False(t, clientKeyPairMismatched(ctx))
	})
}
