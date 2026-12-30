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

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	authenticationv1 "k8s.io/api/authentication/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/clientcmd/api"
)

var (
	// errDynamicOwnerAuthentication reports that the caller presented a login
	// the trusted cluster rejected, or an ambiguous set of credentials.
	// Handlers map it to 401 without asking for a new owner session.
	errDynamicOwnerAuthentication = errors.New("dynamic cluster owner authentication failed")
	// errDynamicOwnerTokenRequired reports that a shared-mode request carried
	// neither a login credential nor a valid owner session. Handlers map it to
	// 401 with the X-Headlamp-Dynamic-Owner: required header so the browser
	// can establish a session.
	errDynamicOwnerTokenRequired = errors.New("dynamic cluster owner credential required")
	// errDynamicOwnerUnavailable reports that the trusted cluster could not be
	// asked to validate the login, for example because it was unreachable.
	// Handlers map it to 503 and the outcome is never cached.
	errDynamicOwnerUnavailable = errors.New("dynamic cluster owner authentication unavailable")
)

// dynamicOwnerID returns a stable, non-reversible owner key. In shared mode
// the identity is confirmed by the trusted hosting cluster, never by
// X-HEADLAMP-USER-ID.
func (c *HeadlampConfig) dynamicOwnerID(r *http.Request, clusterName string) (string, error) {
	return c.dynamicOwnerIDAt(r, clusterName, time.Now())
}

// dynamicOwnerIDAt is dynamicOwnerID with the owner session checked as of
// sessionTime, such as when a long-lived WebSocket was authenticated.
func (c *HeadlampConfig) dynamicOwnerIDAt(
	r *http.Request, clusterName string, sessionTime time.Time,
) (string, error) {
	if !c.UseInCluster {
		return r.Header.Get("X-HEADLAMP-USER-ID"), nil
	}

	// An explicit login credential is always re-validated. Otherwise the
	// owner session signed after an earlier validated login identifies the
	// caller, because browser requests to a stateless cluster cannot carry
	// the trusted cluster's path-scoped login cookie.
	if !dynamicOwnerHeaderCredential(r, c) {
		if ownerID, _, ok := dynamicOwnerSessionAt(r, sessionTime); ok {
			return ownerID, nil
		}
	}

	return c.validatedLoginOwnerID(r, clusterName)
}

// validatedLoginOwnerID confirms the request's Headlamp login with a
// SelfSubjectReview against the trusted hosting cluster. With STS, the review
// sends the login exchanged for that cluster's audience, as the cluster's own
// requests do.
func (c *HeadlampConfig) validatedLoginOwnerID(r *http.Request, clusterName string) (string, error) {
	authContext, authKey, err := trustedAuthenticationContextAndKey(c.KubeConfigStore, clusterName)
	if err != nil {
		if !dynamicOwnerHeaderCredential(r, c) {
			return "", fmt.Errorf("%w: %v", errDynamicOwnerTokenRequired, err)
		}

		return "", fmt.Errorf("%w: %v", errDynamicOwnerAuthentication, err)
	}

	token, err := dynamicOwnerToken(r, authContext, c)
	if err != nil {
		return "", err
	}

	key := ownerReviewKey(authContext, authKey, token)
	if cached, ok := ownerReviews.get(key, time.Now()); ok {
		return cached.ownerID, cached.err
	}

	ownerID, err := c.reviewDynamicOwnerLogin(r.Context(), authContext, authKey, token)

	switch {
	case err == nil:
		ownerReviews.put(key, ownerReviewResult{ownerID: ownerID}, time.Now().Add(ownerReviewCacheTTL))
	case errors.Is(err, errDynamicOwnerAuthentication):
		ownerReviews.put(key, ownerReviewResult{err: err}, time.Now().Add(ownerReviewFailureCacheTTL))
	}

	return ownerID, err
}

// reviewDynamicOwnerLogin asks authContext, stored under authKey, who the
// login token belongs to. With STS, it sends the token exchanged for
// authKey's audience, and only to authContext. The STS rejecting the token is
// an authentication failure, as the cluster rejecting it would be; any other
// failed exchange means the login couldn't be checked.
func (c *HeadlampConfig) reviewDynamicOwnerLogin(
	ctx context.Context, authContext *kubeconfig.Context, authKey, token string,
) (string, error) {
	reviewToken, err := c.exchangeSTSToken(ctx, authContext, authKey, authKey, token)
	if err != nil {
		if auth.GetSTSErrorStatusCode(err) == http.StatusUnauthorized {
			return "", fmt.Errorf("%w: %v", errDynamicOwnerAuthentication, err)
		}

		return "", fmt.Errorf("%w: %v", errDynamicOwnerUnavailable, err)
	}

	return reviewDynamicOwner(ctx, authContext, reviewToken)
}

// reviewDynamicOwner asks the trusted cluster who the token belongs to.
func reviewDynamicOwner(
	ctx context.Context, authContext *kubeconfig.Context, token string,
) (string, error) {
	reviewContext, err := authenticationReviewContext(authContext, token)
	if err != nil {
		return "", err
	}

	client, err := reviewContext.ClientSetWithToken(token)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errDynamicOwnerUnavailable, err)
	}

	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	review, err := client.AuthenticationV1().SelfSubjectReviews().Create(
		ctx, &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{})
	if err != nil {
		status := ""

		switch {
		case apierrors.IsUnauthorized(err):
			status = "invalid credential"
		case apierrors.IsForbidden(err):
			status = "credential is not allowed to authenticate"
		case apierrors.IsTimeout(err), apierrors.IsServerTimeout(err),
			apierrors.IsServiceUnavailable(err), apierrors.IsInternalError(err):
			return "", fmt.Errorf("%w: %s", errDynamicOwnerUnavailable, err)
		default:
			return "", fmt.Errorf("%w: %s", errDynamicOwnerUnavailable, err)
		}

		return "", fmt.Errorf("%w: %s", errDynamicOwnerAuthentication, status)
	}

	return reviewedDynamicOwnerID(authContext, review.Status.UserInfo)
}

const (
	// ownerReviewCacheTTL bounds how long a revoked token keeps resolving to
	// its owner for callers that authenticate every request with a header.
	ownerReviewCacheTTL = 30 * time.Second
	// ownerReviewFailureCacheTTL limits review amplification by invalid tokens.
	ownerReviewFailureCacheTTL = 5 * time.Second
	// ownerReviewCacheMaxEntries bounds the memory that distinct tokens can
	// consume in ownerReviews.
	ownerReviewCacheMaxEntries = 1024
)

// ownerReviewResult is a cached SelfSubjectReview outcome.
type ownerReviewResult struct {
	// ownerID is the derived owner key when the review succeeded.
	ownerID string
	// err is the authentication failure when the review rejected the token.
	// Unavailability errors are not cached.
	err error
}

// ownerReviews remembers recent SelfSubjectReview outcomes, keyed by a digest
// of the trusted connection and token, never by the token itself.
var ownerReviews = newBoundedTTLCache[ownerReviewResult](ownerReviewCacheMaxEntries)

// ownerReviewKey returns the ownerReviews key for token validated against
// authContext, stored under authKey. It is a SHA-256 digest of the context
// name, store key, server URL and token, so the cache never holds the raw
// token, and a review isn't reused for a store key whose STS audience differs.
func ownerReviewKey(authContext *kubeconfig.Context, authKey, token string) string {
	server := ""
	if authContext.Cluster != nil {
		server = authContext.Cluster.Server
	}

	digest := sha256.Sum256([]byte(authContext.Name + "\x00" + authKey + "\x00" + server + "\x00" + token))

	return hex.EncodeToString(digest[:])
}

// boundedTTLCache is a concurrency-safe map whose entries expire and whose
// size is bounded, for per-request work that callers can influence.
type boundedTTLCache[V any] struct {
	// mu guards entries.
	mu sync.Mutex
	// maxEntries is the size at which put evicts entries before inserting.
	maxEntries int
	// entries maps a caller-chosen key to its value and expiry.
	entries map[string]boundedTTLEntry[V]
}

// boundedTTLEntry is a boundedTTLCache value with its expiry time.
type boundedTTLEntry[V any] struct {
	// value is the cached value.
	value V
	// expires is the first instant at which get no longer returns value.
	expires time.Time
}

// newBoundedTTLCache returns an empty cache holding at most maxEntries
// entries.
func newBoundedTTLCache[V any](maxEntries int) *boundedTTLCache[V] {
	return &boundedTTLCache[V]{maxEntries: maxEntries, entries: map[string]boundedTTLEntry[V]{}}
}

// get returns the value stored for key and true when it has not expired as of
// now. Otherwise it returns the zero value and false.
func (c *boundedTTLCache[V]) get(key string, now time.Time) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()

	entry, ok := c.entries[key]
	if !ok || !now.Before(entry.expires) {
		var zero V

		return zero, false
	}

	return entry.value, true
}

// put stores value under key until expires. When the cache is full it first
// drops expired entries and then arbitrary entries until there is room, so
// callers can never grow it past maxEntries.
func (c *boundedTTLCache[V]) put(key string, value V, expires time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()

	_, updating := c.entries[key]
	if !updating && len(c.entries) >= c.maxEntries {
		now := time.Now()

		for existing, entry := range c.entries {
			if !now.Before(entry.expires) {
				delete(c.entries, existing)
			}
		}

		for existing := range c.entries {
			if len(c.entries) < c.maxEntries {
				break
			}

			delete(c.entries, existing)
		}
	}

	c.entries[key] = boundedTTLEntry[V]{value: value, expires: expires}
}

// update changes an existing, unexpired key without allowing a removed key
// to be recreated. It returns false after revocation or expiry.
func (c *boundedTTLCache[V]) update(
	key string, value V, expires time.Time, now time.Time,
) bool {
	c.mu.Lock()
	defer c.mu.Unlock()

	entry, exists := c.entries[key]
	if !exists || !now.Before(entry.expires) {
		return false
	}

	c.entries[key] = boundedTTLEntry[V]{value: value, expires: expires}

	return true
}

// remove deletes key immediately.
func (c *boundedTTLCache[V]) remove(key string) {
	c.mu.Lock()
	delete(c.entries, key)
	c.mu.Unlock()
}

// authenticationReviewContext returns a copy of authContext that authenticates
// only with token. The trusted connection's own credentials and OIDC settings
// are dropped, but its API proxy is kept so the review reaches the same
// server. It wraps proxy configuration errors in errDynamicOwnerUnavailable.
func authenticationReviewContext(
	authContext *kubeconfig.Context,
	token string,
) (*kubeconfig.Context, error) {
	apiProxy, err := authContext.APIProxy()
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errDynamicOwnerUnavailable, err)
	}

	reviewContext := authContext.Copy()
	reviewContext.AuthInfo = &api.AuthInfo{Token: token}
	reviewContext.OidcConf = nil

	if apiProxy != nil {
		proxyCopy := *apiProxy
		reviewContext.OidcConf = &kubeconfig.OidcConfig{APIProxy: &proxyCopy}
	}

	return reviewContext, nil
}

// reviewedDynamicOwnerID derives the opaque owner key for user as validated by
// authContext. The key is "auth-" followed by a SHA-256 digest of the trusted
// realm, username, UID and sorted groups. Anonymous or nameless identities
// return errDynamicOwnerAuthentication.
func reviewedDynamicOwnerID(
	authContext *kubeconfig.Context,
	user authenticationv1.UserInfo,
) (string, error) {
	if user.Username == "" || user.Username == "system:anonymous" {
		return "", fmt.Errorf("%w: anonymous identity", errDynamicOwnerAuthentication)
	}

	groups := append([]string(nil), user.Groups...)
	slices.Sort(groups)

	realm, err := trustedAuthenticationRealm(authContext)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errDynamicOwnerUnavailable, err)
	}

	identity := strings.Join([]string{
		realm,
		user.Username,
		user.UID,
		strings.Join(groups, "\x00"),
	}, "\x01")

	digest := sha256.Sum256([]byte(identity))

	return "auth-" + hex.EncodeToString(digest[:]), nil
}

// dynamicOwnerHeaderCredential reports whether r carries an explicit login in
// the Authorization header or, when proxy authentication is enabled, in
// c.ProxyAuthTokenHeader. Such requests are always revalidated instead of
// trusting an owner session cookie.
func dynamicOwnerHeaderCredential(r *http.Request, c *HeadlampConfig) bool {
	if c.ProxyAuthEnabled && c.ProxyAuthTokenHeader != "" &&
		strings.TrimSpace(r.Header.Get(c.ProxyAuthTokenHeader)) != "" {
		return true
	}

	return strings.TrimSpace(r.Header.Get("Authorization")) != ""
}

// dynamicOwnerToken returns the login token that identifies the owner of r. It
// prefers the configured proxy authentication header, then the Authorization
// header, then the login cookie for trusted, which may be nil. Repeated
// headers return errDynamicOwnerAuthentication. A request with no login
// returns an error matching both errDynamicOwnerAuthentication and
// errDynamicOwnerTokenRequired.
func dynamicOwnerToken(
	r *http.Request, trusted *kubeconfig.Context, c *HeadlampConfig,
) (string, error) {
	if c.ProxyAuthEnabled && c.ProxyAuthTokenHeader != "" {
		values := r.Header.Values(c.ProxyAuthTokenHeader)
		if len(values) > 1 {
			return "", fmt.Errorf("%w: multiple proxy credential headers", errDynamicOwnerAuthentication)
		}

		if len(values) == 1 && auth.BearerTokenValue(values[0]) != "" {
			return auth.BearerTokenValue(values[0]), nil
		}
	}

	authorizations := r.Header.Values("Authorization")
	if len(authorizations) > 1 {
		return "", fmt.Errorf("%w: multiple authorization headers", errDynamicOwnerAuthentication)
	}

	if len(authorizations) == 1 && requestBearerToken(r) != "" {
		return requestBearerToken(r), nil
	}

	// A destination-bound stateless cookie is not a hosting-cluster login.
	// Only the cookie belonging to the trusted authentication context may
	// establish the principal that owns shared state.
	if trusted != nil {
		if token := tokenFromCookie(r, trusted.Name); token != "" {
			return token, nil
		}
	}

	return "", fmt.Errorf("%w: %w",
		errDynamicOwnerAuthentication, errDynamicOwnerTokenRequired)
}

// trustedAuthenticationContext returns a copy of the operator-configured
// context used to validate logins for requests to clusterName. See
// trustedAuthenticationContextFromStore.
func (c *HeadlampConfig) trustedAuthenticationContext(clusterName string) (*kubeconfig.Context, error) {
	return trustedAuthenticationContextFromStore(c.KubeConfigStore, clusterName)
}

// trustedAuthenticationContextFromStore returns a copy of the context in store
// that validates logins for clusterName. clusterName is used when it names a
// trusted, operator-configured context; otherwise the first in-cluster
// context, then the first kubeconfig context, is used. It returns an error
// when no trusted context exists.
func trustedAuthenticationContextFromStore(
	store kubeconfig.ContextStore,
	clusterName string,
) (*kubeconfig.Context, error) {
	context, _, err := trustedAuthenticationContextAndKey(store, clusterName)

	return context, err
}

// trustedAuthenticationContextAndKey is trustedAuthenticationContextFromStore
// that also returns the name the context is stored under. Routes and the STS
// audience map name a cluster by that name, which can differ from the
// context's own.
func trustedAuthenticationContextAndKey(
	store kubeconfig.ContextStore,
	clusterName string,
) (*kubeconfig.Context, string, error) {
	keys, err := store.GetContextKeys()
	if err != nil {
		return nil, "", err
	}

	if clusterName != "" {
		if selected, err := store.GetContext(clusterName); err == nil &&
			isTrustedDynamicAuthenticationSource(selected) {
			return selected.Copy(), clusterName, nil
		}
	}

	contexts := make(map[string]*kubeconfig.Context, len(keys))

	for _, key := range keys {
		if context, err := store.GetContext(key); err == nil {
			contexts[key] = context
		}
	}

	for _, source := range []int{
		kubeconfig.InCluster,
		kubeconfig.KubeConfig,
	} {
		for _, key := range keys {
			context := contexts[key]
			if context != nil && context.Source == source && isTrustedDynamicAuthenticationSource(context) {
				return context.Copy(), key, nil
			}
		}
	}

	return nil, "", errors.New("no trusted authentication connection")
}

// isTrustedDynamicAuthenticationSource reports whether context was configured
// by the operator and is healthy enough to validate logins. Dynamic and
// internal contexts never qualify.
func isTrustedDynamicAuthenticationSource(context *kubeconfig.Context) bool {
	return context != nil &&
		!context.Internal &&
		context.Error == "" &&
		(context.Source == kubeconfig.InCluster ||
			context.Source == kubeconfig.KubeConfig ||
			context.Source == kubeconfig.ClusterInventory ||
			context.Source == kubeconfig.DiscoveredCluster)
}

// dynamicClusterAllowances parses the operator's destination allowances for
// shared dynamic clusters.
func (c *HeadlampConfig) dynamicClusterAllowances() (networkpolicy.Allowances, error) {
	return networkpolicy.ParseAllowances(
		c.DynamicClusterAllowedNetworks, c.DynamicClusterAllowedPorts)
}

// mayForwardRequestCredentials reports whether the validated login of ownerID
// may be forwarded to dynamic. That requires an authenticated owner and a
// dynamic destination identical to the trusted context for clusterName. On
// success it replaces dynamic's TLS and proxy settings with the trusted ones,
// so the login cannot be sent to a server presenting a caller-chosen
// certificate.
func (c *HeadlampConfig) mayForwardRequestCredentials(
	ownerID string, dynamic *kubeconfig.Context, clusterName string,
) bool {
	if !strings.HasPrefix(ownerID, "auth-") {
		return false
	}

	trusted, err := c.trustedAuthenticationContext(clusterName)
	if err != nil || trusted == nil {
		return false
	}

	binding, ok := dynamicConnectionBinding(dynamic, trusted)
	if !ok {
		return false
	}

	// Revalidation must compare the caller's original trust declaration,
	// not the CA inherited during an earlier bind. The original is immutable
	// while the trusted server settings may rotate.
	dynamic.CallerDynamicCluster = dynamic.Cluster.DeepCopy()
	binding.CallerDynamicCluster = dynamic.CallerDynamicCluster.DeepCopy()

	// Publish the trusted TLS identity only after the whole match succeeded.
	dynamic.Cluster = binding.Cluster
	dynamic.TrustedDynamicAPIProxy = binding.TrustedDynamicAPIProxy

	return true
}

// currentDynamicCredentialBinding returns a copy of dynamic bound to the
// current trusted context in store and marked to forward request credentials.
// It returns false when ownerID is not authenticated or dynamic no longer
// matches a trusted destination.
func currentDynamicCredentialBinding(
	store kubeconfig.ContextStore,
	ownerID string,
	dynamic *kubeconfig.Context,
	clusterName string,
) (*kubeconfig.Context, bool) {
	if !strings.HasPrefix(ownerID, "auth-") {
		return nil, false
	}

	trusted, err := trustedAuthenticationContextFromStore(store, clusterName)
	if err != nil || trusted == nil {
		return nil, false
	}

	binding, ok := dynamicConnectionBinding(dynamic, trusted)
	if !ok {
		return nil, false
	}

	binding.ForwardRequestCredentials = true

	return binding, true
}

// revalidateDynamicCredentialBinding re-checks a stored shared dynamic context
// against the current trusted configuration before it is used. It returns
// context unchanged when its forwarding decision and trusted TLS binding still
// hold. Otherwise it returns a copy with the decision updated, so operator
// changes to the trusted context take effect without re-adding the cluster.
func (c *HeadlampConfig) revalidateDynamicCredentialBinding(
	context *kubeconfig.Context,
	clusterName string,
) *kubeconfig.Context {
	if context == nil || !context.SharedDynamicCluster {
		return context
	}

	binding, forwardRequestCredentials := currentDynamicCredentialBinding(
		c.KubeConfigStore, context.OwnerID, context, clusterName)
	if (forwardRequestCredentials == context.ForwardRequestCredentials) &&
		(binding == nil || sameTrustedBinding(context, binding)) {
		return context
	}

	resolved := binding
	if resolved == nil {
		resolved = context.Copy()
	}

	resolved.ForwardRequestCredentials = forwardRequestCredentials

	return resolved
}

// sameTrustedBinding reports whether current and candidate pin the same TLS
// identity and trusted API proxy. It returns false when either is nil or has
// no cluster.
func sameTrustedBinding(
	current, candidate *kubeconfig.Context,
) bool {
	if current == nil || candidate == nil ||
		current.Cluster == nil || candidate.Cluster == nil {
		return false
	}

	a := current.Cluster

	b := candidate.Cluster
	if a.InsecureSkipTLSVerify != b.InsecureSkipTLSVerify ||
		a.TLSServerName != b.TLSServerName ||
		a.CertificateAuthority != b.CertificateAuthority ||
		!bytes.Equal(a.CertificateAuthorityData, b.CertificateAuthorityData) {
		return false
	}

	currentProxy := current.TrustedDynamicAPIProxy
	candidateProxy := candidate.TrustedDynamicAPIProxy

	switch {
	case currentProxy == nil && candidateProxy == nil:
		return true
	case currentProxy == nil || candidateProxy == nil:
		return false
	default:
		return currentProxy.URL == candidateProxy.URL &&
			currentProxy.CACert == candidateProxy.CACert &&
			currentProxy.SkipTLSVerify == candidateProxy.SkipTLSVerify
	}
}

// dynamicConnectionBinding returns a copy of dynamic bound to the trusted
// connection's TLS and proxy identity when both name the same destination.
// dynamic itself is never modified.
func dynamicConnectionBinding(
	dynamic, trusted *kubeconfig.Context,
) (*kubeconfig.Context, bool) {
	if dynamic == nil {
		return nil, false
	}

	binding := dynamic.Copy()
	if dynamic.CallerDynamicCluster != nil {
		binding.Cluster = dynamic.CallerDynamicCluster.DeepCopy()
		binding.TrustedDynamicAPIProxy = nil
	}

	if !bindDynamicConnection(binding, trusted) {
		return nil, false
	}

	return binding, true
}

// bindDynamicConnection rewrites binding's TLS settings in place, so callers
// must pass a private copy.
//
//nolint:gocyclo,funlen // URL, proxy, TLS, and CA checks form one trust decision.
func bindDynamicConnection(binding, trusted *kubeconfig.Context) bool {
	dynamic := binding

	if dynamic == nil || trusted == nil || dynamic.Cluster == nil || trusted.Cluster == nil {
		return false
	}

	dynamicURL, err := dynamic.UpstreamURL()
	if err != nil {
		return false
	}

	trustedURL, err := trusted.UpstreamURL()
	if err != nil || dynamicURL.String() != trustedURL.String() {
		return false
	}

	destination := dynamic.Cluster
	authority := trusted.Cluster

	dynamicProxy, err := dynamic.APIProxy()
	if err != nil {
		return false
	}

	trustedProxy, err := trusted.APIProxy()
	if err != nil {
		return false
	}

	hasExplicitTrust := dynamicProxy != nil ||
		destination.InsecureSkipTLSVerify ||
		destination.TLSServerName != "" ||
		destination.CertificateAuthority != "" ||
		len(destination.CertificateAuthorityData) > 0

	if trustedProxy != nil && dynamicProxy == nil {
		hasExplicitProxyTrust := destination.InsecureSkipTLSVerify ||
			destination.TLSServerName != "" ||
			destination.CertificateAuthority != "" ||
			len(destination.CertificateAuthorityData) > 0
		if hasExplicitProxyTrust &&
			(destination.InsecureSkipTLSVerify != trustedProxy.SkipTLSVerify ||
				destination.TLSServerName != "" ||
				destination.CertificateAuthority != "" ||
				!bytes.Equal(destination.CertificateAuthorityData, []byte(trustedProxy.CACert))) {
			return false
		}

		dynamic.TrustedDynamicAPIProxy = trustedProxy.Copy()
		destination.InsecureSkipTLSVerify = trustedProxy.SkipTLSVerify
		destination.TLSServerName = ""
		destination.CertificateAuthority = ""
		destination.CertificateAuthorityData = []byte(trustedProxy.CACert)

		return true
	}

	dynamicTLS, err := connectionTLSIdentity(dynamic, false)
	if err != nil && hasExplicitTrust {
		return false
	}

	trustedTLS, err := connectionTLSIdentity(trusted, true)
	if err != nil {
		return false
	}

	if hasExplicitTrust && dynamicTLS != trustedTLS {
		return false
	}

	// A browser-delivered kubeconfig commonly includes the server but omits
	// private cluster CA data. Bind it to the trusted server's complete TLS
	// identity instead of accepting a looser authority for a replacement.
	destination.InsecureSkipTLSVerify = authority.InsecureSkipTLSVerify
	destination.TLSServerName = authority.TLSServerName
	destination.CertificateAuthority = ""

	caData := append([]byte(nil), authority.CertificateAuthorityData...)
	if authority.CertificateAuthority != "" {
		caData, err = readTrustedCA(authority.CertificateAuthority)
		if err != nil {
			return false
		}
	}

	destination.CertificateAuthorityData = caData

	return true
}

// trustedAuthenticationRealm returns a digest of context's server URL and TLS
// identity. It namespaces owner keys so the same username validated by
// different clusters yields different owners.
func trustedAuthenticationRealm(context *kubeconfig.Context) (string, error) {
	upstream, err := context.UpstreamURL()
	if err != nil {
		return "", err
	}

	tlsIdentity, err := connectionTLSIdentity(context, true)
	if err != nil {
		return "", err
	}

	digest := sha256.Sum256([]byte(upstream.String() + "\x00" + tlsIdentity))

	return hex.EncodeToString(digest[:]), nil
}

// connectionTLSIdentity returns a string identifying how context authenticates
// its server: the API proxy settings when one is configured, otherwise the
// cluster's skip-verify flag, TLS server name and CA bytes. allowCAFile
// permits reading CertificateAuthority from disk and must be true only for
// operator-configured contexts, so callers cannot make the backend read
// arbitrary files.
func connectionTLSIdentity(context *kubeconfig.Context, allowCAFile bool) (string, error) {
	if context == nil {
		return "", errors.New("connection is nil")
	}

	proxy, err := context.APIProxy()
	if err != nil {
		return "", err
	}

	if proxy != nil {
		return fmt.Sprintf("proxy\x00%t\x00%s", proxy.SkipTLSVerify, proxy.CACert), nil
	}

	cluster := context.Cluster
	if cluster == nil {
		return "", errors.New("connection cluster is nil")
	}

	caData := append([]byte(nil), cluster.CertificateAuthorityData...)
	if cluster.CertificateAuthority != "" {
		if !allowCAFile {
			return "", errors.New("caller-supplied CA file is not trusted")
		}

		caData, err = readTrustedCA(cluster.CertificateAuthority)
		if err != nil {
			return "", err
		}
	}

	return fmt.Sprintf(
		"cluster\x00%t\x00%s\x00%s",
		cluster.InsecureSkipTLSVerify,
		cluster.TLSServerName,
		hex.EncodeToString(caData),
	), nil
}

// readTrustedCA reads the operator-configured CA bundle at path. It fails when
// the file cannot be read or exceeds 1 MiB.
func readTrustedCA(path string) ([]byte, error) {
	const maxTrustedCABytes = 1 << 20

	file, err := os.Open(path) //nolint:gosec // Path comes from operator-loaded kubeconfig.
	if err != nil {
		return nil, err
	}

	data, readErr := io.ReadAll(io.LimitReader(file, maxTrustedCABytes+1))

	closeErr := file.Close()
	if readErr != nil {
		return nil, errors.Join(readErr, closeErr)
	}

	if closeErr != nil {
		return nil, closeErr
	}

	if len(data) > maxTrustedCABytes {
		return nil, fmt.Errorf("trusted CA file exceeds %d bytes", maxTrustedCABytes)
	}

	return data, nil
}

// dynamicOwnerIDBestEffort preserves unauthenticated /config bootstrap while
// adding only state owned by an identity that can be server-validated.
func (c *HeadlampConfig) dynamicOwnerIDBestEffort(r *http.Request) string {
	ownerID, err := c.dynamicOwnerID(r, "")
	if err != nil {
		return ""
	}

	return ownerID
}

// statelessKubeconfigOwner returns the desktop owner key for a stateless
// kubeconfig when the caller sent no routing ID. It is a digest of the encoded
// kubeconfig, or "" when kubeconfig is empty.
func statelessKubeconfigOwner(kubeconfig string) string {
	if kubeconfig == "" {
		return ""
	}

	digest := sha256.Sum256([]byte(kubeconfig))

	return "kubeconfig-" + hex.EncodeToString(digest[:])
}

// statelessRequestOwner scopes a stateless kubeconfig request. Shared
// deployments require a Headlamp login validated by the trusted cluster; a
// kubeconfig is never accepted as proof of ownership there.
func (c *HeadlampConfig) statelessRequestOwner(
	r *http.Request, kubeconfig string,
) (string, error) {
	ownerID, err := c.dynamicOwnerID(r, mux.Vars(r)["clusterName"])
	if err != nil {
		return "", err
	}

	if ownerID == "" {
		// Desktop callers without a routing ID are scoped by their kubeconfig.
		ownerID = statelessKubeconfigOwner(kubeconfig)
	}

	return ownerID, nil
}
