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

package portforward

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"sync"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/client-go/rest"
)

const (
	storeKeyPrefix = "PORT_FORWARD_"
	// storeKeySeparator separates the cluster key from the rest of a store key,
	// so one cluster's prefix never matches another cluster whose name starts
	// with the same text (e.g. "prod" and "prod-eu").
	storeKeySeparator = "\x00"
)

// storeKeyClusterPrefix returns the store key prefix for a cluster key.
// The cluster key is escaped so it never contains storeKeySeparator: stateless
// context keys are "<cluster>\x00<userID>", so without escaping, a base
// cluster's prefix would also match its users' port forwards.
func storeKeyClusterPrefix(clusterKey string) string {
	return storeKeyPrefix + url.QueryEscape(clusterKey) + storeKeySeparator
}

// portforwardKeyGenerator generates a unique key
// based on the cluster name, id,service name, and pod name.
func portforwardKeyGenerator(p portForward) string {
	clusterKey := p.cacheKey
	if clusterKey == "" {
		// Fallback for entries created before the cacheKey field existed
		// (cacheKey unset), where the cache key was derived from Cluster.
		clusterKey = p.Cluster
	}

	if p.ID != "" {
		return storeKeyClusterPrefix(clusterKey) + p.ID
	}

	key := storeKeyClusterPrefix(clusterKey)

	if p.Service != "" {
		key += p.Service
	} else if p.Pod != "" {
		key += p.Pod
	}

	return key
}

// portforwardstore stores a port forward in the cache.
func portforwardstore(cache cache.Cache[interface{}], p portForward) {
	if p.mu != nil {
		p.mu.Lock()
		defer p.mu.Unlock()
	}

	select {
	case <-p.disconnect:
		return
	default:
	}

	key := portforwardKeyGenerator(p)
	if existing, err := cache.Get(context.Background(), key); err == nil {
		if existingPF, ok := existing.(portForward); ok {
			p.ownerTokenKeys = mergeOwnerTokenKeys(existingPF.ownerTokenKeys, p.ownerTokenKeys)
		}
	}

	err := cache.Set(context.Background(), key, p)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "storing portforward")
	}
}

func mergeOwnerTokenKeys(existing, incoming []string) []string {
	merged := append([]string(nil), existing...)

	seen := make(map[string]struct{}, len(existing))
	for _, tokenKey := range existing {
		seen[tokenKey] = struct{}{}
	}

	for _, tokenKey := range incoming {
		if _, found := seen[tokenKey]; found {
			continue
		}

		merged = append(merged, tokenKey)
		seen[tokenKey] = struct{}{}
	}

	return merged
}

// stopOrDeletePortForward stops or deletes a port forward by its cluster and id.
// It takes three parameters: cluster is the name of the cluster, id is the unique identifier of the port forward,
// isStopRequest is a boolean value indicating whether to stop or delete the port forward.
// It returns an error value indicating whether the operation is successful or not.
func stopOrDeletePortForward(cache cache.Cache[interface{}], cluster string, id string, isStopRequest bool) error {
	portforward, err := getPortForwardByID(cache, cluster, id)
	if err != nil {
		//nolint:goconst // Repeated log message keys are clearer inline than as package constants
		logger.Log(logger.LevelError, map[string]string{"cluster": cluster, "id": id},
			err, "getting portforward")

		return err
	}

	// Always signal the portforward to stop, whether it's a stop or delete request.
	// This prevents orphaned goroutines and leaked ports.
	safeCloseChan(portforward.closeChan)
	closePortForwardConnections(portforward)

	if isStopRequest {
		portforward.Status = STOPPED
		portforwardstore(cache, portforward)
	} else {
		err := cache.Delete(context.Background(), portforwardKeyGenerator(portforward))
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{"cluster": cluster, "id": id},
				err, "deleting portforward")

			return err
		}
	}

	return nil
}

func closePortForwardConnections(portForward portForward) {
	if portForward.clientset == nil {
		return
	}

	restClient, ok := portForward.clientset.Discovery().RESTClient().(*rest.RESTClient)
	if !ok || restClient.Client == nil {
		return
	}

	kubeconfig.CloseIdleConnections(restClient.Client.Transport)
}

// getPortForwardList returns a list of port forwards by its cluster name.
func getPortForwardList(cache cache.Cache[interface{}], cluster string) []portForward {
	portforwards, err := cache.GetAll(context.Background(), func(key string) bool {
		return strings.HasPrefix(key, storeKeyClusterPrefix(cluster))
	})
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{"cluster": cluster},
			err, "getting portforward list")

		return nil
	}

	portForwards := []portForward{}
	for _, v := range portforwards {
		portForwards = append(portForwards, v.(portForward))
	}

	return portForwards
}

// getPortForwardByID returns a port forward by its cluster name and id.
func getPortForwardByID(cache cache.Cache[interface{}], cluster string, id string) (portForward, error) {
	cacheValue, err := cache.Get(context.Background(), storeKeyClusterPrefix(cluster)+id)
	if err != nil {
		return portForward{}, fmt.Errorf("failed to get portforward from cache: %w", err)
	}

	pf, ok := cacheValue.(portForward)
	if !ok {
		return portForward{}, fmt.Errorf("failed to convert cache value to portforward")
	}

	return pf, nil
}

func inFlightPortForwardPrefix(contextKey string) string {
	return url.QueryEscape(contextKey) + storeKeySeparator
}

// StopPortForwardsForContext stops active forwards and rejects pending starts
// owned by the resolved context key.
func StopPortForwardsForContext(sessions cache.Cache[interface{}], contextKey string) {
	if contextKey == "" {
		return
	}

	inFlightPrefix := inFlightPortForwardPrefix(contextKey)

	inFlightPortForwards.Range(func(key, value any) bool {
		if !strings.HasPrefix(key.(string), inFlightPrefix) {
			return true
		}

		if disconnect, ok := value.(chan struct{}); ok {
			safeCloseChan(disconnect)
		}

		return true
	})

	entries, err := sessions.GetAll(context.Background(), func(key string) bool {
		return strings.HasPrefix(key, storeKeyPrefix)
	})
	if err != nil {
		return
	}

	for key, value := range entries {
		pf, ok := value.(portForward)
		if !ok || pf.contextKey != contextKey {
			continue
		}

		if pf.mu != nil {
			pf.mu.Lock()
		}

		safeCloseChan(pf.disconnect)
		safeCloseChan(pf.closeChan)

		_ = sessions.Delete(context.Background(), key)

		if pf.mu != nil {
			pf.mu.Unlock()
		}

		closePortForwardConnections(pf)
	}
}

// StopPortForwardsForOwner stops only the forwards and pending starts owned by
// the Kubernetes-verified caller.
func StopPortForwardsForOwner(
	sessions cache.Cache[interface{}], contextKey, ownerKey string,
) {
	if sessions == nil || contextKey == "" || ownerKey == "" {
		return
	}

	inFlightPrefix := inFlightPortForwardPrefix(contextKey) +
		ownerKey + storeKeySeparator

	inFlightPortForwards.Range(func(key, value any) bool {
		if !strings.HasPrefix(key.(string), inFlightPrefix) {
			return true
		}

		if disconnect, ok := value.(chan struct{}); ok {
			safeCloseChan(disconnect)
		}

		return true
	})

	entries, err := sessions.GetAll(context.Background(), func(key string) bool {
		return strings.HasPrefix(key, storeKeyClusterPrefix(ownerKey))
	})
	if err != nil {
		return
	}

	for key, value := range entries {
		pf, ok := value.(portForward)
		if !ok || pf.contextKey != contextKey || pf.cacheKey != ownerKey {
			continue
		}

		if pf.mu != nil {
			pf.mu.Lock()
		}

		safeCloseChan(pf.disconnect)
		safeCloseChan(pf.closeChan)

		_ = sessions.Delete(context.Background(), key)

		if pf.mu != nil {
			pf.mu.Unlock()
		}

		closePortForwardConnections(pf)
	}
}

// HasPortForwardsForContext reports whether shared cache entries still need
// owner-scoped cleanup for this connection.
func HasPortForwardsForContext(sessions cache.Cache[interface{}], contextKey string) bool {
	if sessions == nil || contextKey == "" {
		return false
	}

	entries, err := sessions.GetAll(context.Background(), nil)
	if err != nil {
		return false
	}

	for _, value := range entries {
		pf, ok := value.(portForward)
		if ok && pf.contextKey == contextKey {
			return true
		}
	}

	return false
}

// AssociatePortForwardOwnerToken propagates a newly verified request token to
// every active forward owned by the same Kubernetes identity. The association
// then remains discoverable from another forward if this request's own forward
// is later stopped individually.
//
//nolint:funlen,gocognit // Serializes cache snapshots with teardown.
func AssociatePortForwardOwnerToken(
	sessions cache.Cache[interface{}], contextKey, ownerKey, token string,
) {
	if sessions == nil || contextKey == "" || ownerKey == "" {
		return
	}

	tokenKey := PortForwardPendingTokenKey(token)

	entries, err := sessions.GetAll(context.Background(), func(key string) bool {
		return strings.HasPrefix(key, storeKeyClusterPrefix(ownerKey))
	})
	if err != nil {
		return
	}

	for key, value := range entries {
		pf, ok := value.(portForward)
		if !ok || pf.contextKey != contextKey || pf.cacheKey != ownerKey {
			continue
		}

		if pf.mu != nil {
			pf.mu.Lock()
		}

		current, err := sessions.Get(context.Background(), key)
		if err != nil {
			if pf.mu != nil {
				pf.mu.Unlock()
			}

			continue
		}

		currentPF, ok := current.(portForward)
		if !ok || currentPF.contextKey != contextKey || currentPF.cacheKey != ownerKey {
			if pf.mu != nil {
				pf.mu.Unlock()
			}

			continue
		}

		select {
		case <-currentPF.disconnect:
			if pf.mu != nil {
				pf.mu.Unlock()
			}

			continue
		default:
		}

		found := false

		for _, existing := range currentPF.ownerTokenKeys {
			if existing == tokenKey {
				found = true

				break
			}
		}

		if found {
			if pf.mu != nil {
				pf.mu.Unlock()
			}

			continue
		}

		currentPF.ownerTokenKeys = append(currentPF.ownerTokenKeys, tokenKey)
		_ = sessions.Set(context.Background(), key, currentPF)

		if pf.mu != nil {
			pf.mu.Unlock()
		}
	}
}

// SeedPortForwardForTesting registers a minimal active forward owned by a
// verified caller. It exists for integration coverage across package boundaries.
func SeedPortForwardForTesting(
	sessions cache.Cache[interface{}],
	contextKey, ownerKey, token, id string,
) <-chan struct{} {
	disconnect := make(chan struct{})
	pf := portForward{
		mu:             &sync.Mutex{},
		ID:             id,
		Cluster:        contextKey,
		cacheKey:       ownerKey,
		contextKey:     contextKey,
		ownerTokenKeys: []string{PortForwardPendingTokenKey(token)},
		disconnect:     disconnect,
		closeChan:      make(chan struct{}),
	}
	portforwardstore(sessions, pf)

	return disconnect
}

// StopPendingPortForwards stops starts still authenticating with the current
// bearer token.
func StopPendingPortForwards(contextKey, token string) {
	prefix := inFlightPortForwardPrefix(contextKey) +
		"pending:" + PortForwardPendingTokenKey(token)

	inFlightPortForwards.Range(func(key, value any) bool {
		if !strings.HasPrefix(key.(string), prefix) {
			return true
		}

		if disconnect, ok := value.(chan struct{}); ok {
			safeCloseChan(disconnect)
		}

		return true
	})
}
