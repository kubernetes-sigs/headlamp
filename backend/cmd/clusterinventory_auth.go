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
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
)

var errUserAuthRequired = errors.New("user authentication is required for this OIDC connection")

type requestCredentialSourceKey struct{}

func isBrowserCookieCredential(r *http.Request) bool {
	source, ok := r.Context().Value(requestCredentialSourceKey{}).(string)

	return !ok || source == "cookie"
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

// requireUserAuthentication runs before cluster handlers and the response
// cache. Kubernetes validates the user's token and applies that user's RBAC.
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

		r, kContext := c.resolveRequestContext(r, clusterName)
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			processWebSocketProtocolHeader(r)
		}

		c.normalizeClusterCredentials(r, clusterName, kContext)

		if kContext.RequiresUserAuthentication() && requestBearerToken(r) == "" {
			http.Error(w, errUserAuthRequired.Error(), http.StatusUnauthorized)
			return
		}

		next.ServeHTTP(w, r)
	})
}

func requestBearerToken(r *http.Request) string {
	authorization := r.Header.Get("Authorization")

	parts := strings.Fields(authorization)
	if len(parts) < 2 || !strings.EqualFold(parts[0], "Bearer") {
		return ""
	}

	return auth.BearerTokenValue(authorization)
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

func (c *HeadlampConfig) setNormalizedRequestToken(
	r *http.Request,
	cluster string,
	k *kubeconfig.Context,
) {
	proxyCredential := c.proxyAuthToken(r) != ""

	hasCookie := tokenFromCookie(r, cluster) != ""
	if k != nil && k.Name != cluster {
		hasCookie = hasCookie || tokenFromCookie(r, k.Name) != ""
	}

	cookieCredential := !proxyCredential &&
		hasCookie &&
		(strings.TrimSpace(r.Header.Get("Authorization")) == "" || auth.IsOIDCRefreshedRequest(r))
	headerCredential := proxyCredential ||
		(!cookieCredential && strings.TrimSpace(r.Header.Get("Authorization")) != "")

	token := c.clusterRequestToken(r, cluster, k)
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

// clusterRequestToken returns the user's token for a request to cluster, through
// context k: the auth proxy's token, then a Bearer Authorization header, then the
// cluster's cookie. It returns "" when k uses the service account token instead.
func (c *HeadlampConfig) clusterRequestToken(r *http.Request, cluster string, k *kubeconfig.Context) string {
	if c.shouldUseUnsafeServiceAccountTokenForContext(k) {
		return ""
	}

	if token := c.proxyAuthToken(r); token != "" {
		return token
	}

	// The refresh middleware sets Authorization while the request cookie
	// still holds the old token. Only use the cookie as a fallback.
	return c.requestTokenForContext(r, cluster, k)
}
