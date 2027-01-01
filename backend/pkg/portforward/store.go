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

// beforeStoreWrite runs between the stop request check and the cache write
// of portforwardstore. Tests set it to pause a store at that point.
var beforeStoreWrite func()

// portforwardstore stores a port forward in the cache.
func portforwardstore(cache cache.Cache[interface{}], p portForward) {
	// After a stop or delete request, a port forward that is still shutting
	// down or reconnecting must not bring its entry back or show it as running.
	// The check and the write hold the request's lock, so a stop or delete
	// can not happen in between and be undone by this write.
	if p.userStop != nil {
		p.userStop.mu.Lock()
		defer p.userStop.mu.Unlock()

		switch p.userStop.Load() {
		case userStopDeleted:
			return
		case userStopStopped:
			p.Status = STOPPED
		}
	}

	if beforeStoreWrite != nil {
		beforeStoreWrite()
	}

	writePortForward(cache, p)
}

// writePortForward writes a port forward to the cache.
func writePortForward(cache cache.Cache[interface{}], p portForward) {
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
	portforward, err := getPortForwardByID(cache, cluster, id)
	if err != nil {
		//nolint:goconst // Repeated log message keys are clearer inline than as package constants
		logger.Log(logger.LevelError, map[string]string{"cluster": cluster, "id": id},
			err, "getting portforward")

		return err
	}

	// Record the request first, then close the channel of the entry as stored
	// after that. A reconnect checks the request after storing a new channel,
	// so it either sees the request or has that channel closed here.
	// Holding the request's lock until the entry is stored or removed keeps
	// a store that checked the request earlier from writing a stale snapshot
	// over the result.
	if stopState := portforward.userStop; stopState != nil {
		stopState.mu.Lock()
		defer stopState.mu.Unlock()

		state := userStopDeleted
		if isStopRequest {
			state = userStopStopped
		}

		stopState.Store(state)

		if latest, err := getPortForwardByID(cache, cluster, id); err == nil {
			portforward = latest
		}
	}

	// Always signal the portforward to stop, whether it's a stop or delete request.
	// This prevents orphaned goroutines and leaked ports.
	safeCloseChan(portforward.closeChan)

	if isStopRequest {
		portforward.Status = STOPPED
		writePortForward(cache, portforward)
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
