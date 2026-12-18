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

package serviceproxy

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/kubernetes"
)

// RequestHandler is an HTTP handler that proxies requests to a Kubernetes service.
func RequestHandler(
	kubeConfigStore kubeconfig.ContextStore,
	unsafeUseServiceAccountToken bool,
	w http.ResponseWriter,
	r *http.Request,
) {
	RequestHandlerWithContext(
		kubeConfigStore, nil, unsafeUseServiceAccountToken, w, r)
}

// RequestHandlerWithContext handles a request using a context already resolved
// by the route authentication boundary, avoiding a second global-name lookup.
//
//nolint:funlen // The ordering of trust checks and response headers is security-sensitive.
func RequestHandlerWithContext(
	kubeConfigStore kubeconfig.ContextStore,
	resolved *kubeconfig.Context,
	unsafeUseServiceAccountToken bool,
	w http.ResponseWriter,
	r *http.Request,
) {
	clusterName, namespace, name, requestURI := parseInfoFromRequest(r)

	// Must run before anything writes to w: changing the header map after
	// WriteHeader or Write has no effect.
	disableResponseCaching(w)
	setResponseSecurityHeaders(w)

	// Get the context
	ctx := resolved
	if ctx == nil {
		var err error

		ctx, err = kubeConfigStore.GetContext(clusterName)
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "failed to get context")
			w.WriteHeader(http.StatusNotFound)

			return
		}
	}

	if ctx.SharedDynamicCluster && !ctx.ForwardRequestCredentials {
		http.Error(w, "service proxy is unavailable for an untrusted dynamic destination",
			http.StatusForbidden)

		return
	}

	bearerToken := ""

	if !shouldUseUnsafeServiceAccountToken(ctx, unsafeUseServiceAccountToken) {
		token, err := getAuthToken(r, clusterName)
		if err != nil && ctx.Source != kubeconfig.DynamicCluster && requiresRequestToken(ctx) {
			logger.Log(logger.LevelError, nil, err, "failed to get auth token")
			w.WriteHeader(http.StatusUnauthorized)

			return
		}

		bearerToken = token
	}

	// Get a ClientSet with the auth token
	cs, err := ctx.ClientSetWithToken(bearerToken)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to get ClientSet")
		w.WriteHeader(http.StatusNotFound)

		return
	}

	// Get the service
	ps, status, err := getServiceFromCluster(r.Context(), cs, namespace, name)
	if err != nil {
		w.WriteHeader(status)
		return
	}

	// Get a service connection object and make the request
	conn := NewConnection(ps)

	handleServiceProxy(r.Context(), conn, requestURI, w)
}

func shouldUseUnsafeServiceAccountToken(ctx *kubeconfig.Context, unsafeUseServiceAccountToken bool) bool {
	return unsafeUseServiceAccountToken && ctx.UsesInClusterServiceAccountToken()
}

// requiresRequestToken reports whether the request must carry the user's token.
// Without one, a kubeconfig context uses its own credentials (client
// certificate, exec plugin, token), like the cluster API proxy does. An OIDC
// context has no credentials of its own, and an in-cluster context must not
// fall back to Headlamp's service account token.
func requiresRequestToken(ctx *kubeconfig.Context) bool {
	return ctx.RequiresUserAuthentication() || ctx.Source == kubeconfig.InCluster
}

func parseInfoFromRequest(r *http.Request) (string, string, string, string) {
	clusterName := mux.Vars(r)["clusterName"]
	namespace := mux.Vars(r)["namespace"]
	name := mux.Vars(r)["name"]
	requestURI := r.URL.Query().Get("request")

	return clusterName, namespace, name, requestURI
}

func getAuthToken(r *http.Request, clusterName string) (string, error) {
	// Prefer the Authorization header. When the OIDC refresh middleware renews
	// an expired token it sets Authorization, while the request cookie still
	// holds the old one.
	if bearerToken := auth.BearerTokenValue(r.Header.Get("Authorization")); bearerToken != "" {
		return bearerToken, nil
	}

	// Fall back to the cluster cookie
	tokenFromCookie, err := auth.GetTokenFromCookie(r, clusterName)
	if err == nil && tokenFromCookie != "" {
		return tokenFromCookie, nil
	}

	return "", fmt.Errorf("unauthorized")
}

func getServiceFromCluster(
	ctx context.Context, cs kubernetes.Interface, namespace string, name string,
) (*proxyService, int, error) {
	ps, err := GetService(ctx, cs, namespace, name)
	if err != nil {
		if errors.IsUnauthorized(err) {
			return nil, http.StatusUnauthorized, err
		}

		if errors.IsForbidden(err) {
			return nil, http.StatusForbidden, err
		}

		if errors.IsNotFound(err) {
			return nil, http.StatusNotFound, err
		}

		return nil, http.StatusInternalServerError, err
	}

	return ps, http.StatusOK, err
}

func disableResponseCaching(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-cache, private, max-age=0")
	w.Header().Set("Expires", time.Unix(0, 0).Format(http.TimeFormat))
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("X-Accel-Expires", "0")
}

type trackingResponseWriter struct {
	http.ResponseWriter
	wroteHeader  bool
	bytesWritten int
}

func (w *trackingResponseWriter) WriteHeader(code int) {
	w.wroteHeader = true
	w.ResponseWriter.WriteHeader(code)
}

func (w *trackingResponseWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	if n > 0 {
		w.wroteHeader = true
		w.bytesWritten += n
	}

	return n, err
}

func (w *trackingResponseWriter) HasWritten() bool {
	return w.wroteHeader || w.bytesWritten > 0
}

func handleServiceProxy(ctx context.Context, conn ServiceConnection, requestURI string, w http.ResponseWriter) {
	trackedWriter := &trackingResponseWriter{ResponseWriter: w}

	if err := conn.Get(ctx, requestURI, trackedWriter); err != nil {
		logger.Log(logger.LevelError, nil, err, "service get request failed")

		if !trackedWriter.HasWritten() {
			http.Error(trackedWriter, err.Error(), http.StatusInternalServerError)
		}

		return
	}
}
