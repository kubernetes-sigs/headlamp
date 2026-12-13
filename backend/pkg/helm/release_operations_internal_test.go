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

package helm

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/kube"
	kubefake "helm.sh/helm/v3/pkg/kube/fake"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage"
	"helm.sh/helm/v3/pkg/storage/driver"
)

// setReleaseOperationContext installs ctx as the server context for one test
// and restores the previous one afterwards.
func setReleaseOperationContext(t *testing.T, ctx context.Context) {
	t.Helper()

	t.Cleanup(SetReleaseOperationContext(ctx))
}

// opContext returns the context a handler creates when it
// accepts a release operation, canceled when the test ends.
func opContext(t *testing.T) context.Context {
	t.Helper()

	ctx, cancel := newReleaseOperationContext()
	t.Cleanup(cancel)

	return ctx
}

func canceledContext() context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	return ctx
}

func requireActionStatus(t *testing.T, h *Handler, action, name, wantStatus, wantErr string) {
	t.Helper()

	status, err := h.getReleaseStatusForNamespace(action, "default", name)
	require.NoError(t, err)
	assert.Equal(t, wantStatus, status.Status)

	if wantErr == "" {
		assert.Nil(t, status.Err)
		return
	}

	require.NotNil(t, status.Err)
	assert.Contains(t, *status.Err, wantErr)
}

func TestReleaseOperationContextEndsWithServerOrTimeout(t *testing.T) {
	t.Run("server context canceled", func(t *testing.T) {
		setReleaseOperationContext(t, canceledContext())

		ctx, cancel := newReleaseOperationContext()
		defer cancel()

		require.ErrorIs(t, ctx.Err(), context.Canceled)
	})

	t.Run("operation timeout", func(t *testing.T) {
		setReleaseOperationContext(t, context.Background())

		previous := releaseOperationTimeout
		releaseOperationTimeout = 20 * time.Millisecond

		t.Cleanup(func() { releaseOperationTimeout = previous })

		ctx, cancel := newReleaseOperationContext()
		defer cancel()

		select {
		case <-ctx.Done():
		case <-time.After(2 * time.Second):
			t.Fatal("operation context didn't end at its timeout")
		}

		require.ErrorIs(t, ctx.Err(), context.DeadlineExceeded)
	})
}

func TestReleaseOperationEnded(t *testing.T) {
	require.NoError(t, releaseOperationEnded(context.Background()))
	assert.Equal(t, errReleaseOperationCanceled, releaseOperationEnded(canceledContext()))

	expired, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancelExpired()

	err := releaseOperationEnded(expired)
	require.ErrorIs(t, err, errReleaseOperationTimedOut)
	assert.Equal(t, "release operation timed out after "+releaseOperationTimeout.String(), err.Error())
}

func TestSetReleaseOperationContextRestoresPrevious(t *testing.T) {
	before := releaseOperationBase.Load()

	restore := SetReleaseOperationContext(canceledContext())

	require.ErrorIs(t, releaseOperationBase.Load().ctx.Err(), context.Canceled)

	restore()
	assert.Same(t, before, releaseOperationBase.Load())
}

func TestReleaseOperationTimeoutFor(t *testing.T) {
	assert.Equal(t, releaseOperationTimeout, releaseOperationTimeoutFor(context.Background()))

	soon, cancelSoon := context.WithTimeout(context.Background(), time.Minute)
	defer cancelSoon()

	remaining := releaseOperationTimeoutFor(soon)
	assert.Greater(t, remaining, 50*time.Second)
	assert.LessOrEqual(t, remaining, time.Minute)

	expired, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancelExpired()

	assert.Equal(t, time.Nanosecond, releaseOperationTimeoutFor(expired))
}

func TestReleaseOperationsDontStartAfterShutdown(t *testing.T) {
	setReleaseOperationContext(t, canceledContext())

	h := newTestChartRepoHandler(t)
	cfg := &action.Configuration{}
	common := CommonInstallUpdateRequest{Name: "rel", Namespace: "default", Chart: "myrepo/demo", Version: "1.0.0"}

	h.installRelease(opContext(t), InstallRequest{CommonInstallUpdateRequest: common}, cfg, time.Time{})
	requireActionStatus(t, h, "install", "rel", failed, errReleaseOperationCanceled.Error())

	h.upgradeRelease(opContext(t), UpgradeReleaseRequest{CommonInstallUpdateRequest: common}, cfg, time.Time{})
	requireActionStatus(t, h, "upgrade", "rel", failed, errReleaseOperationCanceled.Error())

	h.rollbackRelease(
		opContext(t), RollbackReleaseRequest{Name: "rel", Namespace: "default", Revision: 1}, cfg, time.Time{},
	)
	requireActionStatus(t, h, "rollback", "rel", failed, errReleaseOperationCanceled.Error())

	h.uninstallRelease(opContext(t), UninstallReleaseRequest{Name: "rel", Namespace: "default"}, cfg, time.Time{})
	requireActionStatus(t, h, "uninstall", "rel", failed, errReleaseOperationCanceled.Error())
}

// hookTimeoutRecorder is a fake Kubernetes client that records the timeout
// Helm passes to each hook wait.
type hookTimeoutRecorder struct {
	kubefake.PrintingKubeClient

	mu       sync.Mutex
	timeouts []time.Duration
}

func (c *hookTimeoutRecorder) WatchUntilReady(_ kube.ResourceList, timeout time.Duration) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.timeouts = append(c.timeouts, timeout)

	return nil
}

func (c *hookTimeoutRecorder) requireBoundedHookWaits(t *testing.T) {
	t.Helper()

	c.mu.Lock()
	defer c.mu.Unlock()

	require.NotEmpty(t, c.timeouts, "the operation must run its hook")

	for _, timeout := range c.timeouts {
		assert.Positive(t, timeout, "a zero timeout makes Helm wait for hooks without limit")
		assert.LessOrEqual(t, timeout, releaseOperationTimeout)
	}
}

const hookManifest = `apiVersion: batch/v1
kind: Job
metadata:
  name: hook
  annotations:
    "helm.sh/hook": %s
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: hook
        image: hook
`

// newHookedChart writes a chart whose only template is a hook for events.
func newHookedChart(t *testing.T, events string) string {
	t.Helper()

	chartDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(chartDir, "templates"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(chartDir, "Chart.yaml"),
		[]byte("apiVersion: v2\nname: hooked\nversion: 1.0.0\n"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(chartDir, "templates", "hook.yaml"),
		[]byte(fmt.Sprintf(hookManifest, events)), 0o600))

	return chartDir
}

// newHookRelease returns a stored release revision with one hook for event.
func newHookRelease(revision int, status release.Status, event release.HookEvent) *release.Release {
	return &release.Release{
		Name:      "hooked-rel",
		Namespace: "default",
		Version:   revision,
		Chart:     &chart.Chart{Metadata: &chart.Metadata{APIVersion: chart.APIVersionV2, Name: "hooked", Version: "1.0.0"}},
		Info:      &release.Info{Status: status},
		Hooks: []*release.Hook{{
			Name:     "hook",
			Kind:     "Job",
			Path:     "templates/hook.yaml",
			Manifest: fmt.Sprintf(hookManifest, event),
			Events:   []release.HookEvent{event},
		}},
	}
}

func TestReleaseOperationsBoundHookWaits(t *testing.T) {
	setReleaseOperationContext(t, context.Background())

	h := newTestChartRepoHandler(t)
	quietLog := func(string, ...interface{}) {}

	t.Run("install and upgrade", func(t *testing.T) {
		recorder := runInstallAndUpgrade(t, h, 0)

		requireActionStatus(t, h, "install", "hooked-rel", success, "")
		requireActionStatus(t, h, "upgrade", "hooked-rel", success, "")
		recorder.requireBoundedHookWaits(t)
	})

	t.Run("rollback", func(t *testing.T) {
		recorder := &hookTimeoutRecorder{PrintingKubeClient: kubefake.PrintingKubeClient{Out: io.Discard}}
		releases := storage.Init(driver.NewMemory())
		require.NoError(t, releases.Create(newHookRelease(1, release.StatusSuperseded, release.HookPreRollback)))
		require.NoError(t, releases.Create(newHookRelease(2, release.StatusDeployed, release.HookPreRollback)))

		cfg := &action.Configuration{Releases: releases, KubeClient: recorder, Log: quietLog}
		h.rollbackRelease(
			opContext(t), RollbackReleaseRequest{Name: "hooked-rel", Namespace: "default", Revision: 1}, cfg, time.Time{},
		)
		requireActionStatus(t, h, "rollback", "hooked-rel", success, "")

		recorder.requireBoundedHookWaits(t)
	})

	t.Run("uninstall", func(t *testing.T) {
		recorder := &hookTimeoutRecorder{PrintingKubeClient: kubefake.PrintingKubeClient{Out: io.Discard}}
		releases := storage.Init(driver.NewMemory())
		require.NoError(t, releases.Create(newHookRelease(1, release.StatusDeployed, release.HookPreDelete)))

		cfg := &action.Configuration{Releases: releases, KubeClient: recorder, Log: quietLog}
		h.uninstallRelease(opContext(t), UninstallReleaseRequest{Name: "hooked-rel", Namespace: "default"}, cfg, time.Time{})
		requireActionStatus(t, h, "uninstall", "hooked-rel", success, "")

		recorder.requireBoundedHookWaits(t)
	})
}

// newSlowIdentityServer proxies to target and delays the identity check that
// installs and upgrades make before preparing the chart.
func newSlowIdentityServer(t *testing.T, target string, delay time.Duration) *httptest.Server {
	t.Helper()

	targetURL, err := url.Parse(target)
	require.NoError(t, err)

	proxy := httputil.NewSingleHostReverseProxy(targetURL)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/apis/authentication.k8s.io/v1/selfsubjectreviews" {
			time.Sleep(delay)
		}

		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)

	return server
}

func setReleaseOperationTimeout(t *testing.T, timeout time.Duration) {
	t.Helper()

	previous := releaseOperationTimeout
	releaseOperationTimeout = timeout

	t.Cleanup(func() { releaseOperationTimeout = previous })
}

// runInstallAndUpgrade installs and upgrades a hooked chart through a server
// whose identity check takes delay, and returns the hook timeouts Helm used.
func runInstallAndUpgrade(t *testing.T, h *Handler, delay time.Duration) *hookTimeoutRecorder {
	t.Helper()

	apiServer, _ := newFakeHelmSecretsServer(t, nil, "alice")
	t.Cleanup(apiServer.Close)

	slowServer := newSlowIdentityServer(t, apiServer.URL, delay)
	recorder := &hookTimeoutRecorder{PrintingKubeClient: kubefake.PrintingKubeClient{Out: io.Discard}}

	cfg, err := NewActionConfig(clientConfigFor(slowServer.URL), "default", time.Time{})
	require.NoError(t, err)

	cfg.KubeClient = recorder
	cfg.Releases = storage.Init(driver.NewMemory())

	common := CommonInstallUpdateRequest{
		Name: "hooked-rel", Namespace: "default", Chart: newHookedChart(t, "pre-install,pre-upgrade"), Version: "1.0.0",
	}

	h.installRelease(opContext(t), InstallRequest{CommonInstallUpdateRequest: common}, cfg, time.Time{})
	h.upgradeRelease(opContext(t), UpgradeReleaseRequest{CommonInstallUpdateRequest: common}, cfg, time.Time{})

	return recorder
}

func TestReleaseOperationsSubtractPreparationTime(t *testing.T) {
	setReleaseOperationContext(t, context.Background())
	setReleaseOperationTimeout(t, 2*time.Second)

	h := newTestChartRepoHandler(t)
	recorder := runInstallAndUpgrade(t, h, 500*time.Millisecond)

	requireActionStatus(t, h, "install", "hooked-rel", success, "")
	requireActionStatus(t, h, "upgrade", "hooked-rel", success, "")
	recorder.requireBoundedHookWaits(t)

	for _, timeout := range recorder.timeouts {
		assert.LessOrEqual(t, timeout, 1600*time.Millisecond, "time spent preparing must be subtracted")
	}
}

func TestReleaseOperationsDontStartAfterPreparationTimesOut(t *testing.T) {
	setReleaseOperationContext(t, context.Background())
	setReleaseOperationTimeout(t, 200*time.Millisecond)

	h := newTestChartRepoHandler(t)
	recorder := runInstallAndUpgrade(t, h, 400*time.Millisecond)

	requireActionStatus(t, h, "install", "hooked-rel", failed, errReleaseOperationTimedOut.Error())
	requireActionStatus(t, h, "upgrade", "hooked-rel", failed, errReleaseOperationTimedOut.Error())
	assert.Empty(t, recorder.timeouts, "Helm must not run once the operation has timed out")
}

func TestReleaseOperationsKeepContextFromAcceptance(t *testing.T) {
	rel := &release.Release{
		Name:      "rel",
		Namespace: "default",
		Version:   1,
		Chart:     &chart.Chart{Metadata: &chart.Metadata{Name: "demo", Version: "1.0.0"}},
		Info:      &release.Info{Status: release.StatusDeployed},
	}

	srv, client := newFakeHelmSecretsServer(t, rel, "dev")
	t.Cleanup(srv.Close)

	h := &Handler{Cache: cache.New[interface{}]()}

	// The server is shutting down when the request is accepted.
	setReleaseOperationContext(t, canceledContext())

	req := httptest.NewRequestWithContext(context.Background(), http.MethodDelete,
		"/helm/releases/uninstall?name=rel&namespace=default", nil)
	rr := httptest.NewRecorder()
	h.UninstallRelease(clientConfigFor(srv.URL), rr, req)
	require.Equal(t, http.StatusAccepted, rr.Code)

	// A context set afterwards, such as a restored one, must not let it start.
	SetReleaseOperationContext(context.Background())

	require.Eventually(t, func() bool {
		status, err := h.getReleaseStatusForNamespace("uninstall", "default", "rel")
		return err == nil && status.Status != processing
	}, 2*time.Second, 10*time.Millisecond)
	requireActionStatus(t, h, "uninstall", "rel", failed, errReleaseOperationCanceled.Error())

	_, err := storage.Init(driver.NewSecrets(client.CoreV1().Secrets("default"))).Last("rel")
	require.NoError(t, err, "the release must not be uninstalled")
}
