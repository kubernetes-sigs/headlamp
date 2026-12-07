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
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"regexp"
	"strings"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/apimachinery/pkg/runtime"
	api "k8s.io/client-go/tools/clientcmd/api"
)

const statelessContextKeySep = "\x00"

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

func normalizedAuthInfo(info *api.AuthInfo) api.AuthInfo {
	if info == nil {
		return api.AuthInfo{}
	}

	return *info
}

// setKeyInCache registers a context and returns the exact selected pointer while
// registration is locked. Later requests may replace the same store key.
func (c *HeadlampConfig) setKeyInCache(key string, context kubeconfig.Context) (*kubeconfig.Context, error) {
	// Concurrent requests for the same key must not both see it missing and each add a context,
	// as the later add replaces the first context and discards its already set up proxy.
	c.statelessCacheMu.Lock()
	defer c.statelessCacheMu.Unlock()

	// Retry if an internal entry expires or changes between GetContext and ReplaceContextWithTTL;
	// if a configured cluster claimed the key, the next iteration rejects it as a conflict.
	const maxAttempts = 3
	for range maxAttempts {
		stored, err := c.KubeConfigStore.GetContext(key)
		if err != nil && !errors.Is(err, cache.ErrNotFound) {
			return nil, err
		}

		if stored != nil && !stored.Internal {
			return nil, fmt.Errorf("stateless connection key conflicts with a configured cluster")
		}

		// Keep an unchanged context and its initialized proxy. Renewing only the TTL
		// for a replacement would route new requests using the old server or credentials.
		changed := stored == nil || !reflect.DeepEqual(stored.Cluster, context.Cluster) ||
			!reflect.DeepEqual(normalizedAuthInfo(stored.AuthInfo), normalizedAuthInfo(context.AuthInfo)) ||
			!reflect.DeepEqual(stored.KubeContext, context.KubeContext) ||
			!reflect.DeepEqual(stored.OidcConf, context.OidcConf)
		if !changed {
			if err = c.KubeConfigStore.UpdateTTL(key, ContextUpdateCacheTTL); err != nil {
				logger.Log(logger.LevelError, map[string]string{"key": key},
					err, "updating context ttl")

				return nil, err
			}

			return stored, nil
		}

		// To ensure stateless clusters are not visible to other users, they are marked as internal clusters.
		// They are stored in the proxy cache and accessed through the /config endpoint.
		candidate := context
		candidate.Internal = true
		// ClientConfig otherwise initializes AuthInfo after publication, racing
		// with another request comparing this shared context.
		if candidate.AuthInfo == nil {
			candidate.AuthInfo = &api.AuthInfo{}
		}

		replaced, err := c.KubeConfigStore.ReplaceContextWithTTL(key, stored, &candidate, ContextCacheTTL)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{"key": key},
				err, "adding context to cache")

			return nil, err
		}

		if replaced {
			return &candidate, nil
		}
	}

	return nil, fmt.Errorf("stateless connection key %q changed concurrently", key)
}

// Handles stateless cluster requests if kubeconfig is set and dynamic clusters are enabled.
// It returns context key which is used to store the context in the cache.
func (c *HeadlampConfig) handleStatelessReq(r *http.Request, kubeConfig string) (string, error) {
	key, incoming, err := resolveStatelessRequestContext(r, kubeConfig)
	if err != nil {
		return "", err
	}

	selected, err := c.setKeyInCache(key, *incoming)
	if err != nil {
		return "", err
	}
	// This request owns r. Bind the selected pointer before any subsequent
	// authentication, cache or proxy stage can look up a replaced store entry.
	resolved := resolvedClusterContext{key: key, context: selected}
	*r = *r.WithContext(context.WithValue(r.Context(), resolvedClusterContextKey{}, resolved))

	return key, nil
}

//nolint:funlen // Resolves the selected context while preserving load errors and custom-name handling.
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

		cacheKey := statelessContextKey(effectiveContextName, userID)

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

		return key, nil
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
