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

package clusterdiscovery

import (
	"context"
	"errors"
	"strings"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/cache"
	"k8s.io/client-go/util/workqueue"
)

// newRootState creates the watches of a root for each of its namespaces without starting
// them. It cancels the root and reports false if any watch cannot be created.
func (r *Runner) newRootState(
	ctx context.Context,
	rootID, serverURL, fingerprint string,
	root rootConfig,
) (*rootState, bool) {
	rootCtx, cancel := context.WithCancel(ctx)

	state := &rootState{
		rootID: rootID, serverURL: serverURL, fingerprint: fingerprint, clusterKey: root.clusterKey,
		ctx: rootCtx, cancel: cancel,
	}
	for _, namespace := range root.namespaces {
		watch, ok := r.newRootWatch(state, namespace, root.restConfig)
		if !ok {
			cancel()
			return nil, false
		}

		state.watches = append(state.watches, watch)
	}

	return state, true
}

// newRootWatch creates the source's watches for one namespace and attaches the engine's
// event handlers to them. It reports false if the source fails, does not watch its owner
// resource, or returns an informer that cannot take the handlers.
func (r *Runner) newRootWatch(state *rootState, namespace string, config *rest.Config) (rootWatch, bool) {
	selector := ""
	if r.labelSelector != nil {
		selector = r.labelSelector.String()
	}

	resources, err := r.source.Watches(rest.CopyConfig(config), namespace, selector)
	if err != nil {
		logger.Log(
			logger.LevelWarn,
			map[string]string{
				"discoverySource": r.source.Descriptor().ID,
				"root":            state.rootID,
			},
			err,
			"discovery: failed to create watches",
		)

		return rootWatch{}, false
	}

	watch := rootWatch{namespace: namespace, resources: resources}
	for _, resource := range resources {
		if resource.Resource == r.source.Descriptor().Resource {
			watch.informer = resource.Informer
			watch.pendingVerification = resource.pendingVerification
		}
	}

	if watch.informer == nil {
		return rootWatch{}, false
	}

	watch.owners = workqueue.NewTyped[types.NamespacedName]()
	if watch.pendingVerification != nil {
		watch.verifications = workqueue.NewTypedRateLimitingQueue(
			workqueue.DefaultTypedControllerRateLimiter[types.NamespacedName](),
		)
		context.AfterFunc(state.ctx, watch.verifications.ShutDown)
	}

	context.AfterFunc(state.ctx, watch.owners.ShutDown)

	for _, resource := range resources {
		if err := r.addResourceHandlers(state, watch, resource); err != nil {
			return rootWatch{}, false
		}
	}

	return watch, true
}

// handleChange queues keys. The worker always reads the current owner, including
// when an earlier delete event now refers to an object that has been recreated.
func (r *Runner) handleChange(
	state *rootState, watch rootWatch, resource schema.GroupVersionResource, obj interface{},
) {
	if state.ctx.Err() != nil {
		return
	}

	for _, owner := range r.source.OwnersForChange(resource, obj) {
		watch.owners.Add(owner)
	}
}

// syncCachedOwner immediately publishes or withdraws cache-only results. Pending
// metadata cannot keep a previous owner incarnation or discovery root routable.
func (r *Runner) syncCachedOwner(state *rootState, watch rootWatch, owner types.NamespacedName) {
	r.mutationMu.Lock()
	defer r.mutationMu.Unlock()

	if state.ctx.Err() != nil || !r.isCurrentRoot(state) {
		return
	}

	var snapshot Snapshot = watch
	if watch.pendingVerification != nil {
		observed := observedSnapshot{live: watch, objects: make(map[resourceKey]interface{})}

		check := watch.pendingVerification(owner, observed)
		if !observed.current() {
			return
		}

		if check != nil {
			key := makeOwnerKey(state.rootID, owner.String())
			cluster := cachedOwner(observed, r.source.Descriptor().Resource, owner)
			r.mu.Lock()
			previous := r.owners[key]
			r.mu.Unlock()

			if cluster == nil || !r.ownerMatchesSelector(cluster) || previous.uid != cluster.GetUID() ||
				previous.rootFingerprint != state.fingerprint {
				r.pruneOwner(state, key)
			}

			watch.verifications.Add(owner)

			return
		}

		snapshot = observed
	}

	r.reconcileOwner(state, watch, owner, snapshot)
}

// verifyOwner reads metadata outside the publication lock. A successful check
// wakes the cache worker, which publishes only the current inputs.
func (r *Runner) verifyOwner(state *rootState, watch rootWatch, owner types.NamespacedName) error {
	observed := observedSnapshot{live: watch, objects: make(map[resourceKey]interface{})}

	r.mutationMu.Lock()
	check := watch.pendingVerification(owner, observed)
	r.mutationMu.Unlock()

	if check == nil || state.ctx.Err() != nil {
		return nil
	}

	confirmed, err := check(state.ctx)
	if err != nil {
		return err
	}

	if confirmed {
		watch.owners.Add(owner)
		return nil
	}

	r.mutationMu.Lock()
	defer r.mutationMu.Unlock()

	if state.ctx.Err() == nil && r.isCurrentRoot(state) && observed.current() {
		r.pruneOwner(state, makeOwnerKey(state.rootID, owner.String()))
	}

	return nil
}

// reconcileOwner publishes the connections the source builds for one owner and removes
// those it no longer returns. An owner that is missing or excluded by the label
// selector, or whose build fails, loses all of its connections.
func (r *Runner) reconcileOwner(state *rootState, watch rootWatch, owner types.NamespacedName, snapshot Snapshot) {
	key := makeOwnerKey(state.rootID, owner.Namespace+"/"+owner.Name)
	resource := r.source.Descriptor().Resource

	accessor := cachedOwner(snapshot, resource, owner)
	if accessor == nil || !r.ownerMatchesSelector(accessor) {
		r.pruneOwner(state, key)
		return
	}

	if !r.recordRootOwner(state, key, owner.Namespace) {
		return
	}

	uid := accessor.GetUID()
	generated, err := r.source.Build(state.rootID, owner, snapshot)

	// The informer cache may advance during Build. Leave a deleted or replaced owner
	// to its next event so the connection names match the data that produced them.
	if current := cachedOwner(watch, resource, owner); current == nil || current.GetUID() != uid {
		return
	}

	if err != nil {
		r.logOwnerError(key, err, "discovery: could not build connection")
		r.pruneOwner(state, key)

		return
	}

	names := make([]string, 0, len(generated))
	for _, entry := range generated {
		entry.Name = nameWithOwnerUID(entry.Name, uid)

		context, err := r.loadGenerated(state.rootID, owner, entry)
		if err != nil {
			r.logOwnerError(key, err, "discovery: ignored invalid connection")

			continue
		}

		context.Discovery.ClusterKey = state.clusterKey
		context.Discovery.ResourceUID = string(uid)

		if err = r.store.AddContext(context); err != nil {
			logger.Log(logger.LevelWarn, map[string]string{"owner": key}, err, "discovery: failed to store connection")
		}

		names = append(names, context.Name)
	}

	r.removeContexts(r.recordSyncedOwner(state, key, uid, names))
}

func (r *Runner) logOwnerError(key string, err error, message string) {
	logger.Log(logger.LevelWarn, map[string]string{
		"discoverySource": r.source.Descriptor().ID,
		"owner":           key,
	}, err, message)
}

// cachedOwner reads the metadata of the owner currently at a cache key.
func cachedOwner(snapshot Snapshot, resource schema.GroupVersionResource, owner types.NamespacedName) metav1.Object {
	obj, exists := snapshot.Get(resource, owner)
	if !exists {
		return nil
	}

	accessor, _ := obj.(metav1.Object)

	return accessor
}

// ownerMatchesSelector reports whether an owner passes the configured label selector.
func (r *Runner) ownerMatchesSelector(obj metav1.Object) bool {
	return r.labelSelector == nil || r.labelSelector.Matches(labels.Set(obj.GetLabels()))
}

// ownerKeysFromRootWatch returns the keys of the cached owners that pass the label
// selector, each mapped to its namespace.
func (r *Runner) ownerKeysFromRootWatch(rootID string, watch rootWatch) map[string]string {
	seen := map[string]string{}

	for _, obj := range watch.informer.GetIndexer().List() {
		accessor, ok := obj.(metav1.Object)
		if !ok || !r.ownerMatchesSelector(accessor) {
			continue
		}

		seen[makeOwnerKey(rootID, accessor.GetNamespace()+"/"+accessor.GetName())] = accessor.GetNamespace()
	}

	return seen
}

// isNoCRDError reports whether a watch error means that the API server does not serve resource.
func isNoCRDError(err error, resource schema.GroupVersionResource) bool {
	if err == nil {
		return false
	}

	if meta.IsNoMatchError(err) {
		return true
	}

	if !apierrors.IsNotFound(err) {
		return strings.Contains(err.Error(), "no matches for kind") && strings.Contains(err.Error(), resource.Group)
	}

	statusErr := &apierrors.StatusError{}
	if errors.As(err, &statusErr) && statusErr.ErrStatus.Details != nil {
		details := statusErr.ErrStatus.Details

		return details.Group == resource.Group &&
			(details.Kind == resource.Resource || strings.EqualFold(
				details.Kind,
				strings.TrimSuffix(resource.Resource, "s"),
			))
	}

	return strings.Contains(err.Error(), resource.Resource)
}

// addResourceHandlers routes the events of one watched resource to handleChange. Watch
// errors of the owner resource go to the root, and those of other resources are logged.
// It fails for an informer that has stopped or has already started.
func (r *Runner) addResourceHandlers(state *rootState, watch rootWatch, resource ResourceWatch) error {
	gvr := resource.Resource

	_, err := resource.Informer.AddEventHandler(cache.ResourceEventHandlerFuncs{
		AddFunc:    func(obj interface{}) { r.handleChange(state, watch, gvr, obj) },
		UpdateFunc: func(_, obj interface{}) { r.handleChange(state, watch, gvr, obj) },
		DeleteFunc: func(obj interface{}) { r.handleChange(state, watch, gvr, obj) },
	})
	if err != nil {
		return err
	}

	err = resource.Informer.SetWatchErrorHandler(func(_ *cache.Reflector, err error) {
		if gvr == r.source.Descriptor().Resource {
			r.handleRootWatchError(state, watch.namespace, err)
		} else {
			logger.Log(
				logger.LevelWarn,
				map[string]string{
					"discoverySource": r.source.Descriptor().ID,
					"root":            state.rootID,
				},
				err,
				"discovery: dependency watch error",
			)
		}
	})
	if err != nil {
		return err
	}

	return nil
}
