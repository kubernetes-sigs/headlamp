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
	"crypto/rand"
	"errors"
	"math/big"
	"sync/atomic"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/config"
)

var (
	// repositoryFailureDelay is the minimum response time for failed index
	// fetches, in nanoseconds. It's atomic so it can be changed while serving.
	repositoryFailureDelay = newAtomicDuration(config.DefaultHelmRepositoryFailureDelay)
	// repositoryFailureJitter is changed only by tests.
	repositoryFailureJitter = 250 * time.Millisecond
)

func newAtomicDuration(d time.Duration) *atomic.Int64 {
	var value atomic.Int64
	value.Store(int64(d))

	return &value
}

// fetchRepositoryIndex runs fetch, an operation that downloads repository
// indexes, under the caller's failure budget. Once the budget is used up it
// returns a repositoryThrottleError without calling fetch. Failed index
// fetches use budget and are paced with paceRepositoryFailure.
func (h *Handler) fetchRepositoryIndex(ctx context.Context, fetch func() error) error {
	finish, err := repoFailures.Load().begin(h.failureLimitKey())
	if err != nil {
		return err
	}

	start := time.Now()

	var indexErr *RepositoryIndexError

	err = func() (err error) {
		defer func() { finish(errors.As(err, &indexErr)) }()

		return fetch()
	}()

	if indexErr != nil {
		paceRepositoryFailure(ctx, start)
	}

	return err
}

// paceRepositoryFailure makes a failed index fetch respond no earlier than the
// configured minimum, plus random jitter, after start, so clients that retry
// in a loop are slowed down. It returns early if ctx ends.
func paceRepositoryFailure(ctx context.Context, start time.Time) {
	delay := time.Duration(repositoryFailureDelay.Load())
	if delay <= 0 {
		return
	}

	wait := delay + randomJitter(repositoryFailureJitter) - time.Since(start)
	if wait <= 0 {
		return
	}

	timer := time.NewTimer(wait)
	defer timer.Stop()

	select {
	case <-timer.C:
	case <-ctx.Done():
	}
}

// randomJitter returns a random duration in [0, maxJitter).
func randomJitter(maxJitter time.Duration) time.Duration {
	if maxJitter <= 0 {
		return 0
	}

	n, err := rand.Int(rand.Reader, big.NewInt(int64(maxJitter)))
	if err != nil {
		return 0
	}

	return time.Duration(n.Int64())
}
