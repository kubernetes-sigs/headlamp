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

package auth

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

// OIDCTokenRefreshConfig holds the configuration needed by the OIDC token
// refresh middleware. It is a subset of the full HeadlampConfig, containing
// only the fields relevant to authentication and token lifecycle.
type OIDCTokenRefreshConfig struct {
	KubeConfigStore              kubeconfig.ContextStore
	Cache                        cache.Cache[interface{}]
	Telemetry                    *telemetry.Telemetry
	TelemetryHandler             *telemetry.RequestHandler
	Metrics                      *telemetry.Metrics
	OidcUseAccessToken           bool
	OidcIdpIssuerURL             string
	OidcValidatorIdpIssuerURL    string
	BaseURL                      string
	SessionTTL                   int
	UseInCluster                 bool
	UnsafeUseServiceAccountToken bool
	ResolveContext               func(*http.Request, string) (*kubeconfig.Context, error)
}

// oidcMiddlewareRoute is the api.route attribute value used by the OIDC token
// refresh middleware for telemetry. It is also the span/operation name.
const oidcMiddlewareRoute = "OIDCTokenRefreshMiddleware"

// isClearRefreshTokenRoute reports whether the request is the best-effort
// logout cleanup route, POST /clusters/{cluster}/clear-refresh-token
// (handleClearRefreshToken). The OIDC refresh middleware must not run on it: a
// refresh there could rotate the cached refresh token between the client's
// cookie being read and the cleanup handler deleting the entry for that
// cookie's (pre-rotation) token, leaving the newly-rotated entry behind
// uncleaned. The match is exact so Kubernetes requests that merely end in
// "/clear-refresh-token", such as a Secret with that name, are still refreshed.
func isClearRefreshTokenRoute(r *http.Request, baseURL string) bool {
	if r.Method != http.MethodPost {
		return false
	}

	parts := strings.Split(strings.TrimPrefix(StripBaseURL(r.URL.Path, baseURL), "/"), "/")

	return len(parts) == 3 && parts[0] == "clusters" && parts[1] != "" && parts[2] == "clear-refresh-token"
}

// SetTokenFromCookie retrieves a token from the request cookie and sets
// it as the Authorization header.
func SetTokenFromCookie(r *http.Request, clusterName string) {
	tokenFromCookie, err := GetTokenFromCookie(r, clusterName)
	if err == nil && tokenFromCookie != "" {
		r.Header.Set("Authorization", fmt.Sprintf("Bearer %s", tokenFromCookie))
	}
}

// NewOIDCTokenRefreshMiddleware creates an HTTP middleware that checks whether
// the incoming request carries an OIDC token that is about to expire and, if
// so, refreshes it transparently using the configured OIDC provider.
//
//nolint:funlen,gocognit // Middleware handles token inspection, refresh lifecycle, cookie mutation, and telemetry
func NewOIDCTokenRefreshMiddleware(config OIDCTokenRefreshConfig) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := r.Context()
			start := time.Now()
			// status is captured by the deferred RecordDuration below. Each early-return
			// branch sets it before calling next.ServeHTTP. The happy path leaves it as
			// "success".
			status := "success"

			var span trace.Span
			if config.Telemetry != nil {
				_, span = telemetry.CreateSpan(ctx, r, "auth", oidcMiddlewareRoute)

				config.TelemetryHandler.RecordEvent(span, "Middleware started")

				defer span.End()
			}

			defer func() {
				config.TelemetryHandler.RecordDuration(ctx, start,
					attribute.String("api.route", oidcMiddlewareRoute),
					attribute.String("status", status))
			}()

			if config.shouldSkipOIDCRefresh(w, r, span, &status, next) {
				return
			}

			if headers, supplied := r.Header["Authorization"]; supplied &&
				(len(headers) != 1 || BearerTokenValue(headers[0]) == "") {
				status = "invalid_credentials"

				logger.Log(logger.LevelWarn, nil, nil, "rejecting invalid supplied authorization before OIDC refresh")
				http.Error(w, "invalid supplied authorization", http.StatusUnauthorized)

				return
			}

			cluster, token := ParseClusterAndTokenWithBaseURL(r, config.BaseURL)
			if config.shouldBypassOIDCRefresh(cluster, token, w, r, span, &status, next) {
				return
			}

			if !IsTokenAboutToExpire(token) {
				config.TelemetryHandler.RecordEvent(span, "Token not about to expire, skipping refresh")

				status = "token_valid"

				next.ServeHTTP(w, r)

				return
			}

			var (
				kContext *kubeconfig.Context
				err      error
			)
			if config.ResolveContext != nil {
				kContext, err = config.ResolveContext(r, cluster)
			} else {
				kContext, err = config.KubeConfigStore.GetContext(cluster)
			}

			if config.handleGetContextError(err, cluster, w, r, span, ctx, &status, next) {
				return
			}

			if config.shouldUseUnsafeServiceAccountTokenForContext(kContext) {
				config.TelemetryHandler.RecordEvent(span, "Using service account token, skipping OIDC refresh")

				status = "service_account_token"

				next.ServeHTTP(w, r)

				return
			}

			oidcAuthConfig, err := kContext.OidcConfig()
			if config.handleOIDCAuthConfigError(err, w, r, span, &status, next) {
				return
			}

			authorizationBeforeRefresh := r.Header.Get("Authorization")
			RefreshAndSetToken(RefreshAndSetTokenParams{
				Ctx:                       ctx,
				OIDCAuthConfig:            oidcAuthConfig,
				Cache:                     config.Cache,
				Token:                     token,
				Cluster:                   cluster,
				Span:                      span,
				Writer:                    w,
				Request:                   r,
				TelemetryHandler:          config.TelemetryHandler,
				OIDCUseAccessToken:        config.OidcUseAccessToken,
				OIDCIdpIssuerURL:          config.OidcIdpIssuerURL,
				OIDCValidatorIdpIssuerURL: config.OidcValidatorIdpIssuerURL,
				BaseURL:                   config.BaseURL,
				SessionTTL:                config.SessionTTL,
			})

			authorizationAfterRefresh := r.Header.Get("Authorization")
			if authorizationAfterRefresh != "" && authorizationAfterRefresh != authorizationBeforeRefresh {
				MarkOIDCRefreshedRequest(r)
			}

			next.ServeHTTP(w, r)
		})
	}
}

// shouldUseUnsafeServiceAccountToken reports whether the config is running
// in-cluster with unsafe service account token usage enabled.
func (c *OIDCTokenRefreshConfig) shouldUseUnsafeServiceAccountToken() bool {
	return c.UseInCluster && c.UnsafeUseServiceAccountToken
}

// shouldUseUnsafeServiceAccountTokenForContext reports whether the configured
// cluster context should use its in-cluster service account token instead of
// going through the OIDC refresh flow.
func (c *OIDCTokenRefreshConfig) shouldUseUnsafeServiceAccountTokenForContext(
	kContext *kubeconfig.Context,
) bool {
	return c.shouldUseUnsafeServiceAccountToken() && kContext.UsesInClusterServiceAccountToken()
}

// shouldSkipOIDCRefresh checks whether the request path is not a cluster
// request and, if so, passes it through to the next handler without
// attempting an OIDC refresh. It returns true when the request was skipped.
func (c *OIDCTokenRefreshConfig) shouldSkipOIDCRefresh(
	w http.ResponseWriter, r *http.Request, span trace.Span,
	status *string, next http.Handler,
) bool {
	// Use URL.Path rather than URL.String() so query parameters do not affect
	// whether this is a cluster request.
	if !strings.HasPrefix(StripBaseURL(r.URL.Path, c.BaseURL), "/clusters/") ||
		isClearRefreshTokenRoute(r, c.BaseURL) {
		c.TelemetryHandler.RecordEvent(span, "Not a cluster request or is the cleanup route, skipping OIDC refresh")

		*status = "skipped"

		next.ServeHTTP(w, r)

		return true
	}

	return false
}

// shouldBypassOIDCRefresh checks whether the cluster name or token is empty
// and, if so, passes the request through to the next handler. It returns
// true when the refresh was bypassed.
func (c *OIDCTokenRefreshConfig) shouldBypassOIDCRefresh(
	cluster, token string, w http.ResponseWriter, r *http.Request,
	span trace.Span, status *string, next http.Handler,
) bool {
	if cluster == "" || token == "" {
		c.TelemetryHandler.RecordEvent(span, "Missing cluster or token, bypassing OIDC refresh")

		*status = "missing"

		next.ServeHTTP(w, r)

		return true
	}

	return false
}

// handleGetContextError checks whether a kubeconfig context lookup failed
// and, on error, logs it, records telemetry, and passes the request through
// to the next handler. It returns true when an error was handled.
func (c *OIDCTokenRefreshConfig) handleGetContextError(
	err error, cluster string, w http.ResponseWriter, r *http.Request,
	span trace.Span, ctx context.Context, status *string, next http.Handler,
) bool {
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{clusterLogField: cluster},
			err, "failed to get context")

		c.TelemetryHandler.RecordError(span, err, "Failed to get context")
		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error", "get_context_failure"))

		*status = "get_context_failure"

		next.ServeHTTP(w, r)

		return true
	}

	return false
}

// handleOIDCAuthConfigError checks whether an OIDC auth config lookup failed
// and, on error, records a telemetry event and passes the request through to
// the next handler. It returns true when an error was handled.
func (c *OIDCTokenRefreshConfig) handleOIDCAuthConfigError(
	err error, w http.ResponseWriter, r *http.Request, span trace.Span,
	status *string, next http.Handler,
) bool {
	if err != nil {
		c.TelemetryHandler.RecordEvent(span, "OIDC auth not enabled for cluster")

		*status = "oidc_auth_not_enabled"

		next.ServeHTTP(w, r)

		return true
	}

	return false
}
