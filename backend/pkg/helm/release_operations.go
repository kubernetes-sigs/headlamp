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
	"errors"
	"fmt"
	"sync/atomic"
	"time"
)

// defaultReleaseOperationTimeout is the time a background install, upgrade,
// rollback or uninstall has to start and is the timeout Helm applies to each
// of its hook and wait steps. Helm applies it to every step separately, so a
// whole operation with several steps can take longer.
const defaultReleaseOperationTimeout = 10 * time.Minute

var (
	errReleaseOperationTimedOut = errors.New("release operation timed out")
	errReleaseOperationCanceled = errors.New("release operation canceled because the server is shutting down")
)

var (
	// releaseOperationBase is the context every background release operation
	// derives from. The server replaces it with its own context, which is
	// canceled on shutdown.
	releaseOperationBase = newAtomicContext(context.Background())
	// releaseOperationTimeout is changed only by tests.
	releaseOperationTimeout = defaultReleaseOperationTimeout
)

// contextHolder lets an atomic.Pointer hold a context.Context.
type contextHolder struct {
	ctx context.Context
}

func newAtomicContext(ctx context.Context) *atomic.Pointer[contextHolder] {
	var value atomic.Pointer[contextHolder]
	value.Store(&contextHolder{ctx: ctx})

	return &value
}

// SetReleaseOperationContext sets the context that background release
// operations derive from and returns a function that restores the previous
// one, for tests. Cancel ctx when the server shuts down so accepted operations
// that haven't started yet don't start. The server doesn't restore the
// previous context, because handlers can still accept operations while it
// drains them.
func SetReleaseOperationContext(ctx context.Context) (restore func()) {
	previous := releaseOperationBase.Swap(&contextHolder{ctx: ctx})

	return func() { releaseOperationBase.Store(previous) }
}

// newReleaseOperationContext returns the context for one background release
// operation. Handlers create it when they accept the operation and pass it to
// the worker. It ends when the server context ends or after
// releaseOperationTimeout. The request context isn't used, because these
// operations are accepted with 202 and keep running after the response.
//
// Operations don't start once the context has ended. Install and upgrade check
// again after preparing the chart. The time left when the action starts is
// passed to Helm as the action Timeout, which Helm applies to each hook and
// wait step that would otherwise wait without limit. Helm v3 can't stop an
// action that has already started: RunWithContext only stops waiting for it,
// leaving the action running and racing with it on the release status, so it
// isn't used.
func newReleaseOperationContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(releaseOperationBase.Load().ctx, releaseOperationTimeout)
}

// startReleaseOperation runs operation in the background for an accepted
// request. Its context is created now, while the request is handled, so the
// worker can't pick up a different server context later. The user's handler
// state is kept until the operation ends.
func (h *Handler) startReleaseOperation(operation func(ctx context.Context)) {
	ctx, cancel := newReleaseOperationContext()
	releaseWorker := h.RetainUser()

	go func() {
		defer releaseWorker()
		defer cancel()

		operation(ctx)
	}()
}

// releaseOperationTimeoutFor returns the time left in ctx, for Helm actions
// that take a timeout instead of a context.
func releaseOperationTimeoutFor(ctx context.Context) time.Duration {
	deadline, ok := ctx.Deadline()
	if !ok {
		return releaseOperationTimeout
	}

	return max(time.Until(deadline), time.Nanosecond)
}

// releaseOperationEnded returns why ctx has ended, so an operation that
// doesn't start reports whether it timed out or the server is shutting down.
// It returns nil while ctx is active.
func releaseOperationEnded(ctx context.Context) error {
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return fmt.Errorf("%w after %s", errReleaseOperationTimedOut, releaseOperationTimeout)
	case errors.Is(ctx.Err(), context.Canceled):
		return errReleaseOperationCanceled
	default:
		return nil
	}
}
