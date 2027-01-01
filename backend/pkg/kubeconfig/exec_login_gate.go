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
	"context"
	"net/http"
	"sync"
	"sync/atomic"
)

// execLoginSlot admits one first exec login at a time across all contexts.
// Interactive plugins often listen on the same fixed localhost redirect port,
// so logins that overlap receive each other's callbacks and all fail.
var execLoginSlot = make(chan struct{}, 1)

// execLoginGateRoundTripper holds back a context's requests until one of them
// has shown that the exec credential works. That first contact runs alone in
// slot; the context's other requests wait for its result instead of queueing
// for slot themselves. Once ready, requests go straight to base.
//
// The state belongs to one proxy. Reloading a context builds a new proxy, so a
// changed kubeconfig goes through the gate again.
type execLoginGateRoundTripper struct {
	base http.RoundTripper
	// callerTransport sends requests that carry their own credential. It has no
	// exec plugin, because base would also run the plugin during the TLS
	// handshake when the server asks for a client certificate.
	callerTransport http.RoundTripper
	// slot is shared by every gate that must not log in at the same time.
	slot  chan struct{}
	ready atomic.Bool

	mu sync.Mutex
	// pending is closed when the current first contact ends. It is nil when
	// there is none. It is guarded by mu.
	pending chan struct{}
}

// RoundTrip implements the http.RoundTripper interface.
func (rt *execLoginGateRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	// A request with its own credential needs no login, so it does not wait and
	// says nothing about whether the exec credential works.
	if req.Header.Get("Authorization") != "" {
		return rt.callerTransport.RoundTrip(req)
	}

	if rt.ready.Load() {
		return rt.base.RoundTrip(req)
	}

	first, err := rt.admit(req.Context())
	if err != nil {
		// A RoundTripper must close the body even when it does not send it.
		if req.Body != nil {
			_ = req.Body.Close()
		}

		return nil, err
	}

	if !first {
		return rt.base.RoundTrip(req)
	}

	// RoundTrip returns once the headers arrive, so a long-lived response body
	// such as a watch does not keep the slot.
	defer rt.finishFirstContact()

	resp, err := rt.base.RoundTrip(req)
	// Only a 401 rejects the credential. A 403 denies this one request to a user
	// who is logged in, and does not make client-go run the plugin again.
	if err == nil && resp.StatusCode != http.StatusUnauthorized {
		rt.ready.Store(true)
	}

	return resp, err
}

// admit waits until the request may be sent. It returns true when the request
// is the first contact, in which case the caller holds slot and must call
// finishFirstContact. It returns false when the context is ready.
//
// There is no time limit besides ctx, as an interactive login can take minutes.
func (rt *execLoginGateRoundTripper) admit(ctx context.Context) (bool, error) {
	for {
		pending, ready := rt.claimFirstContact()
		if ready {
			return false, nil
		}

		if pending == nil {
			break
		}

		select {
		case <-pending:
		case <-ctx.Done():
			return false, ctx.Err()
		}
	}

	select {
	case rt.slot <- struct{}{}:
	case <-ctx.Done():
		rt.endPending()

		return false, ctx.Err()
	}

	// The slot can free up just as ctx ends. The plugin ignores ctx, so do not
	// start a login for a request that is already gone.
	if err := ctx.Err(); err != nil {
		rt.finishFirstContact()

		return false, err
	}

	return true, nil
}

// claimFirstContact makes the caller the first contact unless the context is
// ready or another request already is, whose pending channel it then returns.
func (rt *execLoginGateRoundTripper) claimFirstContact() (<-chan struct{}, bool) {
	rt.mu.Lock()
	defer rt.mu.Unlock()

	// Check again under mu: a first contact may have succeeded and ended since
	// RoundTrip looked.
	if rt.ready.Load() {
		return nil, true
	}

	if rt.pending != nil {
		return rt.pending, false
	}

	rt.pending = make(chan struct{})

	return nil, false
}

// finishFirstContact frees slot for the next login and wakes the requests
// waiting for this one.
func (rt *execLoginGateRoundTripper) finishFirstContact() {
	<-rt.slot
	rt.endPending()
}

// endPending wakes the context's waiting requests. If it is still not ready,
// one of them becomes the next first contact.
func (rt *execLoginGateRoundTripper) endPending() {
	rt.mu.Lock()
	defer rt.mu.Unlock()

	close(rt.pending)
	rt.pending = nil
}
