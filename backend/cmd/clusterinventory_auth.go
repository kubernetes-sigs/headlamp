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

type (
	requestCredentialSourceKey   struct{}
	staleStatelessOwnerCookieKey struct{}
)

func isBrowserCookieCredential(r *http.Request) bool {
	source, ok := r.Context().Value(requestCredentialSourceKey{}).(string)

	return !ok || source == "cookie"
}

func requestRequiresStatelessOwnerCookie(r *http.Request) bool {
	resolved, ok := r.Context().Value(
		resolvedClusterContextKey{},
	).(resolvedClusterContext)

	return ok && resolved.context != nil &&
		resolved.context.SharedDynamicCluster &&
		resolved.context.ConnectionID != ""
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
) (*http.Request, *kubeconfig.Context, error) {
	if mux.Vars(r)["clusterName"] == "" {
		// The legacy drain status route names its cluster in the query.
		kContext, err := c.KubeConfigStore.GetContext(clusterName)
		if err != nil {
			return r, nil, nil
		}

		return r, kContext, nil
	}

	contextKey, err := c.getContextKeyForRequest(r)
	if err != nil {
		return r, nil, err
	}

	contextKey, kContext, err := c.getContextWithWebSocketFallback(r, contextKey)
	if err != nil {
		if explicit, _ := r.Context().Value(
			explicitWebSocketCapabilityKey{},
		).(bool); explicit {
			return r, nil, err
		}

		return r, nil, nil
	}

	kContext = c.revalidateDynamicCredentialBinding(kContext, clusterName)

	resolved := resolvedClusterContext{key: contextKey, context: kContext}

	return r.WithContext(context.WithValue(r.Context(), resolvedClusterContextKey{}, resolved)), kContext, nil
}

// requireUserAuthentication runs before cluster handlers and the response
// cache. Kubernetes validates the user's token and applies that user's RBAC.
//
//nolint:funlen // The authenticated resolution, normalization, and error mapping are one boundary.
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

		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			processWebSocketProtocolHeader(r)
		}

		resolvedRequest, kContext, err := c.resolveRequestContext(r, clusterName)
		r = resolvedRequest

		if err != nil {
			switch {
			case errors.Is(err, errDynamicOwnerUnavailable):
				http.Error(w, "authentication service unavailable", http.StatusServiceUnavailable)
			case errors.Is(err, errDynamicOwnerAuthentication),
				errors.Is(err, errDynamicOwnerTokenRequired):
				http.Error(w, "authentication required", http.StatusUnauthorized)
			default:
				http.Error(w, "invalid request context", http.StatusBadRequest)
			}

			return
		}

		reconnectRequired := auth.MultiplexerReconnectRequired(r, clusterName)

		if kContext != nil && kContext.SharedDynamicCluster && kContext.OwnerID != "" {
			connectionID := kContext.ConnectionID
			if connectionID == "" {
				connectionID = kContext.OwnerID
			}

			auth.SetMultiplexerOwnerCookie(
				w, r, clusterName, connectionID, c.BaseURL, c.SessionTTL)
		} else if auth.GetMultiplexerOwnerCookie(r, clusterName) != "" {
			reconnectRequired = true

			auth.ClearMultiplexerOwnerCookie(w, r, clusterName, c.BaseURL)
		}

		if reconnectRequired {
			*r = *r.WithContext(context.WithValue(
				r.Context(), staleStatelessOwnerCookieKey{}, true))
		}

		c.normalizeClusterCredentials(r, clusterName, kContext)

		sharedDynamic := kContext != nil &&
			kContext.Source == kubeconfig.DynamicCluster &&
			kContext.SharedDynamicCluster &&
			c.UseInCluster

		if !sharedDynamic && kContext.RequiresUserAuthentication() && requestBearerToken(r) == "" {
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

	switch {
	case c.UseInCluster && k != nil && k.Source == kubeconfig.DynamicCluster &&
		k.SharedDynamicCluster &&
		!k.ForwardRequestCredentials:
		// Dynamic destinations are selected by the caller (and, in shared
		// mode, scoped by an independently authenticated owner). Never attach
		// the trusted Headlamp login credential to that untrusted authority.
		clearRequestAuthorization(r)
	case c.shouldUseUnsafeServiceAccountTokenForContext(k):
		clearRequestAuthorization(r)
	default:
		c.setNormalizedRequestToken(r, cluster, k)
	}

	clearConfiguredProxyTokenHeader(r, c.ProxyAuthTokenHeader)
	r.Header.Del("KUBECONFIG")
	r.Header.Del("Cookie")
}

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

	cookieCredential := !proxyCredential &&
		hasCookie &&
		(strings.TrimSpace(r.Header.Get("Authorization")) == "" || auth.IsOIDCRefreshedRequest(r))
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
