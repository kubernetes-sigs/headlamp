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

package exec

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"time"

	"k8s.io/apimachinery/pkg/util/sets"
	"k8s.io/client-go/pkg/apis/clientauthentication"
	"k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/klog/v2"
)

const (
	forceRetryRestartGrace   = 2 * time.Second
	defaultExecWaitDelay     = 5 * time.Second
	defaultExecFlightTimeout = 5 * time.Minute
)

var (
	// ErrAuthFailed indicates that the exec credential plugin failed to obtain or refresh credentials.
	ErrAuthFailed = errors.New("exec credential authentication failed")
	// ErrAuthPaused indicates that automatic exec credential retries are paused until manual retry.
	ErrAuthPaused = errors.New("exec credential authentication paused awaiting manual retry")
)

// IsAuthError reports whether err is an exec credential authentication failure or pause error.
func IsAuthError(err error) bool {
	return errors.Is(err, ErrAuthFailed) || errors.Is(err, ErrAuthPaused)
}

type (
	forceRetryKey     struct{}
	refreshTrackerKey struct{}
)

// WithForceRetry marks ctx as an explicit manual retry so a paused authenticator runs again.
// The retry intent is consumed once so it does not carry over into a later 401 refresh pass.
func WithForceRetry(ctx context.Context) context.Context {
	token := &atomic.Bool{}
	token.Store(true)

	return context.WithValue(ctx, forceRetryKey{}, token)
}

func consumeForceRetryFromContext(ctx context.Context) bool {
	if ctx == nil {
		return false
	}

	token, _ := ctx.Value(forceRetryKey{}).(*atomic.Bool)
	if token == nil {
		return false
	}

	return token.Swap(false)
}

// RefreshTracker records whether an HTTP 401 refresh attempt failed or was suppressed.
type RefreshTracker struct {
	failed atomic.Bool
}

// MarkFailed marks the refresh attempt as failed.
func (rt *RefreshTracker) MarkFailed() {
	if rt != nil {
		rt.failed.Store(true)
	}
}

// Failed reports whether the refresh attempt failed or was suppressed.
func (rt *RefreshTracker) Failed() bool {
	return rt != nil && rt.failed.Load()
}

// WithRefreshTracker attaches a RefreshTracker to ctx and returns both.
func WithRefreshTracker(ctx context.Context) (context.Context, *RefreshTracker) {
	tracker := &RefreshTracker{}

	return context.WithValue(ctx, refreshTrackerKey{}, tracker), tracker
}

func refreshTrackerFromContext(ctx context.Context) *RefreshTracker {
	if ctx == nil {
		return nil
	}

	tracker, _ := ctx.Value(refreshTrackerKey{}).(*RefreshTracker)

	return tracker
}

type authFlight struct {
	done       chan struct{}
	cancel     context.CancelFunc
	startedAt  time.Time
	superseded bool
	creds      *credentials
	err        error
}

// ResetPause clears any paused failure state so the next credential request runs the plugin.
func (a *Authenticator) ResetPause() {
	if a == nil {
		return
	}

	a.mu.Lock()
	a.pausedErr = nil
	a.mu.Unlock()
}

// ResetAuthenticator clears paused failure state on the cached authenticator matching config and cluster.
func ResetAuthenticator(config *api.ExecConfig, cluster *clientauthentication.Cluster) bool {
	if config == nil {
		return false
	}

	a, ok := globalCache.get(cacheKey(config, cluster))
	if !ok {
		return false
	}

	a.ResetPause()

	return true
}

// prepareAuthStateLocked clears paused errors on explicit retry and cancels stale in-flight
// commands if needed. It always unlocks a.mu when returning restarted=true or an error.
func (a *Authenticator) prepareAuthStateLocked(ctx context.Context, forceRetry *bool) (bool, error) {
	if *forceRetry {
		*forceRetry = false
		a.pausedErr = nil

		if a.inFlight != nil && a.nowOrTime().Sub(a.inFlight.startedAt) > forceRetryRestartGrace {
			oldFlight := a.inFlight
			oldFlight.superseded = true
			oldFlight.cancel()
			a.mu.Unlock()

			if err := waitFlightDone(ctx, oldFlight); err != nil {
				return false, err
			}

			// Restore the explicit-retry intent so the next loop iteration clears
			// any concurrent failure and launches a replacement plugin.
			*forceRetry = true

			return true, nil
		}
	}

	if a.pausedErr != nil {
		err := fmt.Errorf("%w: %w", ErrAuthPaused, a.pausedErr)
		a.mu.Unlock()

		return false, err
	}

	return false, nil
}

func (a *Authenticator) getCredsContext(ctx context.Context) (*credentials, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	forceRetry := consumeForceRetryFromContext(ctx)

	for {
		a.mu.Lock()

		restarted, err := a.prepareAuthStateLocked(ctx, &forceRetry)
		if err != nil {
			return nil, err
		}

		if restarted {
			continue
		}

		if a.cachedCreds != nil && !a.credsExpired() {
			creds := a.cachedCreds
			a.mu.Unlock()

			return creds, nil
		}

		if a.inFlight != nil {
			flight := a.inFlight
			a.mu.Unlock()

			return a.waitFlightCreds(ctx, flight)
		}

		flight := a.startFlightLocked()
		a.mu.Unlock()

		return a.waitFlightCreds(ctx, flight)
	}
}

// maybeRefreshCredsContext rotates credentials on a 401 unless already rotated or paused.
func (a *Authenticator) maybeRefreshCredsContext(ctx context.Context, creds *credentials) error {
	if ctx == nil {
		ctx = context.Background()
	}

	forceRetry := consumeForceRetryFromContext(ctx)

	for {
		a.mu.Lock()

		restarted, err := a.prepareAuthStateLocked(ctx, &forceRetry)
		if err != nil {
			return err
		}

		if restarted {
			continue
		}

		if creds != a.cachedCreds && a.inFlight == nil && a.cachedCreds != nil {
			a.mu.Unlock()

			return nil
		}

		if creds == a.cachedCreds {
			a.cachedCreds = nil
			a.exp = time.Time{}
		}

		if a.inFlight != nil {
			flight := a.inFlight
			a.mu.Unlock()

			if err := waitFlightDone(ctx, flight); err != nil {
				return err
			}

			return flight.err
		}

		flight := a.startFlightLocked()
		a.mu.Unlock()

		if err := waitFlightDone(ctx, flight); err != nil {
			return err
		}

		return flight.err
	}
}

func (a *Authenticator) nowOrTime() time.Time {
	if a.now != nil {
		return a.now()
	}

	return time.Now()
}

func (a *Authenticator) waitDelayOrDefault() time.Duration {
	if a.waitDelay > 0 {
		return a.waitDelay
	}

	return defaultExecWaitDelay
}

func (a *Authenticator) flightTimeoutOrDefault() time.Duration {
	if a.flightTimeout > 0 {
		return a.flightTimeout
	}

	return defaultExecFlightTimeout
}

func (a *Authenticator) startFlightLocked() *authFlight {
	flightCtx, cancel := context.WithTimeout(context.Background(), a.flightTimeoutOrDefault())
	flight := &authFlight{
		done:      make(chan struct{}),
		cancel:    cancel,
		startedAt: a.nowOrTime(),
	}
	a.inFlight = flight

	go a.executeFlight(flightCtx, flight)

	return flight
}

func waitFlightDone(ctx context.Context, flight *authFlight) error {
	select {
	case <-flight.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (a *Authenticator) waitFlightCreds(ctx context.Context, flight *authFlight) (*credentials, error) {
	if err := waitFlightDone(ctx, flight); err != nil {
		return nil, err
	}

	if flight.err != nil {
		return nil, flight.err
	}

	if flight.creds == nil {
		return nil, ErrAuthFailed
	}

	return flight.creds, nil
}

func (a *Authenticator) executeFlight(flightCtx context.Context, flight *authFlight) {
	defer flight.cancel()

	var (
		runErr  error
		prepErr error
		stdout  *bytes.Buffer
	)

	cmd, stdout, prepErr := a.prepareFlightCommand(flightCtx)
	if prepErr == nil {
		runErr = cmd.Run()
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	var err error

	switch {
	case prepErr != nil:
		err = prepErr
	case runErr != nil:
		err = a.wrapCmdRunErrorLocked(runErr)
	default:
		err = a.commitExecOutputLocked(stdout.Bytes())
	}

	if err != nil {
		superseded := flight.superseded || errors.Is(runErr, context.Canceled) || errors.Is(prepErr, context.Canceled)
		if !superseded {
			a.cachedCreds = nil
			a.exp = time.Time{}
			a.pausedErr = err
		}

		flight.err = fmt.Errorf("%w: %w", ErrAuthFailed, err)
	} else {
		a.pausedErr = nil
		flight.creds = a.cachedCreds
		flight.err = nil
	}

	if a.inFlight == flight {
		a.inFlight = nil
	}

	close(flight.done)
}

func (a *Authenticator) prepareFlightCommand(flightCtx context.Context) (*exec.Cmd, *bytes.Buffer, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	return a.prepareCommandLocked(flightCtx)
}

var emptyAllowlistEntry api.AllowlistEntry

// ValidatePluginPolicy checks whether policy is well-formed.
func ValidatePluginPolicy(policy api.PluginPolicy) error {
	switch policy.PolicyType {
	case "", api.PluginPolicyAllowAll, api.PluginPolicyDenyAll:
		if policy.Allowlist != nil {
			return fmt.Errorf(
				"misconfigured credential plugin allowlist: plugin policy is %q but allowlist is non-nil",
				policy.PolicyType,
			)
		}

		return nil
	case api.PluginPolicyAllowlist:
		return validateAllowlist(policy.Allowlist)
	default:
		return fmt.Errorf("unknown plugin policy: %q", policy.PolicyType)
	}
}

func validateAllowlist(list []api.AllowlistEntry) error {
	if list == nil {
		return fmt.Errorf("credential plugin policy set to %q, but allowlist is unspecified", api.PluginPolicyAllowlist)
	}

	if len(list) == 0 {
		return fmt.Errorf(
			"credential plugin policy set to %q, but allowlist is empty; use %q policy instead",
			api.PluginPolicyAllowlist,
			api.PluginPolicyDenyAll,
		)
	}

	for i, item := range list {
		if item == emptyAllowlistEntry {
			return fmt.Errorf("misconfigured credential plugin allowlist: empty allowlist entry #%d", i+1)
		}

		if cleaned := filepath.Clean(item.Command); cleaned != item.Command {
			return fmt.Errorf("non-normalized file path: %q vs %q", item.Command, cleaned)
		} else if item.Command == "" {
			return fmt.Errorf("empty file path: %q", item.Command)
		}
	}

	return nil
}

func (a *Authenticator) updateCommandAndCheckAllowlistLocked(cmd *exec.Cmd) error {
	switch a.execPluginPolicy.PolicyType {
	case "", api.PluginPolicyAllowAll:
		return nil
	case api.PluginPolicyDenyAll:
		return fmt.Errorf("plugin %q not allowed: policy set to %q", a.cmd, api.PluginPolicyDenyAll)
	case api.PluginPolicyAllowlist:
		return a.checkAllowlistLocked(cmd)
	default:
		return fmt.Errorf("unknown plugin policy %q", a.execPluginPolicy.PolicyType)
	}
}

func (a *Authenticator) checkAllowlistLocked(cmd *exec.Cmd) error {
	if a.allowlistLookup.Has(a.cmd) || a.allowlistLookup.Has(cmd.Path) {
		return nil
	}

	var cmdResolvedPath string

	var cmdResolvedErr error

	if cmd.Path != a.cmd {
		cmdResolvedPath = cmd.Path
		cmdResolvedErr = cmd.Err
	} else {
		cmdResolvedPath, cmdResolvedErr = exec.LookPath(cmd.Path)
		if cmdResolvedPath != "" {
			cmd.Path = cmdResolvedPath
		}
	}

	if cmdResolvedErr != nil {
		return fmt.Errorf(
			"plugin path %q cannot be resolved for credential plugin allowlist check: %w",
			cmd.Path,
			cmdResolvedErr,
		)
	}

	if a.allowlistLookup.Has(cmdResolvedPath) {
		return nil
	}

	a.resolveAllowListEntriesLocked(cmd.Path)

	if a.allowlistLookup.Has(cmdResolvedPath) {
		return nil
	}

	return fmt.Errorf("plugin path %q is not permitted by the credential plugin allowlist", cmd.Path)
}

func (a *Authenticator) resolveAllowListEntriesLocked(commandHint string) {
	hintName := filepath.Base(commandHint)
	for _, entry := range a.execPluginPolicy.Allowlist {
		entryBasename := filepath.Base(entry.Command)
		if hintName != "" && hintName != entryBasename {
			continue
		}

		entryResolvedPath, err := exec.LookPath(entry.Command)
		if err != nil {
			klog.V(5).ErrorS(err, "resolving credential plugin allowlist", "name", entry.Command)

			continue
		}

		if entryResolvedPath != "" {
			if a.allowlistLookup == nil {
				a.allowlistLookup = sets.New[string]()
			}

			a.allowlistLookup.Insert(entryResolvedPath)
		}
	}
}
