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
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/apimachinery/pkg/runtime"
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

var (
	// errInvalidPublicClusterName reports a cluster name containing the
	// reserved internal key separator, which could otherwise select another
	// user's stateless context.
	errInvalidPublicClusterName = errors.New("invalid public cluster name")
	// errStatelessContextLimit reports that the owner or the server holds the
	// maximum number of shared stateless connections. Handlers map it to 429.
	errStatelessContextLimit = errors.New("too many stateless cluster connections")
	// errWebSocketConnectionCapabilityRequired prevents an explicit stored
	// connection from falling through to another tab's shared owner cookie.
	errWebSocketConnectionCapabilityRequired = errors.New(
		"stateless websocket connection capability required")
)

const (
	// maxStatelessContextsPerOwner bounds the shared connections one owner can
	// hold open; each keeps a context and transport in memory.
	maxStatelessContextsPerOwner = 64
	// maxStatelessContexts bounds all shared stateless connections.
	maxStatelessContexts = 4096
)

// explicitWebSocketRouteKey prevents fallback or a second lookup after the
// handshake has consumed an explicit server route or stateless capability.
type explicitWebSocketRouteKey struct{}

func statelessContextKey(clusterName, userID string) string {
	if userID == "" {
		return clusterName
	}

	return clusterName + statelessContextKeySep + userID
}

// statelessConnectionID returns the capability that names one owner's
// stateless connection: "connection-" followed by a SHA-256 digest of ownerID
// and the encoded kubeConfig. The same owner and kubeconfig always produce the
// same ID; another owner cannot derive it.
func statelessConnectionID(ownerID, kubeConfig string) string {
	digest := sha256.Sum256([]byte(ownerID + "\x00" + kubeConfig))

	return "connection-" + hex.EncodeToString(digest[:])
}

// applySharedStatelessConnection names context after the public clusterName,
// records its connection ID for ownerID and kubeConfig, and returns the store
// key for that connection.
func applySharedStatelessConnection(
	clusterName, kubeConfig, ownerID string,
	context *kubeconfig.Context,
) string {
	connectionID := statelessConnectionID(ownerID, kubeConfig)
	context.ConnectionID = connectionID
	context.Name = clusterName

	return statelessContextKey(clusterName, connectionID)
}

// validatePublicClusterName returns errInvalidPublicClusterName when
// clusterName contains the internal stateless key separator.
func validatePublicClusterName(clusterName string) error {
	if strings.Contains(clusterName, statelessContextKeySep) {
		return fmt.Errorf("%w: internal separator is reserved", errInvalidPublicClusterName)
	}

	return nil
}

// publicStatelessClusterName returns the cluster name clients use for context.
// Internal stateless contexts are stored under clusterName plus a separator
// and owner suffix, which is removed. It returns "" for a nil context.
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
		if err := c.checkStatelessContextLimits(&context); err != nil {
			return err
		}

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

const (
	// statelessKubeconfigCacheTTL bounds how long a parsed request kubeconfig
	// is reused.
	statelessKubeconfigCacheTTL = 5 * time.Minute
	// statelessKubeconfigCacheMaxEntries bounds the number of parsed
	// kubeconfigs kept.
	statelessKubeconfigCacheMaxEntries = 256
	// statelessKubeconfigCacheMaxBytes keeps the cache's worst-case memory small.
	statelessKubeconfigCacheMaxBytes = 64 << 10
)

// parsedStatelessKubeconfig is a cached result of parsing one request
// kubeconfig.
type parsedStatelessKubeconfig struct {
	// contexts are the parsed contexts. Readers must copy them before use.
	contexts []kubeconfig.Context
	// loadErrors are per-context parse failures.
	loadErrors []kubeconfig.ContextLoadError
	// err is the error that stopped parsing, if any.
	err error
}

// parsedStatelessKubeconfigs caches request kubeconfig parses by SHA-256
// digest, so repeated requests for one connection do not re-parse it.
var parsedStatelessKubeconfigs = newBoundedTTLCache[parsedStatelessKubeconfig](
	statelessKubeconfigCacheMaxEntries)

// loadStatelessKubeconfig parses a request kubeconfig, reusing a recent parse
// of the same document. Callers always receive their own copies.
func loadStatelessKubeconfig(
	kubeConfig string,
) ([]kubeconfig.Context, []kubeconfig.ContextLoadError, error) {
	if len(kubeConfig) > statelessKubeconfigCacheMaxBytes {
		return kubeconfig.LoadContextsFromBase64String(kubeConfig, kubeconfig.DynamicCluster)
	}

	digest := sha256.Sum256([]byte(kubeConfig))
	key := hex.EncodeToString(digest[:])

	if cached, ok := parsedStatelessKubeconfigs.get(key, time.Now()); ok {
		return copyContexts(cached.contexts), cached.loadErrors, cached.err
	}

	contexts, loadErrors, err := kubeconfig.LoadContextsFromBase64String(kubeConfig, kubeconfig.DynamicCluster)
	parsedStatelessKubeconfigs.put(key, parsedStatelessKubeconfig{
		contexts: copyContexts(contexts), loadErrors: loadErrors, err: err,
	}, time.Now().Add(statelessKubeconfigCacheTTL))

	return contexts, loadErrors, err
}

// copyContexts returns deep copies of contexts so callers cannot change a
// cached parse.
func copyContexts(contexts []kubeconfig.Context) []kubeconfig.Context {
	copied := make([]kubeconfig.Context, len(contexts))
	for i := range contexts {
		copied[i] = *contexts[i].Copy()
	}

	return copied
}

// checkStatelessContextLimits rejects a new shared stateless connection once
// its owner or the whole server holds the maximum number of them.
func (c *HeadlampConfig) checkStatelessContextLimits(candidate *kubeconfig.Context) error {
	if !candidate.SharedDynamicCluster {
		return nil
	}

	ownerID := candidate.OwnerID

	contexts, err := c.KubeConfigStore.GetContexts()
	if err != nil {
		return err
	}

	total, owned := 0, 0

	for _, existing := range contexts {
		if !existing.Internal || !existing.SharedDynamicCluster {
			continue
		}

		total++

		if existing.OwnerID == ownerID {
			owned++
		}
	}

	if owned >= maxStatelessContextsPerOwner || total >= maxStatelessContexts {
		return errStatelessContextLimit
	}

	return nil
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

	allowances, err := c.dynamicClusterAllowances()
	if err != nil {
		return "", err
	}

	if c.UseInCluster {
		if err := context.ConfigureSharedDynamic(allowances); err != nil {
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

// resolveStatelessRequestContext is resolveStatelessRequestContextForOwner
// with the owner taken from the client's X-HEADLAMP-USER-ID routing header.
// Only desktop paths may use it.
func resolveStatelessRequestContext(r *http.Request, kubeConfig string) (string, *kubeconfig.Context, error) {
	return resolveStatelessRequestContextForOwner(r, kubeConfig, r.Header.Get("X-HEADLAMP-USER-ID"))
}

// resolveStatelessRequestContextForOwner selects the context in the base64
// kubeConfig whose effective name (headlamp_info.customName, or else the
// context name) matches the request's clusterName. It returns the store key
// for ownerID and the context marked internal, or suppliedContextNotFoundError
// when no context matches.
//
//nolint:funlen // Resolves the selected context while preserving load errors and custom-name handling.
func resolveStatelessRequestContextForOwner(
	r *http.Request, kubeConfig, ownerID string,
) (string, *kubeconfig.Context, error) {
	targetClusterName := mux.Vars(r)["clusterName"]
	if err := validatePublicClusterName(targetClusterName); err != nil {
		return "", nil, err
	}

	contexts, contextLoadErrors, err := loadStatelessKubeconfig(kubeConfig)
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
		return "", nil, suppliedContextNotFoundError{name: targetClusterName}
	}

	selected.Internal = true

	return contextKey, selected, nil
}

// sharedDynamicKubeconfigs drops kubeconfigs that name local credential files
// or plugins in shared deployments; desktop kubeconfigs may use them. It
// returns the accepted base64 kubeconfigs and one error per rejected entry.
func (c *HeadlampConfig) sharedDynamicKubeconfigs(kubeconfigs []string) ([]string, []error) {
	if !c.UseInCluster {
		return kubeconfigs, nil
	}

	accepted := make([]string, 0, len(kubeconfigs))

	var rejected []error

	for _, supplied := range kubeconfigs {
		if err := kubeconfig.ValidateSharedDynamicKubeconfig(supplied); err != nil {
			rejected = append(rejected, err)
			continue
		}

		accepted = append(accepted, supplied)
	}

	return accepted, rejected
}

func formatKubeconfigSetupErrors(setupErrors []error) string {
	seen := make(map[string]struct{}, len(setupErrors))
	messages := make([]string, 0, len(setupErrors))

	for _, setupErr := range setupErrors {
		if setupErr == nil {
			continue
		}

		for _, line := range strings.Split(setupErr.Error(), "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" {
				continue
			}

			if _, ok := seen[trimmed]; ok {
				continue
			}

			seen[trimmed] = struct{}{}
			messages = append(messages, trimmed)
		}
	}

	if len(messages) == 0 {
		return "setting up contexts from kubeconfig"
	}

	return strings.Join(messages, "\n")
}

// parseKubeConfig parses the kubeconfig and returns a list of contexts and errors.
// Input is a list of base64 encoded kubeconfigs. Output is a list of clusters.
// Input: {"kubeconfigs": ["base64 encoded kubeconfig 1", "base64 encoded kubeconfig 2"]}
// Output: {"clusters": [{"name": "cluster 1", "server": "https://cluster1.server.com",
// "authType": "token"}, {"name": "cluster 2", "server": "https://cluster2.server.com", "authType": "token"}]}.
// In shared deployments, kubeconfigs rejected by sharedDynamicKubeconfigs are
// reported as setup errors.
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

	kubeconfigs, rejected := c.sharedDynamicKubeconfigs(kubeconfigs)

	contexts, setupErrors := parseClusterFromKubeConfig(kubeconfigs)
	setupErrors = append(rejected, setupErrors...)

	if len(setupErrors) > 0 && len(contexts) == 0 {
		// Only fail the request when NO clusters could be parsed at all.
		// Partial failures (some entries invalid, others valid) still return the valid clusters.
		logger.Log(logger.LevelError, nil, setupErrors, "setting up contexts from kubeconfig")

		w.WriteHeader(http.StatusBadRequest)

		if err := json.NewEncoder(w).Encode(map[string]string{
			"message": formatKubeconfigSetupErrors(setupErrors),
		}); err != nil {
			logger.Log(logger.LevelError, nil, err, "encoding error response")
		}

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

const (
	webSocketOwnerProtocolPrefix   = "base64url.headlamp.authorization.k8s.io."
	webSocketServerContextProtocol = "headlamp.server-context.k8s.io"
)

func websocketConnectionCapability(r *http.Request) (string, bool) {
	const prefix = "base64url.headlamp.connection.authorization.k8s.io."

	var capability string

	for _, protocol := range strings.Split(r.Header.Get("Sec-Websocket-Protocol"), ",") {
		candidate, found := strings.CutPrefix(strings.TrimSpace(protocol), prefix)
		if found {
			if !isStatelessConnectionCapability(candidate) || (capability != "" && candidate != capability) {
				return "", true
			}

			capability = candidate
		}
	}

	return capability, false
}

func websocketBackendConnection(r *http.Request) bool {
	for _, protocol := range strings.Split(r.Header.Get("Sec-Websocket-Protocol"), ",") {
		if strings.TrimSpace(protocol) == "headlamp.backend.connection.k8s.io" {
			return true
		}
	}

	return false
}

// consumeWebSocketRoutingProtocols extracts the Headlamp authorization
// subprotocol value and whether the client explicitly requested the registered
// server context, removing every Headlamp routing subprotocol from r so it is
// never forwarded to the cluster.
func consumeWebSocketRoutingProtocols(r *http.Request) (string, bool) {
	// Expected number of submatches in the regular expression
	const expectedSubmatches = 2

	var (
		userID        string
		serverContext bool
	)

	rawHeader := strings.Join(r.Header.Values("Sec-Websocket-Protocol"), ",")
	// Define a regular expression pattern for base64url.headlamp.authorization.k8s.io
	pattern := `base64url\.headlamp\.authorization\.k8s\.io\.([a-zA-Z0-9_-]+)`

	// Compile the regular expression
	re := regexp.MustCompile(pattern)

	// Find the match in the header value
	matches := re.FindStringSubmatch(rawHeader)

	// Check if a match is found
	if len(matches) >= expectedSubmatches {
		userID = matches[1]
	}

	// Remove Headlamp routing subprotocols so they are not forwarded upstream.
	// Split on commas and trim space so the rewrite does not depend on ", " spacing.
	protocols := strings.Split(rawHeader, ",")

	var updatedProtocols []string

	for _, protocol := range protocols {
		protocol = strings.TrimSpace(protocol)
		if protocol == "" {
			continue
		}

		if protocol == webSocketServerContextProtocol {
			serverContext = true

			continue
		}

		if !strings.HasPrefix(protocol, webSocketOwnerProtocolPrefix) &&
			!strings.HasPrefix(protocol, "base64url.headlamp.connection.authorization.k8s.io.") &&
			protocol != "headlamp.backend.connection.k8s.io" {
			updatedProtocols = append(updatedProtocols, protocol)
		}
	}

	if len(updatedProtocols) > 0 {
		r.Header.Set("Sec-Websocket-Protocol", strings.Join(updatedProtocols, ", "))
	} else {
		r.Header.Del("Sec-Websocket-Protocol")
	}

	return userID, serverContext
}

// consumeWebSocketOwnerCapability returns the value of the Headlamp
// authorization subprotocol in r and removes every Headlamp routing
// subprotocol from the request, so it is never forwarded to the cluster. It
// returns "" when none is present.
func consumeWebSocketOwnerCapability(r *http.Request) string {
	userID, _ := consumeWebSocketRoutingProtocols(r)

	return userID
}

// websocketConnContextKey extracts the user identity from websocket subprotocols
// and builds the same cache key shape used by HTTP stateless requests.
func websocketConnContextKey(r *http.Request, clusterName string) string {
	ownerID, serverContext := consumeWebSocketRoutingProtocols(r)
	if serverContext || ownerID == "" {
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
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		if kubeConfig != "" {
			consumeWebSocketOwnerCapability(r)
		} else {
			key, err := c.websocketContextKey(r, clusterName)
			if err != nil {
				return "", err
			}

			contextKey = key
		}
	}

	return contextKey, nil
}

// websocketContextKey returns the store key for a WebSocket request to
// clusterName that carries no kubeconfig. An explicit server-context
// subprotocol selects the registered clusterName even when a stateless owner
// cookie is present. Desktop mode otherwise trusts the client routing
// subprotocol. Shared mode accepts only a well-formed connection capability,
// from the multiplexer owner cookie or the subprotocol, and rejects it when it
// selects a shared context owned by another validated owner. Without a
// capability it returns clusterName.
func (c *HeadlampConfig) websocketContextKey(r *http.Request, clusterName string) (string, error) {
	if !c.UseInCluster {
		return websocketConnContextKey(r, clusterName), nil
	}

	capability, malformedCapability := websocketConnectionCapability(r)
	backendConnection := websocketBackendConnection(r)

	ownerCapability, serverContext := consumeWebSocketRoutingProtocols(r)
	if serverContext {
		*r = *r.WithContext(context.WithValue(r.Context(), explicitWebSocketRouteKey{}, true))

		return clusterName, nil
	}

	if malformedCapability {
		return "", errWebSocketConnectionCapabilityRequired
	}

	if backendConnection {
		return clusterName, nil
	}

	if capability == "" && ownerCapability != "" &&
		!isStatelessConnectionCapability(ownerCapability) {
		return "", errWebSocketConnectionCapabilityRequired
	}

	// An explicit connection capability takes precedence over the shared cookie.
	for _, candidate := range []string{
		capability,
		auth.GetMultiplexerOwnerCookie(r, clusterName),
		ownerCapability,
	} {
		if isStatelessConnectionCapability(candidate) {
			// An explicit capability must not fall back to the global context.
			*r = *r.WithContext(context.WithValue(
				r.Context(), explicitWebSocketRouteKey{}, true))

			key := statelessContextKey(clusterName, candidate)

			selected, err := c.KubeConfigStore.GetContext(key)
			if err != nil {
				return key, nil
			}

			callerOwnerID := func() (string, error) { return c.dynamicOwnerID(r, clusterName) }
			if err := authorizeStatelessCapability(selected, callerOwnerID); err != nil {
				return "", err
			}

			return key, nil
		}
	}

	return clusterName, nil
}

// authorizeStatelessCapability rejects a capability that selects a shared
// stateless context owned by someone other than the validated caller.
func authorizeStatelessCapability(
	selected *kubeconfig.Context, callerOwnerID func() (string, error),
) error {
	if selected == nil || !selected.SharedDynamicCluster || selected.OwnerID == "" {
		return nil
	}

	ownerID, err := callerOwnerID()
	if err != nil {
		return err
	}

	if subtle.ConstantTimeCompare([]byte(ownerID), []byte(selected.OwnerID)) != 1 {
		return fmt.Errorf("%w: capability belongs to another owner", errDynamicOwnerAuthentication)
	}

	return nil
}

// isStatelessConnectionCapability reports whether connectionID has the exact
// form produced by statelessConnectionID.
func isStatelessConnectionCapability(connectionID string) bool {
	const prefix = "connection-"

	if !strings.HasPrefix(connectionID, prefix) ||
		len(connectionID) != len(prefix)+64 {
		return false
	}

	_, err := hex.DecodeString(strings.TrimPrefix(connectionID, prefix))

	return err == nil
}

// multiplexerOwnerResolver returns the resolver that maps a multiplexed
// subscription to the stateless connection it may use. In desktop mode it
// returns the client routing ID. In shared mode it accepts a connection
// capability from the cookie or the handshake subprotocol only when the cached
// context belongs to the caller validated at handshake time, and otherwise
// returns "" so the cluster's global context is used. Resolved owners are
// cached per connection; failures are not.
func (c *HeadlampConfig) multiplexerOwnerResolver(r *http.Request) multiplexerOwnerResolver {
	capability := consumeWebSocketOwnerCapability(r)
	session := captureMultiplexerOwnerSession(r)
	callerOwnerID := c.cachedMultiplexerOwnerID(r, session)

	return func(clusterName, clientUserID string) (string, error) {
		if clientUserID == "headlamp.backend.connection.k8s.io" {
			return "", nil
		}

		if !c.UseInCluster {
			return clientUserID, nil
		}

		if err := validatePublicClusterName(clusterName); err != nil {
			return "", err
		}

		// A per-subscription capability is explicit and must not fall back to a
		// same-name global context when it is stale or invalid.
		if isStatelessConnectionCapability(clientUserID) {
			key := statelessContextKey(clusterName, clientUserID)

			selected, err := c.KubeConfigStore.GetContext(key)
			if err == nil && selected.SharedDynamicCluster {
				if err := authorizeStatelessCapability(selected, callerOwnerID(clusterName)); err != nil {
					return "", err
				}

				return clientUserID, nil
			}

			return "", errors.New("invalid stateless WebSocket capability")
		}

		// Server-context frames use an empty routing ID even when the handshake
		// carries a cookie for a same-name stateless connection.
		if clientUserID == "" {
			return "", nil
		}

		ownerCookie := auth.GetMultiplexerOwnerCookie(r, clusterName)
		if isStatelessConnectionCapability(ownerCookie) {
			return c.resolveMultiplexerCapability(
				clusterName, ownerCookie, "expired stateless WebSocket capability", callerOwnerID(clusterName))
		}

		// Older v1/v2 clients also carry a hash of the kubeconfig in a
		// subprotocol. It is accepted only after matching an already-cached
		// complete capability; the arbitrary client routing ID never is.
		if isStatelessConnectionCapability(capability) {
			return c.resolveMultiplexerCapability(
				clusterName, capability, "invalid stateless WebSocket capability", callerOwnerID(clusterName))
		}

		return "", nil
	}
}

func (c *HeadlampConfig) cachedMultiplexerOwnerID(
	r *http.Request, session multiplexerOwnerSession,
) func(string) func() (string, error) {
	var (
		ownersMu sync.Mutex
		owners   = map[string]string{}
	)

	// Handshake credentials cannot change during a connection, so a resolved
	// owner is reused. Failures are not kept, so a transient error does not
	// break later subscriptions.
	callerOwnerID := func(clusterName string) func() (string, error) {
		return func() (string, error) {
			ownersMu.Lock()
			defer ownersMu.Unlock()

			if ownerID, ok := owners[clusterName]; ok {
				return ownerID, nil
			}

			ownerID, err := c.multiplexerHandshakeOwner(
				r, clusterName, session.ownerID, session.valid)
			if err != nil {
				return "", err
			}

			owners[clusterName] = ownerID

			return ownerID, nil
		}
	}

	return callerOwnerID
}

// captureMultiplexerOwnerSession stores the pre-upgrade decision on the
// request so WebSocket registration can detect later revocation or expiry.
func captureMultiplexerOwnerSession(r *http.Request) multiplexerOwnerSession {
	session, ok := r.Context().Value(multiplexerOwnerSessionKey{}).(multiplexerOwnerSession)
	if ok {
		return session
	}

	session = multiplexerOwnerSessionAt(r, time.Now())
	*r = *r.WithContext(context.WithValue(
		r.Context(), multiplexerOwnerSessionKey{}, session))

	return session
}

// resolveMultiplexerCapability checks the owner of a cached stateless context.
// A missing capability can fall back only to a trusted global cluster.
func (c *HeadlampConfig) resolveMultiplexerCapability(
	clusterName, capability, missingCapabilityError string, callerOwnerID func() (string, error),
) (string, error) {
	key := statelessContextKey(clusterName, capability)

	selected, err := c.KubeConfigStore.GetContext(key)
	if err == nil && selected.SharedDynamicCluster {
		if err := authorizeStatelessCapability(selected, callerOwnerID); err != nil {
			return "", err
		}

		return capability, nil
	}

	if _, err := c.KubeConfigStore.GetContext(clusterName); err == nil {
		return "", nil
	}

	return "", errors.New(missingCapabilityError)
}

// multiplexerHandshakeOwner validates that explicit header credentials name
// the same account as the owner session used to revoke the WebSocket.
func (c *HeadlampConfig) multiplexerHandshakeOwner(
	r *http.Request, clusterName, sessionOwnerID string, hasOwnerSession bool,
) (string, error) {
	if !hasOwnerSession {
		return "", errDynamicOwnerTokenRequired
	}

	if !dynamicOwnerHeaderCredential(r, c) {
		return sessionOwnerID, nil
	}

	headerOwnerID, err := c.validatedLoginOwnerID(r, clusterName)
	if err != nil {
		return "", err
	}

	if subtle.ConstantTimeCompare([]byte(headerOwnerID), []byte(sessionOwnerID)) != 1 {
		return "", fmt.Errorf(
			"%w: owner session and login identify different users",
			errDynamicOwnerAuthentication,
		)
	}

	return sessionOwnerID, nil
}
