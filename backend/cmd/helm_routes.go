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
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/helm"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/tools/clientcmd"
)

// helmRouteTemplate is the Helm API route template below Headlamp's BaseURL.
// Registered templates include the BaseURL, so callers match it as a suffix.
const helmRouteTemplate = "/clusters/{clusterName}/helm/{.*}"

// isHelmRequestPath reports whether requestPath addresses the selected
// cluster's Helm route after removing Headlamp's configured BaseURL.
func isHelmRequestPath(baseURL, requestPath, clusterName string) bool {
	pathWithoutBaseURL := k8cache.StripBaseURL(requestPath, baseURL)
	helmPrefix := "/clusters/" + clusterName + "/helm/"

	return strings.HasPrefix(pathWithoutBaseURL, helmPrefix)
}

// isAnyClusterHelmRequestPath reports whether requestPath addresses any
// cluster's Helm route after removing Headlamp's configured BaseURL. It serves
// middleware that runs before routing has selected a cluster.
func isAnyClusterHelmRequestPath(baseURL, requestPath string) bool {
	clusterPath, ok := strings.CutPrefix(k8cache.StripBaseURL(requestPath, baseURL), "/clusters/")
	if !ok {
		return false
	}

	clusterName, _, _ := strings.Cut(clusterPath, "/")

	return clusterName != "" && isHelmRequestPath(baseURL, requestPath, clusterName)
}

// getHelmHandler returns the base handler used to derive request-scoped Helm
// handlers: the configured one, or a new handler over the process-default Helm
// settings. It does not apply user or connection isolation itself.
func getHelmHandler(c *HeadlampConfig, w http.ResponseWriter, r *http.Request) (*helm.Handler, error) {
	ctx := r.Context()
	start := time.Now()

	_, span := telemetry.CreateSpan(ctx, r, "headlamp-server", "getHelmHandler")
	c.TelemetryHandler.RecordEvent(span, "Get helm handler started")

	defer span.End()

	c.TelemetryHandler.RecordRequestCount(ctx, r)

	clusterName := mux.Vars(r)["clusterName"]
	telemetry.AddSpanAttributes(ctx, attribute.String("clusterName", clusterName))

	helmHandler := c.helmHandler
	if helmHandler == nil {
		var err error

		helmHandler, err = helm.NewHandler(c.Cache)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{"clusterName": clusterName},
				err, "failed to create helm handler")
			c.TelemetryHandler.RecordError(span, err, "failed to create helm handler")
			c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error", "helm handler creation failure"))
			c.TelemetryHandler.RecordDuration(ctx, start, attribute.String("status", "failure"))
			http.Error(w, "failed to create helm handler", http.StatusInternalServerError)

			return nil, err
		}
	}

	c.TelemetryHandler.RecordDuration(ctx, start, attribute.String("status", "success"))
	c.TelemetryHandler.RecordEvent(span, "Successfully created helm handler")

	return helmHandler, nil
}

// handleClusterHelm registers the authenticated Helm route surface and derives
// all repository and release operations from the verified request scope.
func handleClusterHelm(c *HeadlampConfig, router *mux.Router) {
	router.PathPrefix(helmRouteTemplate).Handler(
		c.authenticatedHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := r.Context()
			path := r.URL.Path
			clusterName := mux.Vars(r)["clusterName"]

			_, span := telemetry.CreateSpan(ctx, r, "helm", "handleClusterHelm",
				attribute.String("cluster", clusterName),
			)

			c.TelemetryHandler.RecordEvent(span, "Starting Helm operation request")
			defer span.End()

			c.TelemetryHandler.RecordRequestCount(ctx, r, attribute.String("cluster", clusterName))

			helmHandler, err := getHelmHandler(c, w, r)
			if err != nil {
				c.handleError(w, ctx, span, err, "failed to get helm handler", http.StatusForbidden)
				return
			}

			c.dispatchHelmRoute(ctx, span, w, r, path, clusterName, helmHandler)
		})))
}

// helmContextForRequest returns an attached context when middleware already
// resolved the connection. If a dynamic KUBECONFIG is supplied, its errors and
// missing requested context are propagated rather than falling back to a
// same-name registered connection that may have different trust or credentials.
// In-cluster servers reject a supplied KUBECONFIG before parsing it, and any
// other dynamic cluster once resolved.
func (c *HeadlampConfig) helmContextForRequest(
	r *http.Request,
	clusterName string,
) (*kubeconfig.Context, error) {
	if resolved, ok := r.Context().Value(resolvedClusterContextKey{}).(resolvedClusterContext); ok {
		if resolved.context == nil {
			return nil, errors.New("resolved cluster context is nil")
		}

		if err := c.rejectInClusterDynamicHelmContext(resolved.context); err != nil {
			return nil, err
		}

		return resolved.context, nil
	}

	if supplied := r.Header.Get("KUBECONFIG"); supplied != "" && c.EnableDynamicClusters {
		if c.UseInCluster {
			return nil, errHelmRequestKubeconfigUnsupported
		}

		_, kContext, err := resolveStatelessRequestContext(r, supplied)
		if err != nil {
			return nil, fmt.Errorf("resolve supplied kubeconfig: %w", err)
		}

		return kContext, nil
	}

	kContext, err := c.KubeConfigStore.GetContext(clusterName)
	if err != nil {
		return nil, err
	}

	if err := c.rejectInClusterDynamicHelmContext(kContext); err != nil {
		return nil, err
	}

	return kContext, nil
}

// rejectInClusterDynamicHelmContext refuses dynamic clusters on in-cluster
// servers. Requests rather than the operator supply their kubeconfigs, whether
// with the current request or an earlier one, so verifying the caller would
// contact a server a caller chose.
func (c *HeadlampConfig) rejectInClusterDynamicHelmContext(kContext *kubeconfig.Context) error {
	if c.UseInCluster && kContext.Source == kubeconfig.DynamicCluster {
		return errHelmRequestKubeconfigUnsupported
	}

	return nil
}

// applyHelmRequestToken promotes the effective request credential and writes a
// sanitized response for unsupported request-selected CA files or setup errors.
func (c *HeadlampConfig) applyHelmRequestToken(
	ctx context.Context,
	span trace.Span,
	w http.ResponseWriter,
	r *http.Request,
	clusterName string,
	kContext *kubeconfig.Context,
) bool {
	err := auth.ApplyHelmRequestTokenToContext(r, clusterName, kContext)
	if err == nil {
		return true
	}

	status := http.StatusBadRequest
	c.handleError(
		w,
		ctx,
		span,
		safeHelmVerificationError(err, status),
		"failed to preserve connection settings",
		status,
	)

	return false
}

// acceptHelmBearerToken rejects caller-verification routes that lack a current
// Bearer after cookie/proxy normalization. Unsafe service-account mode and
// routes without verification return true without requiring a user token.
func (c *HeadlampConfig) acceptHelmBearerToken(
	ctx context.Context,
	span trace.Span,
	w http.ResponseWriter,
	r *http.Request,
	verifyUser, requireBearerToken bool,
) bool {
	if !verifyUser || !requireBearerToken || requestBearerToken(r) != "" {
		return true
	}

	c.handleError(
		w,
		ctx,
		span,
		errors.New("no authentication token provided"),
		"failed to get token",
		http.StatusUnauthorized,
	)

	return false
}

// resolveHelmContextAndUser resolves and copies the selected connection,
// applies request credentials, and returns its authoritative username and the
// request callers must use afterward (impersonation attaches the verified
// identity's expiry to a new request context; every other path returns r
// unchanged). On failure it writes a sanitized response: 404 for context
// errors, 401 for malformed/invalid callers, 403 for denial, 503 for identity
// outages, or 400 for unsupported caller-selected credential files or
// in-cluster dynamic clusters. It returns false after writing, and callers
// must stop dispatch.
func (c *HeadlampConfig) resolveHelmContextAndUser(
	ctx context.Context,
	span trace.Span,
	w http.ResponseWriter,
	r *http.Request,
	clusterName string,
	requireUserCheck bool,
) (*kubeconfig.Context, *http.Request, string, bool) {
	kContext, err := c.helmContextForRequest(r, clusterName)
	if err != nil {
		status := http.StatusNotFound
		if errors.Is(err, errHelmRequestKubeconfigUnsupported) {
			status = http.StatusBadRequest
		}

		c.handleError(w, ctx, span, err, "failed to get context", status)

		return nil, r, "", false
	}

	kContext = kContext.Copy()

	if c.shouldUseUnsafeServiceAccountTokenForContext(kContext) {
		clearRequestAuthorization(r)
		return kContext, r, "", true
	}

	kContext, r, impersonation, ok := c.resolveHelmImpersonation(ctx, span, w, r, clusterName, kContext)
	if !ok {
		return nil, r, "", false
	}

	if impersonation != nil {
		return kContext, r, impersonation.Username, true
	}

	kContext, username, ok := c.resolveHelmBearerTokenUser(ctx, span, w, r, clusterName, kContext, requireUserCheck)
	if !ok {
		return nil, r, "", false
	}

	return kContext, r, username, true
}

// resolveHelmBearerTokenUser is resolveHelmContextAndUser's fallback once impersonation does not
// apply: it applies and validates the caller's own bearer/cookie token, and, when
// requireUserCheck calls for it, verifies the caller's identity against kContext.
func (c *HeadlampConfig) resolveHelmBearerTokenUser(
	ctx context.Context, span trace.Span, w http.ResponseWriter, r *http.Request, clusterName string,
	kContext *kubeconfig.Context, requireUserCheck bool,
) (*kubeconfig.Context, string, bool) {
	requireBearerToken, verifyUser := auth.HelmAuthenticationRequirements(
		kContext, c.UseInCluster, requireUserCheck,
	)

	if !c.applyHelmRequestToken(ctx, span, w, r, clusterName, kContext) {
		return nil, "", false
	}

	if !c.acceptHelmBearerToken(ctx, span, w, r, verifyUser, requireBearerToken) {
		return nil, "", false
	}

	if !verifyUser {
		return kContext, "", true
	}

	username, err := auth.VerifyHelmRequestUser(ctx, r, kContext, requireBearerToken)
	if err != nil {
		status := helmUserVerificationStatus(err)
		err = safeHelmVerificationError(err, status)
		c.handleError(w, ctx, span, err, "failed to verify user authentication token", status)

		return nil, "", false
	}

	return kContext, username, true
}

// resolveHelmImpersonation resolves this request's impersonated identity, if
// --oidc-use-impersonation applies, and propagates it onto both kContext and r. A verified
// identity is authoritative and takes the same precedence here as it does for the cluster API
// proxy and accessible-namespaces discovery: the raw caller token is never forwarded, and
// resolveHelmContextAndUser's own VerifyHelmRequestUser whoami-style check is skipped entirely
// for it, since that check would fail anyway -- the API server has no OIDC authenticator
// configured to trust that raw token directly under this mode.
//
// It returns ok=false only on a verification failure, after writing the response itself; a nil
// impersonation with ok=true means impersonation does not apply, and the caller should fall
// through to its own bearer-token resolution using the returned (unmodified) kContext and r.
func (c *HeadlampConfig) resolveHelmImpersonation(
	ctx context.Context, span trace.Span, w http.ResponseWriter, r *http.Request, clusterName string,
	kContext *kubeconfig.Context,
) (*kubeconfig.Context, *http.Request, *kubeconfig.Impersonation, bool) {
	impersonation, err := c.impersonationForRequest(w, r, clusterName, kContext)
	if err != nil {
		c.handleError(w, ctx, span, err, "failed to verify identity for impersonation", http.StatusUnauthorized)

		return nil, r, nil, false
	}

	if impersonation == nil {
		return kContext, r, nil, true
	}

	clearRequestAuthorization(r)

	kContext = kContext.WithImpersonation(*impersonation)
	// WithImpersonation above only sets the outgoing REST client's Impersonate-User/Group
	// fields; it carries no expiry. install/upgrade/uninstall/rollback run in a background
	// goroutine past this handler's own return, so they read the verified identity's expiry
	// from here instead -- the one way that reaches them, since the release callback only
	// receives (clientcmd.ClientConfig, http.ResponseWriter, *http.Request): see
	// impersonationExpiryFromRequest in pkg/helm/release.go.
	r = r.WithContext(kubeconfig.ContextWithImpersonation(r.Context(), *impersonation))

	return kContext, r, impersonation, true
}

// safeHelmVerificationError replaces verification details with a response-safe
// invariant so tokens, paths, and upstream messages cannot reach the client.
func safeHelmVerificationError(err error, status int) error {
	switch status {
	case http.StatusBadRequest:
		switch {
		case errors.Is(err, auth.ErrCredentialedEndpoint):
			return auth.ErrCredentialedEndpoint
		case errors.Is(err, auth.ErrInsecureEndpoint):
			return auth.ErrInsecureEndpoint
		case errors.Is(err, auth.ErrRequestSuppliedCAFile):
			return auth.ErrRequestSuppliedCAFile
		case errors.Is(err, auth.ErrRequestSuppliedTokenFile):
			return auth.ErrRequestSuppliedTokenFile
		default:
			return errors.New("connection configuration is not supported for Helm authentication")
		}
	case http.StatusForbidden:
		return errors.New("user is not authorized to perform this operation")
	case http.StatusServiceUnavailable:
		return errors.New("kubernetes identity verification is unavailable")
	default:
		return errors.New("user authentication token is invalid")
	}
}

// helmUserVerificationStatus maps identity and request-context errors to the
// public Helm API status contract.
func helmUserVerificationStatus(err error) int {
	switch {
	case errors.Is(err, auth.ErrRequestSuppliedCAFile),
		errors.Is(err, auth.ErrRequestSuppliedTokenFile),
		errors.Is(err, auth.ErrCredentialedEndpoint),
		errors.Is(err, auth.ErrInsecureEndpoint):
		return http.StatusBadRequest
	case errors.Is(err, auth.ErrNoBearerToken),
		errors.Is(err, auth.ErrInvalidAuthorization),
		errors.Is(err, auth.ErrUnauthorizedUser),
		apierrors.IsUnauthorized(err):
		return http.StatusUnauthorized
	case apierrors.IsForbidden(err):
		return http.StatusForbidden
	default:
		return http.StatusServiceUnavailable
	}
}

// helmRouteReleaseHandler wires repository-less release reads through the same
// identity and connection checks used by mutating Helm operations.
func (c *HeadlampConfig) helmRouteReleaseHandler(
	ctx context.Context,
	span trace.Span,
	r *http.Request,
	w http.ResponseWriter,
	clusterName, route, operation string,
	handler func(clientcmd.ClientConfig, http.ResponseWriter, *http.Request),
) {
	c.helmRouteReleaseHandlerWithHelm(ctx, span, r, w, clusterName, route, operation, nil, true,
		func(_ *helm.Handler, clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
			handler(clientConfig, w, r)
		})
}

// scopeHelmReleaseHandler derives an owner/authority-scoped handler for a
// verified user, or an authority-only status handler for username-less legacy
// modes. The returned release callback removes any temporary user-store lease.
func (c *HeadlampConfig) scopeHelmReleaseHandler(
	r *http.Request,
	clusterName string,
	kContext *kubeconfig.Context,
	helmHandler *helm.Handler,
	username string,
	requiresRepositoryStore bool,
) (*helm.Handler, func(), error) {
	if helmHandler == nil {
		return nil, func() {}, nil
	}

	authorityScope, err := helmRepositoryAuthorityScope(r, clusterName, kContext)
	if err != nil {
		return nil, func() {}, err
	}

	if username == "" || !requiresRepositoryStore {
		statusScope := []string{username, authorityScope}

		return helmHandler.ForAuthority(statusScope...), func() {}, nil
	}

	scoped, err := helmHandler.ForUser(
		username,
		c.helmRepositoryTemplatesTrusted(kContext),
		authorityScope,
	)
	if err != nil {
		return nil, func() {}, err
	}

	return scoped, scoped.ReleaseUser, nil
}

// helmRouteReleaseHandlerWithHelm verifies the caller and, for authenticated
// users, derives a handler scoped by username plus connection authority before
// invoking a release operation. Repository-less read routes may pass nil;
// install and upgrade require the original handler.
func (c *HeadlampConfig) helmRouteReleaseHandlerWithHelm(
	ctx context.Context,
	span trace.Span,
	r *http.Request,
	w http.ResponseWriter,
	clusterName, route, operation string,
	helmHandler *helm.Handler,
	requireUserCheck bool,
	handler func(*helm.Handler, clientcmd.ClientConfig, http.ResponseWriter, *http.Request),
) {
	requiresRepositoryStore := operation == "InstallRelease" || operation == "UpgradeRelease"

	c.TelemetryHandler.RecordEvent(span, "Executing route",
		attribute.String("route", route),
		attribute.String("operation", operation))
	c.TelemetryHandler.RecordRequestCount(ctx, r)

	logger.Log(logger.LevelInfo, map[string]string{"route": route}, nil, "Dispatching helm operation: "+operation)

	kContext, r, username, ok := c.resolveHelmContextAndUser(ctx, span, w, r, clusterName, requireUserCheck)
	if !ok {
		return
	}

	helmHandler, release, err := c.scopeHelmReleaseHandler(
		r, clusterName, kContext, helmHandler, username, requiresRepositoryStore,
	)
	if err != nil {
		c.handleHelmScopeError(w, ctx, span, err, "failed to scope Helm repositories")
		return
	}
	defer release()

	handler(helmHandler, kContext.ClientConfig(), w, r)
}

// helmRouteRepositoryHandler applies connection and user verification before a
// repository/charts-only callback that does not need a client configuration.
func (c *HeadlampConfig) helmRouteRepositoryHandler(
	ctx context.Context,
	span trace.Span,
	r *http.Request,
	w http.ResponseWriter,
	clusterName, route, operation string,
	handler func(http.ResponseWriter, *http.Request),
) {
	c.helmRouteRepositoryHandlerWithHelm(ctx, span, r, w, clusterName, route, operation, nil,
		func(_ *helm.Handler, w http.ResponseWriter, r *http.Request) {
			handler(w, r)
		})
}

// helmRouteRepositoryHandlerWithHelm verifies the caller and scopes repository
// reads/mutations to the verified username and selected authority. Legacy
// desktop and explicit unsafe modes retain their base handler and empty username.
func (c *HeadlampConfig) helmRouteRepositoryHandlerWithHelm(
	ctx context.Context,
	span trace.Span,
	r *http.Request,
	w http.ResponseWriter,
	clusterName, route, operation string,
	helmHandler *helm.Handler,
	handler func(*helm.Handler, http.ResponseWriter, *http.Request),
) {
	c.TelemetryHandler.RecordEvent(span, "Executing route",
		attribute.String("route", route),
		attribute.String("operation", operation))
	c.TelemetryHandler.RecordRequestCount(ctx, r)

	kContext, r, username, ok := c.resolveHelmContextAndUser(ctx, span, w, r, clusterName, true)
	if !ok {
		return
	}

	logger.Log(
		logger.LevelInfo,
		map[string]string{"route": route},
		nil,
		"Dispatching helm repository operation: "+operation,
	)

	if username != "" {
		authorityScope, err := helmRepositoryAuthorityScope(r, clusterName, kContext)
		if err != nil {
			c.handleHelmScopeError(w, ctx, span, err, "failed to scope Helm repositories")
			return
		}

		helmHandler, err = helmHandler.ForUser(
			username,
			c.helmRepositoryTemplatesTrusted(kContext),
			authorityScope,
		)
		if err != nil {
			c.handleHelmScopeError(w, ctx, span, err, "failed to provision Helm repositories")
			return
		}

		defer helmHandler.ReleaseUser()
	}

	handler(helmHandler, w, r)
}

// dispatchHelmRoute preserves the public Helm path/method contract while
// choosing the verification and repository-scoping policy for each operation.
func (c *HeadlampConfig) dispatchHelmRoute(
	ctx context.Context,
	span trace.Span,
	w http.ResponseWriter,
	r *http.Request,
	path, clusterName string,
	helmHandler *helm.Handler,
) {
	routeRelease := func(route, op string, fn func(clientcmd.ClientConfig, http.ResponseWriter, *http.Request)) {
		c.helmRouteReleaseHandler(ctx, span, r, w, clusterName, route, op, fn)
	}
	routeUserRelease := func(
		route, op string,
		fn func(*helm.Handler, clientcmd.ClientConfig, http.ResponseWriter, *http.Request),
	) {
		c.helmRouteReleaseHandlerWithHelm(ctx, span, r, w, clusterName, route, op, helmHandler, true, fn)
	}
	routeRepo := func(route, op string, fn func(*helm.Handler, http.ResponseWriter, *http.Request)) {
		c.helmRouteRepositoryHandlerWithHelm(ctx, span, r, w, clusterName, route, op, helmHandler, fn)
	}

	switch {
	case strings.HasSuffix(path, "/releases/list") && r.Method == http.MethodGet:
		routeRelease("/releases/list", "ListRelease", helmHandler.ListRelease)
	case strings.HasSuffix(path, "/release/install") && r.Method == http.MethodPost:
		routeUserRelease("/release/install", "InstallRelease", (*helm.Handler).InstallRelease)
	case strings.HasSuffix(path, "/release/history") && r.Method == http.MethodGet:
		routeRelease("/release/history", "GetReleaseHistory", helmHandler.GetReleaseHistory)
	case strings.HasSuffix(path, "/releases/uninstall") && r.Method == http.MethodDelete:
		routeUserRelease("/releases/uninstall", "UninstallRelease", (*helm.Handler).UninstallRelease)
	case strings.HasSuffix(path, "/releases/rollback") && r.Method == http.MethodPut:
		routeUserRelease("/releases/rollback", "RollbackRelease", (*helm.Handler).RollbackRelease)
	case strings.HasSuffix(path, "/releases/upgrade") && r.Method == http.MethodPut:
		routeUserRelease("/releases/upgrade", "UpgradeRelease", (*helm.Handler).UpgradeRelease)
	case strings.HasSuffix(path, "/releases") && r.Method == http.MethodGet:
		routeRelease("/releases", "GetRelease", helmHandler.GetRelease)
	case strings.HasSuffix(path, "/repositories") && r.Method == http.MethodGet:
		routeRepo("/repositories", "ListRepo", (*helm.Handler).ListRepo)
	case strings.HasSuffix(path, "/repositories") && r.Method == http.MethodPost:
		routeRepo("/repositories", "AddRepo", (*helm.Handler).AddRepo)
	case strings.HasSuffix(path, "/repositories/remove") && r.Method == http.MethodDelete:
		routeRepo("/repositories/remove", "RemoveRepo", (*helm.Handler).RemoveRepo)
	case strings.HasSuffix(path, "/repositories/update") && r.Method == http.MethodPut:
		routeRepo("/repositories/update", "UpdateRepository", (*helm.Handler).UpdateRepository)
	case strings.HasSuffix(path, "/charts") && r.Method == http.MethodGet:
		routeRepo("/charts", "ListCharts", (*helm.Handler).ListCharts)
	case strings.HasSuffix(path, "/action/status") && r.Method == http.MethodGet:
		routeUserRelease("/action/status", "GetActionStatus", (*helm.Handler).GetActionStatus)
	default:
		logger.Log(logger.LevelError, map[string]string{"path": path}, nil, "Unknown helm API route")

		c.TelemetryHandler.RecordEvent(span, "Unknown API route", attribute.String("path", path))
		span.SetStatus(codes.Error, "Unknown API route")
		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error", "unknown_route"))

		http.NotFound(w, r)
	}
}

// handleHelmScopeError records scope-construction details internally while
// returning a stable path-free message to the Helm caller.
func (c *HeadlampConfig) handleHelmScopeError(
	w http.ResponseWriter,
	ctx context.Context,
	span trace.Span,
	err error,
	msg string,
) {
	logger.Log(logger.LevelError, nil, err, msg)

	if c.HeadlampConfig != nil && c.TelemetryHandler != nil {
		c.TelemetryHandler.RecordError(span, err, msg)
		c.TelemetryHandler.RecordErrorCount(ctx, attribute.String("error.type", msg))
	}

	http.Error(w, msg, http.StatusInternalServerError)
}
