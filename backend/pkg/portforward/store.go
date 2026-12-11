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

var portForwardMu sync.Mutex

func portforwardstoreLocked(cache cache.Cache[interface{}], p portForward) {
	key := portforwardKeyGenerator(p)

	err := cache.Set(context.Background(), key, p)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "storing portforward")
	}
}

// portforwardstore stores a port forward in the cache.
func portforwardstore(cache cache.Cache[interface{}], p portForward) {
	portForwardMu.Lock()
	defer portForwardMu.Unlock()

	portforwardstoreLocked(cache, p)
}

// updatePortForwardStatus updates a port-forward's status in the cache only if
// the cached entry currently exists and belongs to the same lifecycle instance.
// This prevents background routines on shutdown/error from resurrecting a deleted
// port-forward or overwriting a replacement lifecycle that reused the ID. It
// reports whether the entry was written, which is false once this lifecycle has
// been deleted or replaced.
func updatePortForwardStatus(cache cache.Cache[interface{}], p portForward) bool {
	portForwardMu.Lock()
	defer portForwardMu.Unlock()

	clusterKey := p.cacheKey
	if clusterKey == "" {
		clusterKey = p.Cluster
	}

	current, err := getPortForwardByID(cache, clusterKey, p.ID)
	if err != nil {
		// Entry was deleted from cache, do not resurrect it.
		return false
	}

	// Verify that the cached entry belongs to this exact lifecycle instance.
	// mu is allocated once per started port-forward and kept across
	// reconnects, while closeChan is swapped on every reconnect.
	if current.mu != p.mu {
		// Entry was replaced by a new lifecycle instance, do not overwrite it.
		return false
	}

	portforwardstoreLocked(cache, p)

	return true
}

// stopOrDeletePortForward stops or deletes a port forward by its cluster and id.
// It takes three parameters: cluster is the name of the cluster, id is the unique identifier of the port forward,
// isStopRequest is a boolean value indicating whether to stop or delete the port forward.
// It returns an error value indicating whether the operation is successful or not.
func stopOrDeletePortForward(cache cache.Cache[interface{}], cluster string, id string, isStopRequest bool) error {
	portForwardMu.Lock()
	defer portForwardMu.Unlock()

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

	if isStopRequest {
		portforward.Status = STOPPED
		portforwardstoreLocked(cache, portforward)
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
