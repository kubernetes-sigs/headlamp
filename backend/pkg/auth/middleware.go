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
	// OidcUseTokenBroadcast enables reading the shared (broadcast) token and
	// handing it on; off, the middleware only strips the shared cookies.
	OidcUseTokenBroadcast bool
}

// oidcMiddlewareRoute is the api.route attribute value used by the OIDC token
// refresh middleware for telemetry. It is also the span/operation name.
const oidcMiddlewareRoute = "OIDCTokenRefreshMiddleware"

// SetTokenFromCookie retrieves a token from the request cookie and sets
// it as the Authorization header.
func SetTokenFromCookie(r *http.Request, clusterName string) {
	tokenFromCookie, err := GetTokenFromCookie(r, clusterName)
	if err == nil && tokenFromCookie != "" {
		r.Header.Set("Authorization", fmt.Sprintf("Bearer %s", tokenFromCookie))
	}
}

// sharedTokenResolver returns the resolver for the request's cluster, backed by
// its lazily loaded context, or nil without token broadcast: then there is no
// shared token to read.
func (c *OIDCTokenRefreshConfig) sharedTokenResolver(load func() *kubeconfig.Context) SharedTokenKeyResolver {
	if !c.OidcUseTokenBroadcast {
		return nil
	}

	return func(name string) (string, string, bool) {
		kContext := load()
		if kContext == nil || kContext.Name != name {
			return "", "", false
		}

		issuer, clientID, ok := SharedTokenIdentity(kContext)
		if !ok {
			return "", "", false
		}

		return SharedTokenKey(issuer, clientID), LogoutMarkerName(LogoutMarkerID(kContext)), true
	}
}

// webSocketBearerProtocolPrefix marks the WebSocket subprotocol that carries a bearer token.
const webSocketBearerProtocolPrefix = "base64url.bearer.authorization.k8s.io." // #nosec G101

// suppliesCredential reports whether the request names its own credential: an
// Authorization header, or a bearer token in the subprotocol of a WebSocket
// request. The shared token is neither read nor refreshed for such a request.
func suppliesCredential(r *http.Request) bool {
	if strings.TrimSpace(r.Header.Get("Authorization")) != "" {
		return true
	}

	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return false
	}

	// All header lines: the backend token middleware joins them further on.
	for _, protocol := range strings.Split(strings.Join(r.Header.Values("Sec-WebSocket-Protocol"), ","), ",") {
		token, ok := strings.CutPrefix(strings.TrimSpace(protocol), webSocketBearerProtocolPrefix)
		if ok && token != "" {
			return true
		}
	}

	return false
}

// handOff returns the handler requests are passed on to. When the token was
// read from the shared cookie, it puts it in the Authorization header, unless a
// refresh already put the renewed one there, along with its session expiry, and
// marks the request (IsSharedTokenRequest) so it is still treated as a cookie
// credential. Then it strips the shared token cookies, with the flag on or off.
func handOff(inner http.Handler, token, sharedKey *string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if *sharedKey != "" {
			if r.Header.Get("Authorization") == "" {
				r.Header.Set("Authorization", "Bearer "+*token)
			}

			if _, ok := r.Context().Value(sessionExpiryContextKey{}).(time.Time); !ok {
				if expiry, ok := sharedTokenSessionExpiry(r, *sharedKey); ok {
					setRequestSessionExpiry(r, expiry)
				}
			}

			*r = *r.WithContext(context.WithValue(r.Context(), sharedTokenRequestKey{}, *sharedKey))
		}

		StripSharedTokenCookies(r)
		inner.ServeHTTP(w, r)
	})
}

type sharedTokenRequestKey struct{}

// IsSharedTokenRequest reports whether the OIDC middleware put the shared token
// in this request's Authorization header: like the cluster's own cookie, it is
// a browser cookie credential, not one supplied by an external caller.
func IsSharedTokenRequest(r *http.Request) bool {
	key, _ := r.Context().Value(sharedTokenRequestKey{}).(string)

	return key != ""
}

// SharedTokenAllowedFor reports whether the context the request is finally
// sent to may still receive the shared token that authorized it. The handlers
// resolve the cluster again after this middleware, and a context replaced in
// between (for example by a dynamic cluster upload) must not get the token.
func SharedTokenAllowedFor(r *http.Request, kCtx *kubeconfig.Context) bool {
	key, _ := r.Context().Value(sharedTokenRequestKey{}).(string)
	issuer, clientID, ok := SharedTokenIdentity(kCtx)

	return key != "" && ok && SharedTokenKey(issuer, clientID) == key
}

// NewOIDCTokenRefreshMiddleware creates an HTTP middleware that checks whether
// the incoming request carries an OIDC token that is about to expire and, if
// so, refreshes it transparently using the configured OIDC provider. It is the
// common entry point of every <baseURL>/clusters/{cluster}/ route, so it also
// owns the hand-off of the shared token (handOff).
//
//nolint:funlen,gocognit // Middleware handles token inspection, refresh lifecycle, cookie mutation, and telemetry
func NewOIDCTokenRefreshMiddleware(config OIDCTokenRefreshConfig) func(http.Handler) http.Handler {
	return func(inner http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := r.Context()
			start := time.Now()
			// status is captured by the deferred RecordDuration below. Each early-return
			// branch sets it before calling next.ServeHTTP. The happy path leaves it as
			// "success".
			status := "success"

			cluster := clusterFromPath(r.URL.Path, config.BaseURL)

			// The token is resolved once (below) and handed to the next handler; a
			// refresh updates the Authorization header itself. sharedKey records
			// that it came from the shared cookie, which the refresh then renews.
			var token, sharedKey string

			// The context is loaded at most once per request, and only once a token
			// or a shared cookie makes it necessary: the resolver loads it lazily.
			var (
				kContext  *kubeconfig.Context
				ctxErr    error
				ctxLoaded bool
			)

			loadContext := func() {
				if ctxLoaded {
					return
				}

				if config.ResolveContext != nil {
					kContext, ctxErr = config.ResolveContext(r, cluster)
				} else {
					kContext, ctxErr = config.KubeConfigStore.GetContext(cluster)
				}

				ctxLoaded = true
			}

			resolve := config.sharedTokenResolver(func() *kubeconfig.Context {
				loadContext()

				return kContext
			})
			if suppliesCredential(r) {
				resolve = nil
			}

			next := handOff(inner, &token, &sharedKey)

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

			token, sharedKey = requestToken(r, cluster, resolve)
			if config.shouldBypassOIDCRefresh(cluster, token, w, r, span, &status, next) {
				return
			}

			if !IsTokenAboutToExpire(token) {
				config.TelemetryHandler.RecordEvent(span, "Token not about to expire, skipping refresh")

				status = "token_valid"

				next.ServeHTTP(w, r)

				return
			}

			loadContext()

			if config.handleGetContextError(ctxErr, cluster, w, r, span, ctx, &status, next) {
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
				SharedTokenKey:            sharedKey,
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
	if !strings.HasPrefix(StripBaseURL(r.URL.Path, c.BaseURL), "/clusters/") {
		c.TelemetryHandler.RecordEvent(span, "Not a cluster request, skipping OIDC refresh")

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
