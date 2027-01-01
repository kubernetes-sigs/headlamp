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

package config_test

import (
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestParseServerIdleTimeout(t *testing.T) {
	t.Run("defaults to 120s when unset", func(t *testing.T) {
		conf, err := config.Parse([]string{"go run ./cmd"})
		require.NoError(t, err)
		assert.Equal(t, 120*time.Second, config.DefaultServerIdleTimeout)
		assert.Equal(t, config.DefaultServerIdleTimeout, conf.ServerIdleTimeout)
		assert.False(t, conf.ServerIdleTimeoutExplicit)
	})

	t.Run("parses CLI duration flag", func(t *testing.T) {
		conf, err := config.Parse([]string{"go run ./cmd", "--server-idle-timeout=650s"})
		require.NoError(t, err)
		assert.Equal(t, 650*time.Second, conf.ServerIdleTimeout)
		assert.True(t, conf.ServerIdleTimeoutExplicit)

		conf, err = config.Parse([]string{"go run ./cmd", "--server-idle-timeout=11m"})
		require.NoError(t, err)
		assert.Equal(t, 11*time.Minute, conf.ServerIdleTimeout)
		assert.True(t, conf.ServerIdleTimeoutExplicit)
	})

	t.Run("allows explicit zero via CLI to disable idle timeout", func(t *testing.T) {
		conf, err := config.Parse([]string{"go run ./cmd", "--server-idle-timeout=0"})
		require.NoError(t, err)
		assert.Zero(t, conf.ServerIdleTimeout)
		assert.True(t, conf.ServerIdleTimeoutExplicit)
	})

	t.Run("parses environment variable", func(t *testing.T) {
		t.Setenv("HEADLAMP_CONFIG_SERVER_IDLE_TIMEOUT", "650s")

		conf, err := config.Parse([]string{"go run ./cmd"})
		require.NoError(t, err)
		assert.Equal(t, 650*time.Second, conf.ServerIdleTimeout)
		assert.True(t, conf.ServerIdleTimeoutExplicit)
	})

	t.Run("allows explicit zero via environment variable", func(t *testing.T) {
		t.Setenv("HEADLAMP_CONFIG_SERVER_IDLE_TIMEOUT", "0s")

		conf, err := config.Parse([]string{"go run ./cmd"})
		require.NoError(t, err)
		assert.Zero(t, conf.ServerIdleTimeout)
		assert.True(t, conf.ServerIdleTimeoutExplicit)
	})

	t.Run("CLI flag overrides environment variable", func(t *testing.T) {
		t.Setenv("HEADLAMP_CONFIG_SERVER_IDLE_TIMEOUT", "650s")

		conf, err := config.Parse([]string{"go run ./cmd", "--server-idle-timeout=300s"})
		require.NoError(t, err)
		assert.Equal(t, 300*time.Second, conf.ServerIdleTimeout)
		assert.True(t, conf.ServerIdleTimeoutExplicit)

		conf, err = config.Parse([]string{"go run ./cmd", "--server-idle-timeout=0"})
		require.NoError(t, err)
		assert.Zero(t, conf.ServerIdleTimeout)
		assert.True(t, conf.ServerIdleTimeoutExplicit)
	})
}

func TestParseServerIdleTimeoutRejectsInvalidValues(t *testing.T) {
	t.Run("rejects negative CLI duration", func(t *testing.T) {
		_, err := config.Parse([]string{"go run ./cmd", "--server-idle-timeout=-1s"})
		require.ErrorContains(t, err, "server-idle-timeout cannot be negative")
	})

	t.Run("rejects negative env duration", func(t *testing.T) {
		t.Setenv("HEADLAMP_CONFIG_SERVER_IDLE_TIMEOUT", "-500ms")

		_, err := config.Parse([]string{"go run ./cmd"})
		require.ErrorContains(t, err, "server-idle-timeout cannot be negative")
	})

	t.Run("rejects invalid CLI duration string", func(t *testing.T) {
		_, err := config.Parse([]string{"go run ./cmd", "--server-idle-timeout=not-a-duration"})
		require.Error(t, err)
	})

	t.Run("rejects invalid or empty env duration string", func(t *testing.T) {
		for _, val := range []string{"not-a-duration", ""} {
			t.Setenv("HEADLAMP_CONFIG_SERVER_IDLE_TIMEOUT", val)

			_, err := config.Parse([]string{"go run ./cmd"})
			require.Error(t, err)
		}
	})
}
