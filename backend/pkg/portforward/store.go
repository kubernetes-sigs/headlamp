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

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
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
	key := portforwardKeyGenerator(p)

	err := cache.Set(context.Background(), key, p)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "storing portforward")
	}
}

// stopOrDeletePortForward stops or deletes a port forward by its cluster and id.
// It takes three parameters: cluster is the name of the cluster, id is the unique identifier of the port forward,
// isStopRequest is a boolean value indicating whether to stop or delete the port forward.
// It returns an error value indicating whether the operation is successful or not.
func stopOrDeletePortForward(cache cache.Cache[interface{}], cluster string, id string, isStopRequest bool) error {
	storedContextSyncMu.Lock()
	defer storedContextSyncMu.Unlock()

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
	safeCloseChan(portforward.sessionStopChan)

	if portforward.storedContext &&
		portforward.isStoredContextActive != nil &&
		!portforward.isStoredContextActive(portforward.contextKey) {
		if delErr := cache.Delete(context.Background(), portforwardKeyGenerator(portforward)); delErr != nil {
			logger.Log(logger.LevelError, map[string]string{"cluster": cluster, "id": id},
				delErr, "deleting portforward for removed context")

			return delErr
		}

		return nil
	}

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

// SyncStoredContexts stops and deletes any stored-context port-forward
// sessions whose contextKey is no longer present in activeContextKeys.
// Stateless port-forwards (storedContext == false) are never affected.
func SyncStoredContexts(sessions cache.Cache[interface{}], activeContextKeys []string) {
	if sessions == nil {
		return
	}

	active := make(map[string]struct{}, len(activeContextKeys))
	for _, key := range activeContextKeys {
		active[key] = struct{}{}
	}

	storedContextSyncMu.Lock()
	defer storedContextSyncMu.Unlock()

	portforwards, err := sessions.GetAll(context.Background(), func(key string) bool {
		return strings.HasPrefix(key, storeKeyPrefix)
	})
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "listing portforwards during context sync")
		return
	}

	for key, v := range portforwards {
		pf, ok := v.(portForward)
		if !ok || !pf.storedContext || pf.contextKey == "" {
			continue
		}

		_, exists := active[pf.contextKey]
		if pf.isStoredContextActive != nil {
			exists = pf.isStoredContextActive(pf.contextKey)
		}

		if exists {
			continue
		}

		safeCloseChan(pf.closeChan)
		safeCloseChan(pf.sessionStopChan)

		if err := sessions.Delete(context.Background(), key); err != nil {
			logger.Log(logger.LevelError, map[string]string{"cluster": pf.contextKey, "id": pf.ID},
				err, "deleting portforward for removed context")
		}
	}
}
