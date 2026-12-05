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
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/api/equality"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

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

	clusterNames := renameEntries(renamed.Clusters, existing.Clusters, usedClusters, replacedClusters, sameCluster)
	userNames := renameEntries(renamed.AuthInfos, existing.AuthInfos, usedUsers, replacedUsers, sameUser)

	for _, kubeContext := range renamed.Contexts {
		if name, ok := clusterNames[kubeContext.Cluster]; ok {
			kubeContext.Cluster = name
		}

		// An empty name means the context has no user, whatever a user without a name holds.
		if name, ok := userNames[kubeContext.AuthInfo]; ok && kubeContext.AuthInfo != "" {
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

			incoming[candidate] = entry
			delete(incoming, name)
			newNames[name] = candidate

			break
		}
	}

	return newNames
}

// removeAbandonedEntries deletes from merged the numbered clusters and users that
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

		if _, defined := renamed.Clusters[before.Cluster]; !defined &&
			!usedClusters[before.Cluster] && isNumberedName(before.Cluster, kubeContext.Cluster) {
			delete(merged.Clusters, before.Cluster)
		}

		if _, defined := renamed.AuthInfos[before.AuthInfo]; !defined &&
			!usedUsers[before.AuthInfo] && isNumberedName(before.AuthInfo, kubeContext.AuthInfo) {
			delete(merged.AuthInfos, before.AuthInfo)
		}
	}
}

// isNumberedName reports whether name is one renameEntries makes from base.
func isNumberedName(name, base string) bool {
	suffix, ok := strings.CutPrefix(name, base+"-")
	if !ok || base == "" {
		return false
	}

	_, err := strconv.Atoi(suffix)

	return err == nil
}

// sameCluster reports whether two cluster entries are configured the same,
// whichever file they were read from.
func sameCluster(a, b *clientcmdapi.Cluster) bool {
	a, b = a.DeepCopy(), b.DeepCopy()
	a.LocationOfOrigin, b.LocationOfOrigin = "", ""

	return equality.Semantic.DeepEqual(a, b)
}

// sameUser reports whether two user entries are configured the same, whichever
// file they were read from.
func sameUser(a, b *clientcmdapi.AuthInfo) bool {
	a, b = a.DeepCopy(), b.DeepCopy()
	a.LocationOfOrigin, b.LocationOfOrigin = "", ""

	return equality.Semantic.DeepEqual(a, b)
}
