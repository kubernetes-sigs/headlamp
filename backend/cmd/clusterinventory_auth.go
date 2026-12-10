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
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
)

// errUserAuthRequired is the sanitized response for OIDC contexts that do not
// contain a request credential after normalization.
var errUserAuthRequired = errors.New("user authentication is required for this OIDC connection")

// errHelmRequestKubeconfigUnsupported rejects Helm routes for dynamic clusters
// on in-cluster servers, whether the kubeconfig arrives with the request or was
// supplied by an earlier one, so caller verification never targets a server
// chosen by a caller.
var errHelmRequestKubeconfigUnsupported = errors.New(
	"request-supplied kubeconfigs are not supported for Helm in in-cluster mode",
)

// requestCredentialSourceKey identifies whether the normalized request token
// originated from a browser cookie or a caller-supplied header.
type requestCredentialSourceKey struct{}

// isBrowserCookieCredential reports the credential source recorded during
// normalization. Requests not normalized by this middleware default to cookie
// semantics for backwards-compatible session-expiry handling.
func isBrowserCookieCredential(r *http.Request) bool {
	source, ok := r.Context().Value(requestCredentialSourceKey{}).(string)

	return !ok || source == "cookie"
}

// invalidHelmAuthorizationKey marks an original malformed Helm Authorization
// value before proxy or OIDC middleware can replace it.
type invalidHelmAuthorizationKey struct{}

// captureInvalidHelmAuthorization records malformed Helm Authorization values
// before OIDC refresh or proxy middleware can normalize them. Only paths that
// address a cluster's Helm route after removing baseURL are marked. The marker
// is consumed by requireUserAuthentication so invalid credentials fail closed.
func captureInvalidHelmAuthorization(baseURL string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization := strings.TrimSpace(r.Header.Get("Authorization"))
		if isAnyClusterHelmRequestPath(baseURL, r.URL.Path) &&
			authorization != "" &&
			!validBearerAuthorization(r) {
			r = r.WithContext(context.WithValue(r.Context(), invalidHelmAuthorizationKey{}, true))
		}

		next.ServeHTTP(w, r)
	})
}

// authenticatedHandler validates the desktop credential before resolving a
// connection, since stateless resolution can register a context or renew its TTL.
func (c *HeadlampConfig) authenticatedHandler(next http.Handler) http.Handler {
	return auth.NewBackendTokenMiddleware(c.UseInCluster)(c.requireUserAuthentication(next))
}

// requestClusterName returns the cluster a request targets: the {clusterName}
// route variable, or the cluster query of the legacy drain status route.
func requestClusterName(r *http.Request, pathTemplate string) string {
	if clusterName := mux.Vars(r)["clusterName"]; clusterName != "" {
		return clusterName
	}

	if strings.HasSuffix(pathTemplate, "/drain-node-status") {
		return r.URL.Query().Get("cluster")
	}

	return ""
}

// resolveRequestContext returns the connection the request will use. A user's own
// kubeconfig shadows a global connection with the same name, so the lookup follows
// the handlers' resolution. The result is attached to the returned request: the
// WebSocket user-id subprotocol is consumed on first use and must not be resolved twice.
// It returns nil when the cluster is unknown, leaving the error to the handler.
func (c *HeadlampConfig) resolveRequestContext(
	r *http.Request,
	clusterName string,
) (*http.Request, *kubeconfig.Context) {
	if mux.Vars(r)["clusterName"] == "" {
		// The legacy drain status route names its cluster in the query.
		kContext, err := c.KubeConfigStore.GetContext(clusterName)
		if err != nil {
			return r, nil
		}

		return r, kContext
	}

	contextKey, err := c.getContextKeyForRequest(r)
	if err != nil {
		return r, nil
	}

	contextKey, kContext, err := c.getContextWithWebSocketFallback(r, contextKey)
	if err != nil {
		return r, nil
	}

	resolved := resolvedClusterContext{key: contextKey, context: kContext}

	return r.WithContext(context.WithValue(r.Context(), resolvedClusterContextKey{}, resolved)), kContext
}

// resolveAuthenticationContext selects the normal cached connection for
// non-Helm routes and the request-local Helm resolver for Helm routes. It writes
// a 400 or 404 response when resolution fails; callers must stop when ok false.
// Only an unsupported in-cluster request kubeconfig is explained in the body.
func (c *HeadlampConfig) resolveAuthenticationContext(
	w http.ResponseWriter,
	r *http.Request,
	clusterName string,
	isHelmRequest bool,
) (*http.Request, *kubeconfig.Context, bool) {
	if !isHelmRequest {
		resolvedRequest, kContext := c.resolveRequestContext(r, clusterName)

		return resolvedRequest, kContext, true
	}

	resolvedRequest, kContext, err := c.resolveHelmRequestContext(r, clusterName)
	if err == nil {
		return resolvedRequest, kContext, true
	}

	if errors.Is(err, errHelmRequestKubeconfigUnsupported) {
		http.Error(w, errHelmRequestKubeconfigUnsupported.Error(), http.StatusBadRequest)

		return r, nil, false
	}

	status := http.StatusBadRequest
	if errors.Is(err, cache.ErrNotFound) {
		status = http.StatusNotFound
	}

	http.Error(w, http.StatusText(status), status)

	return r, nil, false
}

// resolveHelmRequestContext resolves supplied kubeconfig data directly for Helm.
// It avoids the shared stateless cache because an empty user ID can collide with
// a registered context and silently select different credentials and trust.
// In-cluster servers reject supplied kubeconfig data before parsing it, and any
// other dynamic cluster once resolved.
func (c *HeadlampConfig) resolveHelmRequestContext(
	r *http.Request,
	clusterName string,
) (*http.Request, *kubeconfig.Context, error) {
	supplied := r.Header.Get("KUBECONFIG")
	if supplied == "" || !c.EnableDynamicClusters {
		resolved, kContext := c.resolveRequestContext(r, clusterName)

		if kContext == nil {
			return resolved, nil, cache.ErrNotFound
		}

		if err := c.rejectInClusterDynamicHelmContext(kContext); err != nil {
			return r, nil, err
		}

		return resolved, kContext, nil
	}

	if c.UseInCluster {
		return r, nil, errHelmRequestKubeconfigUnsupported
	}

	key, kContext, err := resolveStatelessRequestContext(r, supplied)
	if err != nil {
		return r, nil, err
	}

	kContext.Internal = true
	if kContext.AuthInfo != nil &&
		kContext.AuthInfo.AuthProvider != nil &&
		kContext.AuthInfo.AuthProvider.Config["idp-certificate-authority"] != "" {
		return r, nil, auth.ErrRequestSuppliedCAFile
	}

	resolved := resolvedClusterContext{key: key, context: kContext}

	return r.WithContext(context.WithValue(r.Context(), resolvedClusterContextKey{}, resolved)), kContext, nil
}

// requireUserAuthentication runs before cluster handlers and the response
// cache. Kubernetes validates the user's token and applies that user's RBAC.
// Authorization is reserved for one Kubernetes Bearer credential; ingress
// Basic-auth deployments must strip their upstream Basic header after
// authenticating the UI while retaining Headlamp's session cookie.
func (c *HeadlampConfig) requireUserAuthentication(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pathTemplate, _ := mux.CurrentRoute(r).GetPathTemplate()

		clusterName := requestClusterName(r, pathTemplate)
		if clusterName == "" {
			next.ServeHTTP(w, r)
			return
		}

		if strings.HasSuffix(pathTemplate, "/clusters/{clusterName}/set-token") {
			next.ServeHTTP(w, r)
			return
		}

		isHelmRequest := strings.HasSuffix(pathTemplate, helmRouteTemplate)

		r, kContext, ok := c.resolveAuthenticationContext(w, r, clusterName, isHelmRequest)
		if !ok {
			return
		}

		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			processWebSocketProtocolHeader(r)
		}

		authorization := strings.TrimSpace(r.Header.Get("Authorization"))

		originalHeaderInvalid, _ := r.Context().Value(invalidHelmAuthorizationKey{}).(bool)

		currentHeaderInvalid := authorization != "" && !validBearerAuthorization(r)

		proxyOwnedAuthorization := c.ProxyAuthEnabled &&
			strings.EqualFold(strings.TrimSpace(c.ProxyAuthTokenHeader), "Authorization") &&
			c.proxyAuthToken(r) != ""
		if kContext != nil &&
			isHelmRequest &&
			(originalHeaderInvalid || currentHeaderInvalid) &&
			!proxyOwnedAuthorization &&
			!c.shouldUseUnsafeServiceAccountTokenForContext(kContext) {
			http.Error(w, "invalid authorization header", http.StatusUnauthorized)
			return
		}

		c.normalizeClusterCredentials(r, clusterName, kContext)

		if kContext.RequiresUserAuthentication() && requestBearerToken(r) == "" {
			http.Error(w, errUserAuthRequired.Error(), http.StatusUnauthorized)
			return
		}

		next.ServeHTTP(w, r)
	})
}

// requestBearerToken returns a non-empty token only for a syntactically valid
// Bearer header. Strict malformed-header rejection is performed separately.
func requestBearerToken(r *http.Request) string {
	authorization := r.Header.Get("Authorization")

	parts := strings.Fields(authorization)
	if len(parts) < 2 || !strings.EqualFold(parts[0], "Bearer") {
		return ""
	}

	return auth.BearerTokenValue(authorization)
}

// validBearerAuthorization reports whether Authorization contains exactly one
// Bearer scheme field and token field.
func validBearerAuthorization(r *http.Request) bool {
	parts := strings.Fields(r.Header.Get("Authorization"))

	return len(parts) == 2 && strings.EqualFold(parts[0], "Bearer")
}

// normalizeClusterCredentials makes cache authorization and cluster handlers use
// the same selected credential, including auth-proxy and cookie authentication.
func (c *HeadlampConfig) normalizeClusterCredentials(r *http.Request, cluster string, k *kubeconfig.Context) {
	if !auth.PreserveSessionExpiry(r, cluster) && k != nil && k.Name != cluster {
		auth.PreserveSessionExpiry(r, k.Name)
	}

	if c.shouldUseUnsafeServiceAccountTokenForContext(k) {
		clearRequestAuthorization(r)
	} else {
		c.setNormalizedRequestToken(r, cluster, k)
	}

	clearConfiguredProxyTokenHeader(r, c.ProxyAuthTokenHeader)
	r.Header.Del("Cookie")
}

// setNormalizedRequestToken selects proxy, header, or browser-cookie
// credentials, records their source, preserves OIDC refresh expiry, and writes
// one normalized Authorization value. It does not store credentials itself.
func (c *HeadlampConfig) setNormalizedRequestToken(
	r *http.Request,
	cluster string,
	k *kubeconfig.Context,
) {
	token := c.proxyAuthToken(r)
	proxyCredential := token != ""

	hasCookie := tokenFromCookie(r, cluster) != ""
	if k != nil && k.Name != cluster {
		hasCookie = hasCookie || tokenFromCookie(r, k.Name) != ""
	}

	// The OIDC middleware hands the shared (broadcast) cookie token on in
	// Authorization: it is a browser cookie credential like the cluster's own.
	cookieCredential := !proxyCredential &&
		(auth.IsSharedTokenRequest(r) ||
			hasCookie &&
				(strings.TrimSpace(r.Header.Get("Authorization")) == "" || auth.IsOIDCRefreshedRequest(r)))
	headerCredential := proxyCredential ||
		(!cookieCredential && strings.TrimSpace(r.Header.Get("Authorization")) != "")

	// The refresh middleware sets Authorization while the request cookie
	// still holds the old token. Only use the cookie as a fallback.
	if token == "" {
		token = c.requestTokenForContext(r, cluster, k)
	}

	if token == "" {
		return
	}

	*r = *r.WithContext(context.WithValue(
		r.Context(),
		requestCredentialSourceKey{},
		map[bool]string{true: "cookie", false: "header"}[cookieCredential],
	))
	if headerCredential {
		auth.EnsureSessionExpiry(r, time.Duration(c.SessionTTL)*time.Second)
	}

	r.Header.Set("Authorization", "Bearer "+token)
}
