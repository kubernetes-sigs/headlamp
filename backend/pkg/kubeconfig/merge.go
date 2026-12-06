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

package kubeconfig

import (
	"encoding/json"
	"fmt"
	"maps"
	"path/filepath"
	"slices"

	"k8s.io/apimachinery/pkg/api/equality"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// renamedFromExtension marks a cluster or user that was stored under a numbered
// name, and holds the name it had in the added kubeconfig. Only marked entries
// are removed again, as numbered names can be written by hand too.
const renamedFromExtension = "headlamp_renamed_from"

// withResolvedPaths returns a copy of config in which the files its clusters and users refer to
// have absolute paths. The loader that merges the files resolves relative paths against the
// directory they are in, so entries are only the same entry once they are compared that way.
func withResolvedPaths(config *clientcmdapi.Config, dir string) *clientcmdapi.Config {
	resolved := config.DeepCopy()

	// A path that cannot be made absolute is left as it is, and then compares as it was written.
	base, err := filepath.Abs(dir)
	if err != nil {
		return resolved
	}

	for _, cluster := range resolved.Clusters {
		_ = clientcmd.ResolvePaths(clientcmd.GetClusterFileReferences(cluster), base)
	}

	for _, user := range resolved.AuthInfos {
		_ = clientcmd.ResolvePaths(clientcmd.GetAuthInfoFileReferences(user), base)
	}

	return resolved
}

// renameConflictingEntries returns a copy of incoming that can be merged over
// existing without changing the contexts that only existing defines. A cluster
// or user that one of those contexts uses, and that incoming defines
// differently, is renamed in the copy, and incoming's contexts follow it.
//
// Contexts that incoming does define are replaced, so entries that only they
// use are overwritten under the same name.
func renameConflictingEntries(incoming clientcmdapi.Config, existing *clientcmdapi.Config) *clientcmdapi.Config {
	renamed := incoming.DeepCopy()
	usedClusters, usedUsers := map[string]bool{}, map[string]bool{}
	replacedClusters, replacedUsers := map[string]bool{}, map[string]bool{}

	for name, kubeContext := range existing.Contexts {
		clusters, users := usedClusters, usedUsers
		if _, replaced := incoming.Contexts[name]; replaced {
			clusters, users = replacedClusters, replacedUsers
		}

		clusters[kubeContext.Cluster] = true
		users[kubeContext.AuthInfo] = true
	}

	clusterNames := renameEntries(renamed.Clusters, existing.Clusters, usedClusters, replacedClusters,
		sameCluster, clusterExtensions)
	userNames := renameEntries(renamed.AuthInfos, existing.AuthInfos, usedUsers, replacedUsers,
		sameUser, userExtensions)

	for _, kubeContext := range renamed.Contexts {
		if name, ok := clusterNames[kubeContext.Cluster]; ok {
			kubeContext.Cluster = name
		}

		// An empty name is looked up like any other: a user without a name is the one such a
		// context uses, so it moves with the context when it is renamed.
		if name, ok := userNames[kubeContext.AuthInfo]; ok {
			kubeContext.AuthInfo = name
		}
	}

	return renamed
}

// renameEntries gives a numbered name, such as "default-1", to each incoming
// entry that would replace a different existing entry which is in use. It
// returns the new names by old name.
//
// A numbered name is taken again if it already holds the same entry, or one that
// only replaced contexts use, so adding the same kubeconfig twice does not keep
// adding entries. Any other existing entry keeps its name.
func renameEntries[T any](
	incoming, existing map[string]*T,
	inUse, replaced map[string]bool,
	same func(a, b *T) bool,
	extensions func(*T) *map[string]runtime.Object,
) map[string]string {
	conflicts := func(name string, entry *T) bool {
		current, ok := existing[name]

		return inUse[name] && (!ok || !same(current, entry))
	}
	// An entry no context uses may still be one that was added by hand.
	unrelated := func(name string, entry *T) bool {
		current, ok := existing[name]

		return ok && !replaced[name] && !same(current, entry)
	}

	newNames := map[string]string{}

	// Sorted, so that the result does not depend on map iteration order.
	for _, name := range slices.Sorted(maps.Keys(incoming)) {
		entry := incoming[name]
		if !conflicts(name, entry) {
			continue
		}

		for suffix := 1; ; suffix++ {
			candidate := fmt.Sprintf("%s-%d", name, suffix)
			if _, taken := incoming[candidate]; taken || conflicts(candidate, entry) || unrelated(candidate, entry) {
				continue
			}

			// An entry that is there already without the mark was not made here.
			if current, ok := existing[candidate]; !ok || renamedFrom(*extensions(current)) != "" {
				markRenamedFrom(extensions(entry), name)
			}

			incoming[candidate] = entry
			delete(incoming, name)
			newNames[name] = candidate

			break
		}
	}

	return newNames
}

// removeAbandonedEntries deletes from merged the renamed clusters and users that
// replaced contexts used before and that nothing uses now. This happens once the
// context that had the plain name is gone and the replaced context takes it back.
func removeAbandonedEntries(merged, existing *clientcmdapi.Config, incoming, renamed clientcmdapi.Config) {
	usedClusters, usedUsers := map[string]bool{}, map[string]bool{}

	for _, kubeContext := range merged.Contexts {
		usedClusters[kubeContext.Cluster] = true
		usedUsers[kubeContext.AuthInfo] = true
	}

	for name, kubeContext := range incoming.Contexts {
		before, ok := existing.Contexts[name]
		if !ok {
			continue
		}

		cluster, ok := existing.Clusters[before.Cluster]
		if _, defined := renamed.Clusters[before.Cluster]; ok && !defined && !usedClusters[before.Cluster] &&
			kubeContext.Cluster != "" && renamedFrom(cluster.Extensions) == kubeContext.Cluster {
			delete(merged.Clusters, before.Cluster)
		}

		user, ok := existing.AuthInfos[before.AuthInfo]
		if _, defined := renamed.AuthInfos[before.AuthInfo]; ok && !defined && !usedUsers[before.AuthInfo] &&
			kubeContext.AuthInfo != "" && renamedFrom(user.Extensions) == kubeContext.AuthInfo {
			delete(merged.AuthInfos, before.AuthInfo)
		}
	}
}

func clusterExtensions(cluster *clientcmdapi.Cluster) *map[string]runtime.Object {
	return &cluster.Extensions
}

func userExtensions(user *clientcmdapi.AuthInfo) *map[string]runtime.Object {
	return &user.Extensions
}

// renamedFromValue is what the renamedFromExtension of an entry holds.
type renamedFromValue struct {
	Name string `json:"name"`
}

func markRenamedFrom(extensions *map[string]runtime.Object, name string) {
	// Marshaling a struct of one string cannot fail.
	raw, _ := json.Marshal(renamedFromValue{Name: name})

	if *extensions == nil {
		*extensions = map[string]runtime.Object{}
	}

	(*extensions)[renamedFromExtension] = &runtime.Unknown{Raw: raw, ContentType: runtime.ContentTypeJSON}
}

// renamedFrom returns the name an entry was renamed from, or "" if it was not.
func renamedFrom(extensions map[string]runtime.Object) string {
	unknown, ok := extensions[renamedFromExtension].(*runtime.Unknown)
	if !ok {
		return ""
	}

	var value renamedFromValue
	if err := json.Unmarshal(unknown.Raw, &value); err != nil {
		return ""
	}

	return value.Name
}

// sameCluster reports whether two cluster entries are configured the same,
// whichever file they were read from and whether or not they were renamed.
func sameCluster(a, b *clientcmdapi.Cluster) bool {
	a, b = a.DeepCopy(), b.DeepCopy()
	a.LocationOfOrigin, b.LocationOfOrigin = "", ""
	delete(a.Extensions, renamedFromExtension)
	delete(b.Extensions, renamedFromExtension)

	return equality.Semantic.DeepEqual(a, b)
}

// sameUser reports whether two user entries are configured the same, whichever
// file they were read from and whether or not they were renamed.
func sameUser(a, b *clientcmdapi.AuthInfo) bool {
	a, b = a.DeepCopy(), b.DeepCopy()
	a.LocationOfOrigin, b.LocationOfOrigin = "", ""
	delete(a.Extensions, renamedFromExtension)
	delete(b.Extensions, renamedFromExtension)

	return equality.Semantic.DeepEqual(a, b)
}
