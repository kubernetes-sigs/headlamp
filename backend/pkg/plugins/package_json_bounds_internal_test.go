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

package plugins

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestIsCatalogInstalledPluginBoundsPackageJSONReads(t *testing.T) {
	baseDir := t.TempDir()

	t.Run("valid regular package.json within limit", func(t *testing.T) {
		pluginDir := filepath.Join(baseDir, "managed")

		require.NoError(t, os.Mkdir(pluginDir, 0o700))
		require.NoError(t, os.WriteFile(
			filepath.Join(pluginDir, "package.json"),
			[]byte(`{"isManagedByHeadlampPlugin":true}`),
			0o600,
		))

		assert.True(t, isCatalogInstalledPlugin(baseDir, "managed"))
	})

	t.Run("oversized package.json returns false", func(t *testing.T) {
		pluginDir := filepath.Join(baseDir, "oversized")

		require.NoError(t, os.Mkdir(pluginDir, 0o700))

		padding := bytes.Repeat([]byte(" "), int(maxPluginPackageJSONSize))
		payload := append([]byte(`{"isManagedByHeadlampPlugin":true}`), padding...)

		require.NoError(t, os.WriteFile(filepath.Join(pluginDir, "package.json"), payload, 0o600))

		assert.False(t, isCatalogInstalledPlugin(baseDir, "oversized"))
	})

	t.Run("directory package.json returns false", func(t *testing.T) {
		pluginDir := filepath.Join(baseDir, "dir-pkg")

		require.NoError(t, os.MkdirAll(filepath.Join(pluginDir, "package.json"), 0o700))

		assert.False(t, isCatalogInstalledPlugin(baseDir, "dir-pkg"))
	})
}

func TestGetPluginNameBoundsPackageJSONReads(t *testing.T) {
	baseDir := t.TempDir()

	t.Run("valid regular package.json returns name", func(t *testing.T) {
		pluginDir := filepath.Join(baseDir, "named-dir")

		require.NoError(t, os.Mkdir(pluginDir, 0o700))
		require.NoError(t, os.WriteFile(
			filepath.Join(pluginDir, "package.json"),
			[]byte(`{"name":"my-plugin"}`),
			0o600,
		))

		assert.Equal(t, "my-plugin", getPluginName(pluginDir))
	})

	t.Run("oversized package.json falls back to directory basename", func(t *testing.T) {
		pluginDir := filepath.Join(baseDir, "oversized-dir")

		require.NoError(t, os.Mkdir(pluginDir, 0o700))

		padding := bytes.Repeat([]byte(" "), int(maxPluginPackageJSONSize))
		payload := append([]byte(`{"name":"ignored-name"}`), padding...)

		require.NoError(t, os.WriteFile(filepath.Join(pluginDir, "package.json"), payload, 0o600))

		assert.Equal(t, "oversized-dir", getPluginName(pluginDir))
	})

	t.Run("directory package.json falls back to directory basename", func(t *testing.T) {
		pluginDir := filepath.Join(baseDir, "dir-fallback")

		require.NoError(t, os.MkdirAll(filepath.Join(pluginDir, "package.json"), 0o700))

		assert.Equal(t, "dir-fallback", getPluginName(pluginDir))
	})
}
