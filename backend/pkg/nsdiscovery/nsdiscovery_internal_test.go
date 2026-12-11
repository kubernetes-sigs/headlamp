// Copyright 2025 The Kubernetes Authors.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//	http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package nsdiscovery

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	authorizationv1client "k8s.io/client-go/kubernetes/typed/authorization/v1"
	k8stesting "k8s.io/client-go/testing"
)

func namespaceLister(names ...string) *fake.Clientset {
	objects := make([]runtime.Object, 0, len(names))
	for _, name := range names {
		objects = append(objects, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name}})
	}

	return fake.NewClientset(objects...)
}

type grantFunc func(attrs authorizationv1.ResourceAttributes) bool

// userClient returns a fake client that answers SelfSubjectAccessReviews with
// grant and counts the reviews it received.
func userClient(grant grantFunc, calls *atomic.Int32) *fake.Clientset {
	client := fake.NewClientset()
	client.PrependReactor("create", "selfsubjectaccessreviews",
		func(action k8stesting.Action) (bool, runtime.Object, error) {
			if calls != nil {
				calls.Add(1)
			}

			review := action.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
			review.Status.Allowed = grant(*review.Spec.ResourceAttributes)

			return true, review, nil
		})

	return client
}

func TestDiscoverUserCanListNamespaces(t *testing.T) {
	d := New()
	user := userClient(func(a authorizationv1.ResourceAttributes) bool {
		return a.Resource == "namespaces" && a.Verb == "list" && a.Namespace == ""
	}, nil)

	result, err := d.Discover(context.Background(), "k", namespaceLister("a", "b"), user)

	require.NoError(t, err)
	assert.Equal(t, StatusAll, result.Status)
	assert.Empty(t, result.Namespaces)
}

func TestDiscoverReturnsOnlyAccessibleNamespaces(t *testing.T) {
	d := New()
	user := userClient(func(a authorizationv1.ResourceAttributes) bool {
		switch a.Namespace {
		case "team-a":
			return a.Resource == "pods"
		case "team-b":
			// Only a later probe is granted, the namespace must still count.
			return a.Resource == "configmaps"
		default:
			return false
		}
	}, nil)

	result, err := d.Discover(context.Background(), "k", namespaceLister("team-b", "kube-system", "team-a", "other"), user)

	require.NoError(t, err)
	assert.Equal(t, StatusRestricted, result.Status)
	assert.Equal(t, []string{"team-a", "team-b"}, result.Namespaces)
}

// TestDiscoverGetNamespaceProbe covers roles that grant "get namespaces" but
// none of the list probes, e.g. a CRD-only role. The review must name the
// namespace like the API server does for GET /api/v1/namespaces/<name>.
func TestDiscoverGetNamespaceProbe(t *testing.T) {
	d := New()
	user := userClient(func(a authorizationv1.ResourceAttributes) bool {
		return a.Group == "" && a.Resource == "namespaces" && a.Verb == "get" &&
			a.Namespace == "crd-team" && a.Name == "crd-team"
	}, nil)

	result, err := d.Discover(context.Background(), "k", namespaceLister("crd-team", "other"), user)

	require.NoError(t, err)
	assert.Equal(t, StatusRestricted, result.Status)
	assert.Equal(t, []string{"crd-team"}, result.Namespaces)
}

func TestDiscoverClusterWideProbeReturnsAllNames(t *testing.T) {
	d := New()
	user := userClient(func(a authorizationv1.ResourceAttributes) bool {
		return a.Group == "apps" && a.Resource == "deployments" && a.Namespace == ""
	}, nil)

	result, err := d.Discover(context.Background(), "k", namespaceLister("b", "a"), user)

	require.NoError(t, err)
	assert.Equal(t, StatusRestricted, result.Status)
	assert.Equal(t, []string{"a", "b"}, result.Namespaces)
}

func TestDiscoverNoAccess(t *testing.T) {
	d := New()
	user := userClient(func(authorizationv1.ResourceAttributes) bool { return false }, nil)

	result, err := d.Discover(context.Background(), "k", namespaceLister("a"), user)

	require.NoError(t, err)
	assert.Equal(t, StatusRestricted, result.Status)
	assert.Empty(t, result.Namespaces)
	assert.NotNil(t, result.Namespaces, "namespaces must encode as [] not null")
}

func TestDiscoverCustomProbes(t *testing.T) {
	d := &Discoverer{Probes: []Probe{{Resource: "secrets", Verb: "get"}}}
	user := userClient(func(a authorizationv1.ResourceAttributes) bool {
		return a.Namespace == "vault" && a.Resource == "secrets" && a.Verb == "get"
	}, nil)

	result, err := d.Discover(context.Background(), "k", namespaceLister("vault", "app"), user)

	require.NoError(t, err)
	assert.Equal(t, []string{"vault"}, result.Namespaces)
}

func TestDiscoverCachesPerKey(t *testing.T) {
	now := time.Now()
	d := &Discoverer{TTL: time.Minute, now: func() time.Time { return now }}

	var calls atomic.Int32

	user := userClient(func(a authorizationv1.ResourceAttributes) bool { return a.Namespace == "a" }, &calls)
	lister := namespaceLister("a", "b")

	_, err := d.Discover(context.Background(), "k1", lister, user)
	require.NoError(t, err)

	first := calls.Load()

	_, err = d.Discover(context.Background(), "k1", lister, user)
	require.NoError(t, err)
	assert.Equal(t, first, calls.Load(), "second call within TTL must be served from cache")

	_, err = d.Discover(context.Background(), "k2", lister, user)
	require.NoError(t, err)
	assert.Greater(t, calls.Load(), first, "another key must not share the cache entry")

	now = now.Add(2 * time.Minute)
	beforeExpiry := calls.Load()

	_, err = d.Discover(context.Background(), "k1", lister, user)
	require.NoError(t, err)
	assert.Greater(t, calls.Load(), beforeExpiry, "expired entry must be recomputed")
}

func TestDiscoverCacheIsBounded(t *testing.T) {
	d := &Discoverer{MaxEntries: 2}
	user := userClient(func(authorizationv1.ResourceAttributes) bool { return false }, nil)
	lister := namespaceLister("a")

	for _, key := range []string{"k1", "k2", "k3", "k4"} {
		_, err := d.Discover(context.Background(), key, lister, user)
		require.NoError(t, err)
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	assert.LessOrEqual(t, len(d.cache), 2)
}

func TestDiscoverListError(t *testing.T) {
	d := New()
	lister := fake.NewClientset()
	lister.PrependReactor("list", "namespaces", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("forbidden")
	})

	user := userClient(func(authorizationv1.ResourceAttributes) bool { return false }, nil)

	_, err := d.Discover(context.Background(), "k", lister, user)

	require.Error(t, err)
	assert.Contains(t, err.Error(), "Headlamp service account")
}

func TestDiscoverReviewErrorIsNotCached(t *testing.T) {
	d := New()

	var fail atomic.Bool
	fail.Store(true)

	user := fake.NewClientset()
	user.PrependReactor("create", "selfsubjectaccessreviews",
		func(action k8stesting.Action) (bool, runtime.Object, error) {
			if fail.Load() {
				return true, nil, errors.New("unauthorized")
			}

			review := action.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
			review.Status.Allowed = review.Spec.ResourceAttributes.Namespace == "a"

			return true, review, nil
		})

	_, err := d.Discover(context.Background(), "k", namespaceLister("a"), user)
	require.Error(t, err)

	fail.Store(false)

	result, err := d.Discover(context.Background(), "k", namespaceLister("a"), user)
	require.NoError(t, err)
	assert.Equal(t, []string{"a"}, result.Namespaces)
}

func TestCacheKeyDoesNotContainToken(t *testing.T) {
	key := CacheKey("cluster", "secret-token")

	assert.NotContains(t, key, "secret-token")
	assert.NotEqual(t, key, CacheKey("cluster", "other-token"))
	assert.NotEqual(t, key, CacheKey("other", "secret-token"))
}

type discoverCallResult struct {
	result Result
	err    error
}

type waitObservingContext struct {
	context.Context
	once    sync.Once
	waiting chan struct{}
}

func newWaitObservingContext() (*waitObservingContext, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())

	return &waitObservingContext{
		Context: ctx,
		waiting: make(chan struct{}),
	}, cancel
}

func (c *waitObservingContext) Done() <-chan struct{} {
	c.once.Do(func() {
		close(c.waiting)
	})

	return c.Context.Done()
}

type contextAwareUserClient struct {
	kubernetes.Interface
	authz authorizationv1client.AuthorizationV1Interface
}

func (c *contextAwareUserClient) AuthorizationV1() authorizationv1client.AuthorizationV1Interface {
	return c.authz
}

type contextAwareAuthzV1 struct {
	authorizationv1client.AuthorizationV1Interface
	reviews authorizationv1client.SelfSubjectAccessReviewInterface
}

func (a *contextAwareAuthzV1) SelfSubjectAccessReviews() authorizationv1client.SelfSubjectAccessReviewInterface {
	return a.reviews
}

type contextAwareSSAR struct {
	authorizationv1client.SelfSubjectAccessReviewInterface
	startOnce  sync.Once
	cancelOnce sync.Once
	started    chan struct{}
	release    chan struct{}
	canceled   chan struct{}
	allowedNS  string
}

func (s *contextAwareSSAR) Create(
	ctx context.Context,
	review *authorizationv1.SelfSubjectAccessReview,
	_ metav1.CreateOptions,
) (*authorizationv1.SelfSubjectAccessReview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	attrs := review.Spec.ResourceAttributes
	if attrs.Resource == "namespaces" && attrs.Verb == "list" && attrs.Namespace == "" {
		s.startOnce.Do(func() {
			close(s.started)
		})

		select {
		case <-ctx.Done():
			if s.canceled != nil {
				s.cancelOnce.Do(func() {
					close(s.canceled)
				})
			}

			return nil, ctx.Err()
		case <-s.release:
		}
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}

	out := review.DeepCopy()
	out.Status.Allowed = attrs.Namespace == s.allowedNS

	return out, nil
}

// blockingUserClient returns a context-aware client that pauses on the initial
// cluster-wide namespace list probe until release is closed or ctx is cancelled.
func blockingUserClient(started, release, canceled chan struct{}, allowedNS string) kubernetes.Interface {
	base := fake.NewClientset()
	reviews := &contextAwareSSAR{
		SelfSubjectAccessReviewInterface: base.AuthorizationV1().SelfSubjectAccessReviews(),
		started:                          started,
		release:                          release,
		canceled:                         canceled,
		allowedNS:                        allowedNS,
	}

	return &contextAwareUserClient{
		Interface: base,
		authz: &contextAwareAuthzV1{
			AuthorizationV1Interface: base.AuthorizationV1(),
			reviews:                  reviews,
		},
	}
}

func TestDiscoverFirstCallerCancelDoesNotFailCoalescedCaller(t *testing.T) {
	d := New()
	started := make(chan struct{})
	release := make(chan struct{})
	user := blockingUserClient(started, release, nil, "team-a")
	lister := namespaceLister("team-a", "team-b")

	ctxA, cancelA := context.WithCancel(context.Background())
	defer cancelA()

	errA := make(chan error, 1)

	go func() {
		_, err := d.Discover(ctxA, "shared", lister, user)
		errA <- err
	}()

	<-started

	ctxB, cancelB := newWaitObservingContext()
	defer cancelB()

	resB := make(chan discoverCallResult, 1)

	go func() {
		result, err := d.Discover(ctxB, "shared", lister, user)
		resB <- discoverCallResult{result: result, err: err}
	}()

	<-ctxB.waiting

	cancelA()

	select {
	case err := <-errA:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(time.Second):
		t.Fatal("first caller did not return after cancellation")
	}

	close(release)

	select {
	case got := <-resB:
		require.NoError(t, got.err)
		assert.Equal(t, StatusRestricted, got.result.Status)
		assert.Equal(t, []string{"team-a"}, got.result.Namespaces)
	case <-time.After(time.Second):
		t.Fatal("coalesced caller did not receive discovery result")
	}
}

func TestDiscoverCoalescedCallerCancelReturnsImmediately(t *testing.T) {
	d := New()
	started := make(chan struct{})
	release := make(chan struct{})
	user := blockingUserClient(started, release, nil, "team-b")
	lister := namespaceLister("team-b")

	resA := make(chan discoverCallResult, 1)

	go func() {
		result, err := d.Discover(context.Background(), "shared", lister, user)
		resA <- discoverCallResult{result: result, err: err}
	}()

	<-started

	ctxB, cancelB := newWaitObservingContext()
	errB := make(chan error, 1)

	go func() {
		_, err := d.Discover(ctxB, "shared", lister, user)
		errB <- err
	}()

	<-ctxB.waiting

	cancelB()

	select {
	case err := <-errB:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(time.Second):
		t.Fatal("coalesced caller did not return promptly after cancellation")
	}

	close(release)

	select {
	case got := <-resA:
		require.NoError(t, got.err)
		assert.Equal(t, []string{"team-b"}, got.result.Namespaces)
	case <-time.After(time.Second):
		t.Fatal("first caller did not receive discovery result")
	}
}

func awaitCanceled(t *testing.T, ch <-chan error, msg string) {
	t.Helper()

	select {
	case err := <-ch:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(time.Second):
		t.Fatal(msg)
	}
}

func awaitClosed(t *testing.T, ch <-chan struct{}, msg string) {
	t.Helper()

	select {
	case <-ch:
	case <-time.After(time.Second):
		t.Fatal(msg)
	}
}

func TestDiscoverCancelsFlightWhenAllCallersCancel(t *testing.T) {
	d := New()
	started := make(chan struct{})
	release := make(chan struct{})
	canceled := make(chan struct{})
	user := blockingUserClient(started, release, canceled, "team-c")
	lister := namespaceLister("team-c")

	ctxA, cancelA := context.WithCancel(context.Background())
	errA := make(chan error, 1)

	go func() {
		_, err := d.Discover(ctxA, "shared", lister, user)
		errA <- err
	}()

	<-started

	ctxB, cancelB := newWaitObservingContext()
	errB := make(chan error, 1)

	go func() {
		_, err := d.Discover(ctxB, "shared", lister, user)
		errB <- err
	}()

	<-ctxB.waiting

	cancelA()
	awaitCanceled(t, errA, "first caller did not return after cancellation")

	select {
	case <-canceled:
		t.Fatal("flight was cancelled while a second waiter was still active")
	default:
	}

	cancelB()
	awaitCanceled(t, errB, "second caller did not return after cancellation")
	awaitClosed(t, canceled, "in-flight discovery was not cancelled after last caller left")

	freshUser := userClient(func(a authorizationv1.ResourceAttributes) bool {
		return a.Namespace == "team-c"
	}, nil)

	result, err := d.Discover(context.Background(), "shared", lister, freshUser)
	require.NoError(t, err)
	assert.Equal(t, []string{"team-c"}, result.Namespaces)
}

func TestDiscoverPreservesInitiatingDeadlineAfterCallerCancel(t *testing.T) {
	d := New()
	started := make(chan struct{})
	release := make(chan struct{})
	canceled := make(chan struct{})
	user := blockingUserClient(started, release, canceled, "team-d")
	lister := namespaceLister("team-d")

	ctxA, cancelA := context.WithTimeout(context.Background(), 300*time.Millisecond)
	errA := make(chan error, 1)

	go func() {
		_, err := d.Discover(ctxA, "shared", lister, user)
		errA <- err
	}()

	awaitClosed(t, started, "first caller did not reach discovery before deadline")

	ctxB, cancelB := newWaitObservingContext()
	defer cancelB()

	resB := make(chan discoverCallResult, 1)

	go func() {
		result, err := d.Discover(ctxB, "shared", lister, user)
		resB <- discoverCallResult{result: result, err: err}
	}()

	awaitClosed(t, ctxB.waiting, "coalesced caller did not join flight before deadline")

	cancelA()
	awaitCanceled(t, errA, "first caller did not return after cancellation")

	select {
	case <-canceled:
		t.Fatal("flight cancelled immediately instead of waiting for inherited deadline")
	default:
	}

	select {
	case got := <-resB:
		require.ErrorIs(t, got.err, context.DeadlineExceeded)
	case <-time.After(2 * time.Second):
		t.Fatal("coalesced caller did not observe inherited deadline")
	}

	awaitClosed(t, canceled, "flight context did not stop at inherited deadline")
}

func blockingStaleUserClient(started, release chan struct{}) *fake.Clientset {
	client := fake.NewClientset()
	client.PrependReactor("create", "selfsubjectaccessreviews",
		func(action k8stesting.Action) (bool, runtime.Object, error) {
			review := action.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
			attrs := review.Spec.ResourceAttributes

			if attrs.Resource == "namespaces" && attrs.Verb == "list" && attrs.Namespace == "" {
				close(started)
				<-release
			}

			review.Status.Allowed = attrs.Namespace == "stale"

			return true, review, nil
		})

	return client
}

func TestDiscoverAbandonedFlightDoesNotOverwriteCache(t *testing.T) {
	d := New()
	started := make(chan struct{})
	release := make(chan struct{})
	lister := namespaceLister("stale", "fresh")

	ctxA, cancelA := context.WithCancel(context.Background())
	errA := make(chan error, 1)

	go func() {
		_, err := d.Discover(ctxA, "shared", lister, blockingStaleUserClient(started, release))
		errA <- err
	}()

	<-started

	d.mu.Lock()
	abandoned := d.flights["shared"]
	d.mu.Unlock()
	require.NotNil(t, abandoned)

	cancelA()

	select {
	case err := <-errA:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(time.Second):
		t.Fatal("caller did not return after cancellation")
	}

	freshUser := userClient(func(a authorizationv1.ResourceAttributes) bool {
		return a.Namespace == "fresh"
	}, nil)

	freshResult, err := d.Discover(context.Background(), "shared", lister, freshUser)
	require.NoError(t, err)
	assert.Equal(t, []string{"fresh"}, freshResult.Namespaces)

	close(release)

	select {
	case <-abandoned.done:
	case <-time.After(time.Second):
		t.Fatal("abandoned flight did not finish")
	}

	require.NoError(t, abandoned.err)
	assert.Equal(t, []string{"stale"}, abandoned.result.Namespaces)

	cached, ok := d.cached("shared")
	require.True(t, ok)
	assert.Equal(t, []string{"fresh"}, cached.Namespaces)
}
