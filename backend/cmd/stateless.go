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

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd/api"
)

const statelessContextKeySep = "\x00"

// suppliedContextNotFoundError distinguishes an invalid caller-selected
// kubeconfig context from a registered-context cache miss.
type suppliedContextNotFoundError struct {
	name string
}

// Error returns a request-safe description of the missing supplied context.
func (e suppliedContextNotFoundError) Error() string {
	return fmt.Sprintf("context %q not found in supplied kubeconfig", e.name)
}

// Is preserves cache.ErrNotFound matching for existing route status mapping.
func (e suppliedContextNotFoundError) Is(target error) bool {
	return target == cache.ErrNotFound
}

func statelessContextKey(clusterName, userID string) string {
	if userID == "" {
		return clusterName
	}

	return clusterName + statelessContextKeySep + userID
}

// MarshalCustomObject marshals the runtime.Unknown object into a CustomObject.
func MarshalCustomObject(info runtime.Object, contextName string) (kubeconfig.CustomObject, error) {
	// Convert the runtime.Unknown object to a byte slice
	unknownBytes, err := json.Marshal(info)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: contextName},
			err, "unmarshaling context data")

		return kubeconfig.CustomObject{}, err
	}

	// Now, decode the byte slice into CustomObject
	var customObj kubeconfig.CustomObject

	err = json.Unmarshal(unknownBytes, &customObj)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: contextName},
			err, "unmarshaling into CustomObject")

		return kubeconfig.CustomObject{}, err
	}

	return customObj, nil
}

// setKeyInCache sets the context in the cache with the given key.
func (c *HeadlampConfig) setKeyInCache(key string, context kubeconfig.Context) error {
	_, err := c.cacheContext(key, context)

	return err
}

// cacheContext sets the context in the cache with the given key, and returns the
// context that the key holds afterwards.
func (c *HeadlampConfig) cacheContext(key string, context kubeconfig.Context) (*kubeconfig.Context, error) {
	// Concurrent requests for the same key must not both see it missing and each add a context,
	// as the later add replaces the first context and discards its already set up proxy.
	c.statelessCacheMu.Lock()
	defer c.statelessCacheMu.Unlock()

	// check context is present
	cached, err := c.KubeConfigStore.GetContext(key)
	if err != nil && err.Error() != "key not found" {
		logger.Log(logger.LevelError, map[string]string{"key": key},
			err, "getting context from cache")

		return nil, err
	}

	// A kubeconfig sent without a user ID is keyed by its cluster name alone, which one
	// of the server's own clusters can have. That one is left as it is.
	if err == nil && !cached.Internal {
		return cached, nil
	}

	// A context whose connection settings changed is added again, so that the proxy of the
	// cached one, with its old server or credentials, is not used any more.
	if err != nil || !sameConnection(key, cached, &context) {
		// To ensure stateless clusters are not visible to other users, they are marked as internal clusters.
		// They are stored in the proxy cache and accessed through the /config endpoint.
		context.Internal = true
		fillConnectionDefaults(&context)

		if err = c.KubeConfigStore.AddContextWithKeyAndTTL(&context, key, ContextCacheTTL); err != nil {
			logger.Log(logger.LevelError, map[string]string{"key": key},
				err, "adding context to cache")

			return nil, err
		}

		return &context, nil
	}

	if err = c.KubeConfigStore.UpdateTTL(key, ContextUpdateCacheTTL); err != nil {
		logger.Log(logger.LevelError, map[string]string{"key": key},
			err, "updating context ttl")

		return nil, err
	}

	return cached, nil
}

// fillConnectionDefaults sets the parts of a context that a kubeconfig may leave out, such as a
// user, before the context is shared. Context.ClientConfig sets them on first use, and doing that
// on a cached context would race with the requests that compare it with their own.
func fillConnectionDefaults(context *kubeconfig.Context) {
	if context.KubeContext == nil {
		context.KubeContext = &api.Context{}
	}

	if context.Cluster == nil {
		context.Cluster = &api.Cluster{}
	}

	if context.AuthInfo == nil {
		context.AuthInfo = &api.AuthInfo{}
	}
}

// sameConnection reports whether two contexts connect to the same server in the same way.
func sameConnection(key string, cached, supplied *kubeconfig.Context) bool {
	cachedKey, cachedErr := k8cache.ContextCacheKey(key, cached)
	suppliedKey, suppliedErr := k8cache.ContextCacheKey(key, supplied)

	return cachedErr == nil && suppliedErr == nil && cachedKey == suppliedKey
}

// Handles stateless cluster requests if kubeconfig is set and dynamic clusters are enabled.
// It returns context key which is used to store the context in the cache.
func (c *HeadlampConfig) handleStatelessReq(r *http.Request, kubeConfig string) (string, error) {
	resolved, err := c.cacheStatelessContext(r, kubeConfig)

	return resolved.key, err
}

func (c *HeadlampConfig) cacheStatelessContext(
	r *http.Request,
	kubeConfig string,
) (resolvedClusterContext, error) {
	key, selected, err := resolveStatelessRequestContext(r, kubeConfig)
	if err != nil {
		return resolvedClusterContext{}, err
	}

	cached, err := c.cacheContext(key, *selected)
	if err != nil {
		return resolvedClusterContext{}, err
	}

	return resolvedClusterContext{key: key, context: cached}, nil
}

// bindStatelessContext attaches to a request that carries its own kubeconfig the
// connection cached for it. Looking the key up again later could find the one of a
// concurrent request, whose kubeconfig differs. Other requests are returned as
// they are, as are those that have a connection attached already, and so is the
// given request on error.
func (c *HeadlampConfig) bindStatelessContext(r *http.Request) (*http.Request, error) {
	if _, ok := r.Context().Value(resolvedClusterContextKey{}).(resolvedClusterContext); ok {
		return r, nil
	}

	kubeConfig := r.Header.Get("KUBECONFIG")
	if kubeConfig == "" || !c.EnableDynamicClusters || r.Header.Get("Upgrade") == "websocket" {
		return r, nil
	}

	resolved, err := c.cacheStatelessContext(r, kubeConfig)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "handling stateless request")

		return r, err
	}

	return r.WithContext(context.WithValue(r.Context(), resolvedClusterContextKey{}, resolved)), nil
}

// statelessContextName returns the cluster name a context of a supplied kubeconfig
// is requested by: its custom name if it has one, else its own.
func statelessContextName(context kubeconfig.Context) (string, error) {
	info := context.KubeContext.Extensions["headlamp_info"]
	if info == nil {
		return context.Name, nil
	}

	customObj, err := MarshalCustomObject(info, context.Name)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldCluster: context.Name},
			err, "marshaling custom object")

		return "", err
	}

	if customObj.CustomName != "" {
		return customObj.CustomName, nil
	}

	return context.Name, nil
}

// isUsableConnection reports whether a context has what is needed to connect: an HTTP or HTTPS
// server with a host, the user it names and a working API proxy.
func isUsableConnection(context *kubeconfig.Context) bool {
	if context.Cluster == nil {
		return false
	}

	server, err := url.Parse(context.Cluster.Server)
	if err != nil || (server.Scheme != httpScheme && server.Scheme != httpsScheme) || server.Host == "" {
		return false
	}

	if context.KubeContext != nil && context.KubeContext.AuthInfo != "" && context.AuthInfo == nil {
		return false
	}

	_, err = context.APIProxy()

	return err == nil
}

// refreshStatelessContexts replaces those cached contexts of a user whose
// connection the kubeconfigs change. A WebSocket sends no kubeconfig, so one
// opened before the next HTTP request would still use the previous connection.
// Contexts that are not cached are not added.
func (c *HeadlampConfig) refreshStatelessContexts(kubeconfigs []string, userID string) {
	seen := map[string]bool{}

	for _, kubeConfig := range kubeconfigs {
		contexts, _, err := kubeconfig.LoadContextsFromBase64String(kubeConfig, kubeconfig.DynamicCluster)
		if err != nil {
			continue
		}

		for _, context := range contexts {
			name, err := statelessContextName(context)
			if err != nil {
				continue
			}

			// The first context of a name is the one requests select.
			key := statelessContextKey(name, userID)
			if seen[key] {
				continue
			}

			seen[key] = true

			if _, err := c.KubeConfigStore.GetContext(key); err != nil {
				continue
			}

			// The browser keeps its stored copy of a context it cannot use, so the cached
			// connection stays as it is.
			if !isUsableConnection(&context) {
				continue
			}

			if err := c.setKeyInCache(key, context); err != nil {
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: name},
					err, "refreshing cached context")
			}
		}
	}
}

func resolveStatelessRequestContext(r *http.Request, kubeConfig string) (string, *kubeconfig.Context, error) {
	userID := r.Header.Get("X-HEADLAMP-USER-ID")
	targetClusterName := mux.Vars(r)["clusterName"]

	contexts, contextLoadErrors, err := kubeconfig.LoadContextsFromBase64String(kubeConfig, kubeconfig.DynamicCluster)
	if len(contextLoadErrors) > 0 {
		// Log all errors
		for _, contextError := range contextLoadErrors {
			logger.Log(logger.LevelError, nil, contextError.Error, "loading contexts from kubeconfig")
		}

		if err != nil {
			logger.Log(logger.LevelError, nil, err, "loading contexts from kubeconfig")

			return "", nil, err
		}

		// If no contexts were loaded, return an error
		if len(contexts) == 0 {
			return "", nil, fmt.Errorf("failed to load any valid contexts from kubeconfig")
		}
	}

	if len(contexts) == 0 {
		logger.Log(logger.LevelError, nil, nil, "no contexts found in kubeconfig")
		return "", nil, fmt.Errorf("no contexts found in kubeconfig")
	}

	var (
		selected   *kubeconfig.Context
		contextKey string
	)

	for _, context := range contexts {
		effectiveContextName, err := statelessContextName(context)
		if err != nil {
			// A context whose own settings are malformed cannot be the one requested, and must not
			// fail a request for another context of the same kubeconfig.
			continue
		}

		if effectiveContextName != targetClusterName {
			// Keep only the context requested by the route parameter.
			continue
		}

		cacheKey := statelessContextKey(effectiveContextName, userID)

		if selected == nil {
			contextKey = cacheKey
			selected = &context
		}
	}

	if selected == nil {
		return "", nil, suppliedContextNotFoundError{name: targetClusterName}
	}

	selected.Internal = true

	return contextKey, selected, nil
}

// parseKubeConfig parses the kubeconfig and returns a list of contexts and errors.
// Input is a list of base64 encoded kubeconfigs. Output is a list of clusters.
// Input: {"kubeconfigs": ["base64 encoded kubeconfig 1", "base64 encoded kubeconfig 2"]}
// Output: {"clusters": [{"name": "cluster 1", "server": "https://cluster1.server.com",
// "authType": "token"}, {"name": "cluster 2", "server": "https://cluster2.server.com", "authType": "token"}]}.
func (c *HeadlampConfig) parseKubeConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	// Create a variable to store the decoded JSON data
	var kubeconfigReq KubeconfigRequest

	// Decode the JSON request body into the kubeconfigReq variable
	if err := decodeRequestBody(w, r, &kubeconfigReq); err != nil {
		// Handle the error, return a bad request response
		logger.Log(logger.LevelError, nil, err, "decoding config")

		writeDecodeError(w, err, "Invalid JSON request body")

		return
	}

	kubeconfigs := kubeconfigReq.Kubeconfigs
	if len(kubeconfigs) == 0 {
		http.Error(w, "kubeconfigs is required", http.StatusBadRequest)

		return
	}

	contexts, setupErrors := parseClusterFromKubeConfig(kubeconfigs)
	if len(setupErrors) > 0 && len(contexts) == 0 {
		// Only fail the request when NO clusters could be parsed at all.
		// Partial failures (some entries invalid, others valid) still return the valid clusters.
		logger.Log(logger.LevelError, nil, setupErrors, "setting up contexts from kubeconfig")

		http.Error(w, "setting up contexts from kubeconfig", http.StatusBadRequest)

		return
	}

	// Sent by a browser that stored these kubeconfigs just now.
	if userID := r.Header.Get("X-HEADLAMP-USER-ID"); userID != "" && c.EnableDynamicClusters {
		c.refreshStatelessContexts(kubeconfigs, userID)
	}

	clientConfig := clientConfig{
		Clusters:                contexts,
		IsDynamicClusterEnabled: c.EnableDynamicClusters,
		AllowKubeconfigChanges:  c.AllowKubeconfigChanges,
		DefaultLightTheme:       c.DefaultLightTheme,
		DefaultDarkTheme:        c.DefaultDarkTheme,
		ForceTheme:              c.ForceTheme,
		OidcAutoLogin:           c.OidcAutoLogin,
	}

	if err := json.NewEncoder(w).Encode(&clientConfig); err != nil {
		logger.Log(logger.LevelError, nil, err, "encoding config")

		http.Error(w, "Invalid JSON request body", http.StatusBadRequest)
	}
}

// websocketConnContextKey extracts the user identity from websocket subprotocols
// and builds the same cache key shape used by HTTP stateless requests.
func websocketConnContextKey(r *http.Request, clusterName string) string {
	// Expected number of submatches in the regular expression
	const expectedSubmatches = 2

	var userID string
	// Define a regular expression pattern for base64url.headlamp.authorization.k8s.io
	pattern := `base64url\.headlamp\.authorization\.k8s\.io\.([a-zA-Z0-9_-]+)`

	// Compile the regular expression
	re := regexp.MustCompile(pattern)

	// Find the match in the header value
	matches := re.FindStringSubmatch(r.Header.Get("Sec-Websocket-Protocol"))

	// Check if a match is found
	if len(matches) >= expectedSubmatches {
		userID = matches[1]
	}

	// Remove the Headlamp identity subprotocol so it is not forwarded upstream.
	// Split on commas and trim space so the rewrite does not depend on ", " spacing.
	protocols := strings.Split(r.Header.Get("Sec-Websocket-Protocol"), ",")

	var updatedProtocols []string

	for _, protocol := range protocols {
		protocol = strings.TrimSpace(protocol)
		if protocol == "" {
			continue
		}

		if !strings.HasPrefix(protocol, "base64url.headlamp.authorization.k8s.io.") {
			updatedProtocols = append(updatedProtocols, protocol)
		}
	}

	if len(updatedProtocols) > 0 {
		r.Header.Set("Sec-Websocket-Protocol", strings.Join(updatedProtocols, ", "))
	} else {
		r.Header.Del("Sec-Websocket-Protocol")
	}

	if userID == "" {
		return clusterName
	}

	return statelessContextKey(clusterName, userID)
}

// getContextKeyForRequest handles every requests. It returns context key
// which is used to store the context in the cache. The context key is
// unique for each user. It is found in the "X-HEADLAMP-USER-ID" parameter.
// For stateless clusters it is combination of cluster name and user id.
// For normal clusters it is just the cluster name.
func (c *HeadlampConfig) getContextKeyForRequest(r *http.Request) (string, error) {
	if resolved, ok := r.Context().Value(resolvedClusterContextKey{}).(resolvedClusterContext); ok {
		return resolved.key, nil
	}

	var contextKey string

	clusterName := mux.Vars(r)["clusterName"]

	// checking if kubeConfig exists, if not check if the request headers for kubeConfig information
	kubeConfig := r.Header.Get("KUBECONFIG")

	if kubeConfig != "" && c.EnableDynamicClusters {
		// if kubeConfig is set and dynamic clusters are enabled then handle stateless cluster requests
		key, err := c.handleStatelessReq(r, kubeConfig)
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "handling stateless request")

			return "", err
		}

		contextKey = key
	} else {
		contextKey = clusterName
	}

	// This means the connection is from websocket so there won't be kubeconfig header.
	// We get the value of X-HEADLAMP-USER-ID from the parameter and append it to the cluster name
	// to get the context key. This is to ensure that the context key is unique for each user.
	if r.Header.Get("Upgrade") == "websocket" {
		contextKey = websocketConnContextKey(r, clusterName)
	}

	return contextKey, nil
}
