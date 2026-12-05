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
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"k8s.io/apimachinery/pkg/runtime"
)

const statelessContextKeySep = "\x00"

var errInvalidPublicClusterName = errors.New("invalid public cluster name")

type explicitWebSocketCapabilityKey struct{}

func statelessContextKey(clusterName, userID string) string {
	if userID == "" {
		return clusterName
	}

	return clusterName + statelessContextKeySep + userID
}

func statelessConnectionID(ownerID, kubeConfig string) string {
	if isKubeconfigOwnerCapability(ownerID) {
		return ownerID
	}

	digest := sha256.Sum256([]byte(ownerID + "\x00" + kubeConfig))

	return "connection-" + hex.EncodeToString(digest[:])
}

func applySharedStatelessConnection(
	clusterName, kubeConfig, ownerID string,
	context *kubeconfig.Context,
) string {
	connectionID := statelessConnectionID(ownerID, kubeConfig)
	context.ConnectionID = connectionID
	context.Name = clusterName

	return statelessContextKey(clusterName, connectionID)
}

func validatePublicClusterName(clusterName string) error {
	if strings.Contains(clusterName, statelessContextKeySep) {
		return fmt.Errorf("%w: internal separator is reserved", errInvalidPublicClusterName)
	}

	return nil
}

func publicStatelessClusterName(context *kubeconfig.Context) string {
	if context == nil {
		return ""
	}

	if context.Source == kubeconfig.DynamicCluster && context.Internal {
		if public, _, found := strings.Cut(context.Name, statelessContextKeySep); found {
			return public
		}
	}

	return context.Name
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
	// Concurrent requests for the same key must not both see it missing and each add a context,
	// as the later add replaces the first context and discards its already set up proxy.
	c.statelessCacheMu.Lock()
	defer c.statelessCacheMu.Unlock()

	// check context is present
	_, err := c.KubeConfigStore.GetContext(key)
	if err != nil && err.Error() == "key not found" {
		// To ensure stateless clusters are not visible to other users, they are marked as internal clusters.
		// They are stored in the proxy cache and accessed through the /config endpoint.
		context.Internal = true
		if err = c.KubeConfigStore.AddContextWithKeyAndTTL(&context, key, ContextCacheTTL); err != nil {
			logger.Log(logger.LevelError, map[string]string{"key": key},
				err, "adding context to cache")

			return err
		}
	} else {
		if err = c.KubeConfigStore.UpdateTTL(key, ContextUpdateCacheTTL); err != nil {
			logger.Log(logger.LevelError, map[string]string{"key": key},
				err, "updating context ttl")

			return err
		}
	}

	return nil
}

func (c *HeadlampConfig) statelessContextsForPublicNameOwner(
	clusterName, ownerID string,
) []*kubeconfig.Context {
	contexts, err := c.KubeConfigStore.GetContexts()
	if err != nil {
		return nil
	}

	matches := make([]*kubeconfig.Context, 0, 1)

	for _, context := range contexts {
		if context.Internal && context.OwnerID == ownerID &&
			publicStatelessClusterName(context) == clusterName {
			matches = append(matches, context)
		}
	}

	return matches
}

// Handles stateless cluster requests if kubeconfig is set and dynamic clusters are enabled.
// It returns context key which is used to store the context in the cache.
func (c *HeadlampConfig) handleStatelessReq(r *http.Request, kubeConfig string) (string, error) {
	if err := validatePublicClusterName(mux.Vars(r)["clusterName"]); err != nil {
		return "", err
	}

	ownerID, err := c.statelessRequestOwner(r, kubeConfig)
	if err != nil {
		return "", err
	}

	key, context, err := resolveStatelessRequestContextForOwner(r, kubeConfig, ownerID)
	if err != nil {
		return "", err
	}

	allowed, err := networkpolicy.ParseAllowedNetworks(c.DynamicClusterAllowedNetworks)
	if err != nil {
		return "", err
	}

	if c.UseInCluster {
		if err := context.ConfigureSharedDynamic(allowed); err != nil {
			return "", err
		}

		key = applySharedStatelessConnection(
			mux.Vars(r)["clusterName"], kubeConfig, ownerID, context)
	}

	context.OwnerID = ownerID
	context.ForwardRequestCredentials = c.mayForwardRequestCredentials(
		ownerID, context, mux.Vars(r)["clusterName"])

	if err := c.setKeyInCache(key, *context); err != nil {
		return "", err
	}

	return key, nil
}

func resolveStatelessRequestContext(r *http.Request, kubeConfig string) (string, *kubeconfig.Context, error) {
	return resolveStatelessRequestContextForOwner(r, kubeConfig, r.Header.Get("X-HEADLAMP-USER-ID"))
}

//nolint:funlen // Resolves the selected context while preserving load errors and custom-name handling.
func resolveStatelessRequestContextForOwner(
	r *http.Request, kubeConfig, ownerID string,
) (string, *kubeconfig.Context, error) {
	targetClusterName := mux.Vars(r)["clusterName"]
	if err := validatePublicClusterName(targetClusterName); err != nil {
		return "", nil, err
	}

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
		effectiveContextName := context.Name

		info := context.KubeContext.Extensions["headlamp_info"]
		if info != nil {
			customObj, err := MarshalCustomObject(info, context.Name)
			if err != nil {
				logger.Log(logger.LevelError, map[string]string{logFieldCluster: context.Name},
					err, "marshaling custom object")

				return "", nil, err
			}

			if customObj.CustomName != "" {
				effectiveContextName = customObj.CustomName
			}
		}

		if effectiveContextName != targetClusterName {
			// Keep only the context requested by the route parameter.
			continue
		}

		cacheKey := statelessContextKey(effectiveContextName, ownerID)

		if selected == nil {
			contextKey = cacheKey
			selected = &context
		}
	}

	if selected == nil {
		return "", nil, fmt.Errorf("context %q not found in supplied kubeconfig", targetClusterName)
	}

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

func consumeWebSocketOwnerCapability(r *http.Request) string {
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

	return userID
}

// websocketConnContextKey extracts the user identity from websocket subprotocols
// and builds the same cache key shape used by HTTP stateless requests.
func websocketConnContextKey(r *http.Request, clusterName string) string {
	ownerID := consumeWebSocketOwnerCapability(r)
	if ownerID == "" {
		return clusterName
	}

	return statelessContextKey(clusterName, ownerID)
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
	if err := validatePublicClusterName(clusterName); err != nil {
		return "", err
	}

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
	// Local desktop mode preserves the client-provided routing hint. Shared mode
	// derives the key from a server-validated trusted-cluster identity instead.
	if r.Header.Get("Upgrade") == "websocket" {
		contextKey = c.websocketContextKey(r, clusterName)
	}

	return contextKey, nil
}

func (c *HeadlampConfig) websocketContextKey(r *http.Request, clusterName string) string {
	if !c.UseInCluster {
		return websocketConnContextKey(r, clusterName)
	}

	capability := consumeWebSocketOwnerCapability(r)

	ownerCookie := auth.GetMultiplexerOwnerCookie(r, clusterName)
	if isStatelessConnectionCapability(ownerCookie) {
		key := statelessContextKey(clusterName, ownerCookie)
		*r = *r.WithContext(context.WithValue(
			r.Context(), explicitWebSocketCapabilityKey{}, true))

		if context, err := c.KubeConfigStore.GetContext(key); err == nil &&
			context.SharedDynamicCluster {
			return key
		}

		return key
	}

	if isStatelessConnectionCapability(capability) {
		key := statelessContextKey(clusterName, capability)
		*r = *r.WithContext(context.WithValue(
			r.Context(), explicitWebSocketCapabilityKey{}, true))

		if context, err := c.KubeConfigStore.GetContext(key); err == nil &&
			context.SharedDynamicCluster {
			return key
		}

		return key
	}

	if !c.hasStatelessContext(clusterName) {
		return clusterName
	}

	ownerID, err := c.dynamicOwnerID(r, clusterName)
	if err != nil {
		// The request may target an ordinary trusted connection, not a
		// cached stateless connection. Falling back to that source is safe
		// because the authenticated routing key was not selected.
		return clusterName
	}

	connectionID, found := c.statelessConnectionForOwner(clusterName, ownerID)
	if !found {
		return clusterName
	}

	return statelessContextKey(clusterName, connectionID)
}

func isKubeconfigOwnerCapability(ownerID string) bool {
	const prefix = "kubeconfig-"

	if !strings.HasPrefix(ownerID, prefix) || len(ownerID) != len(prefix)+64 {
		return false
	}

	_, err := hex.DecodeString(strings.TrimPrefix(ownerID, prefix))

	return err == nil
}

func isStatelessConnectionCapability(connectionID string) bool {
	if isKubeconfigOwnerCapability(connectionID) {
		return true
	}

	const prefix = "connection-"

	if !strings.HasPrefix(connectionID, prefix) ||
		len(connectionID) != len(prefix)+64 {
		return false
	}

	_, err := hex.DecodeString(strings.TrimPrefix(connectionID, prefix))

	return err == nil
}

func (c *HeadlampConfig) multiplexerOwnerResolver(r *http.Request) multiplexerOwnerResolver {
	capability := consumeWebSocketOwnerCapability(r)

	return func(clusterName, clientUserID string) (string, error) {
		if !c.UseInCluster {
			return clientUserID, nil
		}

		if err := validatePublicClusterName(clusterName); err != nil {
			return "", err
		}

		ownerCookie := auth.GetMultiplexerOwnerCookie(r, clusterName)
		if isStatelessConnectionCapability(ownerCookie) {
			key := statelessContextKey(clusterName, ownerCookie)

			context, err := c.KubeConfigStore.GetContext(key)
			if err == nil && context.SharedDynamicCluster {
				return ownerCookie, nil
			}

			return "", errors.New("expired stateless WebSocket capability")
		}

		// Older v1/v2 clients also carry a hash of the kubeconfig in a
		// subprotocol. It is accepted only after matching an already-cached
		// complete capability; the arbitrary client routing ID never is.
		if isStatelessConnectionCapability(capability) {
			key := statelessContextKey(clusterName, capability)

			context, err := c.KubeConfigStore.GetContext(key)
			if err == nil && context.SharedDynamicCluster {
				return capability, nil
			}

			return "", errors.New("invalid stateless WebSocket capability")
		}

		if !c.hasStatelessContext(clusterName) {
			return "", nil
		}

		ownerID, err := c.dynamicOwnerID(r, clusterName)
		if err != nil {
			return "", err
		}

		connectionID, found := c.statelessConnectionForOwner(clusterName, ownerID)
		if !found {
			// Another caller's cached entry does not make a trusted global
			// connection stateless. Preserve the normal global route.
			return "", nil
		}

		return connectionID, nil
	}
}

func (c *HeadlampConfig) statelessConnectionForOwner(
	clusterName, ownerID string,
) (string, bool) {
	contexts := c.statelessContextsForPublicNameOwner(clusterName, ownerID)
	if len(contexts) != 1 {
		return "", false
	}

	connectionID := contexts[0].ConnectionID
	if connectionID == "" {
		// Contexts created by older clients used the authenticated owner
		// as the only key. This remains valid within a running upgrade.
		connectionID = ownerID
	}

	return connectionID, true
}

func (c *HeadlampConfig) hasStatelessContext(clusterName string) bool {
	contexts, err := c.KubeConfigStore.GetContexts()
	if err != nil {
		return false
	}

	prefix := clusterName + statelessContextKeySep
	for _, context := range contexts {
		if context.Internal && context.Source == kubeconfig.DynamicCluster &&
			strings.HasPrefix(context.Name, prefix) {
			return true
		}
	}

	return false
}
