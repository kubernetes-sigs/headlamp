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
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/terminal"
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

func decodeRouteClusterName(clusterName string) string {
	return auth.DecodeClusterRouteSegment(clusterName)
}

func decodeEncodedRouteVars(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		vars := mux.Vars(r)

		decodedVars := make(map[string]string, len(vars))
		for name, value := range vars {
			decoded, err := url.PathUnescape(value)
			if err != nil {
				http.Error(w, "invalid route parameter", http.StatusBadRequest)
				return
			}

			if name == "clusterName" {
				decoded = decodeRouteClusterName(decoded)
			}

			decodedVars[name] = decoded
		}

		if len(decodedVars) == 0 {
			next.ServeHTTP(w, r)
			return
		}

		next.ServeHTTP(w, mux.SetURLVars(r, decodedVars))
	})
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

		if strings.HasSuffix(pathTemplate, "/set-token") {
			next.ServeHTTP(w, r)
			return
		}

		r, kContext := c.resolveRequestContext(r, clusterName)
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			processWebSocketProtocolHeader(r)
		}

		token := requestBearerToken(r)

		requestPath := auth.StripBaseURL(r.URL.Path, c.BaseURL)
		if terminal.IsSessionToken(token) && !strings.HasPrefix(requestPath, "/terminal-proxy/") {
			http.Error(w, "terminal session token is not valid for this endpoint", http.StatusUnauthorized)
			return
		}

		if terminal.IsSessionToken(token) &&
			strings.HasPrefix(requestPath, "/terminal-proxy/") &&
			(c.TerminalTokens == nil || !terminalSessionTokenValid(c.TerminalTokens, token, clusterName)) {
			http.Error(w, "terminal session token is invalid or expired", http.StatusUnauthorized)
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

func terminalSessionTokenValid(store *terminal.SessionTokenStore, token, cluster string) bool {
	_, ok := store.Resolve(token, cluster)

	return ok
}

func requestBearerToken(r *http.Request) string {
	authorization := r.Header.Get("Authorization")

	parts := strings.Fields(authorization)
	if len(parts) < 2 || !strings.EqualFold(parts[0], "Bearer") {
		return ""
	}

	return auth.BearerTokenValue(authorization)
}

func (c *HeadlampConfig) resolveTerminalToken(token, cluster string) string {
	if c.TerminalTokens != nil && token != "" {
		if mappedToken, ok := c.TerminalTokens.Resolve(token, cluster); ok {
			return mappedToken
		}
	}

	return token
}

func (c *HeadlampConfig) revokeCurrentTokenRotation(
	r *http.Request,
	cluster, suppliedToken string,
) error {
	token := suppliedToken
	if token == "" {
		token = c.proxyAuthToken(r)
	}

	if token == "" {
		cookieToken, err := auth.GetTokenFromCookie(r, cluster)
		if err == nil {
			token = cookieToken
		}
	}

	credentials := auth.PreviousTokenChain(r.Context(), c.Cache, token)

	if token != "" {
		currentToken := auth.ResolveCurrentToken(r.Context(), c.Cache, token)
		credentials = append(credentials, auth.PreviousTokenChain(r.Context(), c.Cache, currentToken)...)
		credentials = append(credentials, currentToken)
	}

	credentials = uniqueNonEmptyStrings(credentials)

	if err := c.forwardTerminalRevocation(r, cluster, token, credentials...); err != nil {
		return err
	}

	for _, credential := range credentials {
		if c.TerminalTokens != nil {
			c.TerminalTokens.RevokeUserSessions(credential, cluster)
		}

		auth.RevokeTokenLineageForCluster(r.Context(), c.Cache, cluster, credential)
	}

	return nil
}

func uniqueNonEmptyStrings(values []string) []string {
	seen := make(map[string]struct{}, len(values))

	unique := make([]string, 0, len(values))
	for _, value := range values {
		if value == "" {
			continue
		}

		if _, ok := seen[value]; ok {
			continue
		}

		seen[value] = struct{}{}
		unique = append(unique, value)
	}

	return unique
}

func (c *HeadlampConfig) validTerminalRevocationRequest(
	r *http.Request,
	revocationTokens []string,
) bool {
	signature := r.Header.Get("X-Headlamp-Terminal-Revocation-Signature")

	token := requestBearerToken(r)
	if signature == "" || token == "" {
		return false
	}

	key, err := c.terminalIssuerSigningKey(token)
	if err != nil {
		return false
	}

	if c.ClusterTerminalIssuerSigningKeyFile == "" {
		allowed := make(map[string]struct{})
		for _, credential := range auth.PreviousTokenChain(r.Context(), c.Cache, token) {
			allowed[credential] = struct{}{}
		}

		if current := auth.ResolveCurrentToken(r.Context(), c.Cache, token); current != "" {
			allowed[current] = struct{}{}
		}

		for _, credential := range revocationTokens {
			if _, ok := allowed[credential]; !ok {
				return false
			}
		}
	}

	payload := []byte(`{"token":null,"revocationTokens":` +
		string(mustMarshalRevocationTokens(revocationTokens)) + `}`)

	return hmac.Equal([]byte(signature), []byte(signTerminalRevocation(key, payload)))
}

func (c *HeadlampConfig) forwardTerminalRevocation(
	r *http.Request,
	cluster, token string,
	credentials ...string,
) error {
	issuerURLs, err := c.terminalIssuerURLs(r, cluster, append(credentials, token)...)
	if err != nil {
		return err
	}

	seen := make(map[string]struct{}, len(issuerURLs))

	uniqueIssuerURLs := issuerURLs[:0]
	for _, issuerURL := range issuerURLs {
		normalized := strings.TrimRight(strings.TrimSpace(issuerURL), "/")
		if normalized == "" {
			continue
		}

		if _, ok := seen[normalized]; ok {
			continue
		}

		seen[normalized] = struct{}{}
		uniqueIssuerURLs = append(uniqueIssuerURLs, normalized)
	}

	for _, configuredURL := range strings.Split(c.ClusterTerminalTrustedIssuerURLs, ",") {
		normalized := strings.TrimRight(strings.TrimSpace(configuredURL), "/")
		if normalized == "" {
			continue
		}

		if _, ok := seen[normalized]; ok {
			continue
		}

		seen[normalized] = struct{}{}
		uniqueIssuerURLs = append(uniqueIssuerURLs, normalized)
	}

	issuerURLs = uniqueIssuerURLs

	if len(issuerURLs) == 0 || token == "" {
		return nil
	}

	for _, issuerURL := range issuerURLs {
		if err := c.forwardTerminalRevocationToIssuer(
			r,
			issuerURL,
			cluster,
			token,
			credentials,
		); err != nil {
			return err
		}
	}

	return nil
}

//nolint:funlen // Builds TLS trust, authenticates, and executes issuer revocation.
func (c *HeadlampConfig) forwardTerminalRevocationToIssuer(
	r *http.Request,
	issuerURL, cluster, token string,
	credentials []string,
) error {
	parsedIssuer, err := url.Parse(issuerURL)

	if err != nil || parsedIssuer.Scheme != httpsScheme || parsedIssuer.Host == "" {
		return fmt.Errorf("invalid terminal issuer URL %q", issuerURL)
	}

	trustedIssuer, err := c.terminalBackendURL()
	if err != nil {
		return fmt.Errorf("resolving trusted terminal issuer: %w", err)
	}

	trusted := strings.TrimRight(issuerURL, "/") == strings.TrimRight(trustedIssuer, "/")
	for _, configuredURL := range strings.Split(c.ClusterTerminalTrustedIssuerURLs, ",") {
		if strings.TrimRight(strings.TrimSpace(configuredURL), "/") == strings.TrimRight(issuerURL, "/") {
			trusted = true
			break
		}
	}

	if !trusted {
		return fmt.Errorf("terminal issuer %q is not configured", issuerURL)
	}

	targetURL := strings.TrimRight(issuerURL, "/") +
		"/clusters/" + auth.EncodeClusterRouteSegment(cluster) + "/set-token"
	payload := []byte(`{"token":null,"revocationTokens":` +
		string(mustMarshalRevocationTokens(credentials)) + `}`)

	revokeReq, err := http.NewRequestWithContext( //nolint:gosec,nolintlint // Destination is allow-listed.
		r.Context(),
		http.MethodPost,
		targetURL,
		bytes.NewReader(payload),
	)
	if err != nil {
		return fmt.Errorf("creating terminal revocation request: %w", err)
	}

	revokeReq.Header.Set("Content-Type", "application/json")
	revokeReq.Header.Set("Authorization", "Bearer "+token)
	revokeReq.Header.Set("X-Headlamp-Internal-Terminal-Revoke", "1")

	signingKey, err := c.terminalIssuerSigningKey(token)
	if err != nil {
		return err
	}

	revokeReq.Header.Set(
		"X-Headlamp-Terminal-Revocation-Signature",
		signTerminalRevocation(signingKey, payload),
	)

	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}

	if c.ClusterTerminalCACertFile != "" {
		caData, readErr := os.ReadFile(c.ClusterTerminalCACertFile) //nolint:gosec,nolintlint // Operator-configured CA.
		if readErr != nil {
			return fmt.Errorf("reading terminal issuer CA: %w", readErr)
		}

		roots, rootsErr := x509.SystemCertPool()
		if rootsErr != nil {
			roots = x509.NewCertPool()
		}

		if !roots.AppendCertsFromPEM(caData) {
			return errors.New("terminal issuer CA contains no certificates")
		}

		transport.TLSClientConfig.RootCAs = roots
	}

	client := &http.Client{
		Transport: transport,
		Timeout:   15 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	resp, err := client.Do(revokeReq) //nolint:gosec,nolintlint // Redirects disabled and destination allow-listed.
	if err != nil {
		return fmt.Errorf("revoking terminal sessions at issuer: %w", err)
	}

	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return fmt.Errorf("terminal issuer revocation returned %d", resp.StatusCode)
	}

	return nil
}

func mustMarshalRevocationTokens(tokens []string) []byte {
	encoded, err := json.Marshal(tokens)
	if err != nil {
		return []byte("[]")
	}

	return encoded
}

func signTerminalRevocation(key, payload []byte) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write(payload)

	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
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

	if strings.HasPrefix(auth.StripBaseURL(r.URL.Path, c.BaseURL), "/terminal-proxy/") {
		token = c.resolveTerminalToken(token, cluster)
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
