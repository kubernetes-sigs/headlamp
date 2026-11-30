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

package kubeconfig_test

import (
	"maps"
	"path/filepath"
	"slices"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// mergeEntry is one context with the names and values of its cluster and user.
type mergeEntry struct {
	context, cluster, server, user, token string
}

func mergeConfig(t *testing.T, entries ...mergeEntry) api.Config {
	t.Helper()

	config := api.NewConfig()

	for _, entry := range entries {
		config.Clusters[entry.cluster] = &api.Cluster{Server: entry.server}
		config.AuthInfos[entry.user] = &api.AuthInfo{Token: entry.token}
		config.Contexts[entry.context] = &api.Context{Cluster: entry.cluster, AuthInfo: entry.user}
		config.CurrentContext = entry.context
	}

	// Round-trip, as the caller passes a config it loaded from bytes.
	data, err := clientcmd.Write(*config)
	require.NoError(t, err)

	loaded, err := clientcmd.Load(data)
	require.NoError(t, err)

	return *loaded
}

// writeConfigs writes the configs one after another to a fresh directory and
// returns the resulting file.
func writeConfigs(t *testing.T, configs ...api.Config) *api.Config {
	t.Helper()

	dir := t.TempDir()

	for _, config := range configs {
		require.NoError(t, kubeconfig.WriteToFile(config, dir))
	}

	written, err := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, err)

	return written
}

// assertContext checks what a context in the written file connects to and as whom.
func assertContext(t *testing.T, written *api.Config, name, server, token string) {
	t.Helper()

	require.Contains(t, written.Contexts, name)
	kubeContext := written.Contexts[name]

	require.Contains(t, written.Clusters, kubeContext.Cluster)
	require.Contains(t, written.AuthInfos, kubeContext.AuthInfo)
	assert.Equal(t, server, written.Clusters[kubeContext.Cluster].Server, "server of %s", name)
	assert.Equal(t, token, written.AuthInfos[kubeContext.AuthInfo].Token, "token of %s", name)
}

func entryNames[T any](entries map[string]T) []string {
	return slices.Sorted(maps.Keys(entries))
}

// k3s names every cluster and user "default"; users usually rename the context.
func k3s(t *testing.T, context, server, token string) api.Config {
	t.Helper()

	return mergeConfig(t, mergeEntry{context, "default", server, "default", token})
}

func TestWriteToFileKeepsEntriesOfOtherContexts(t *testing.T) {
	written := writeConfigs(t,
		k3s(t, "a", "https://a.example.com", "token-a"),
		k3s(t, "b", "https://b.example.com", "token-b"),
		k3s(t, "c", "https://c.example.com", "token-c"),
	)

	assertContext(t, written, "a", "https://a.example.com", "token-a")
	assertContext(t, written, "b", "https://b.example.com", "token-b")
	assertContext(t, written, "c", "https://c.example.com", "token-c")
	assert.Equal(t, []string{"default", "default-1", "default-2"}, entryNames(written.Clusters))
	assert.Equal(t, []string{"default", "default-1", "default-2"}, entryNames(written.AuthInfos))
	assert.Equal(t, "c", written.CurrentContext)
}

func TestWriteToFileRenamesOnlyTheConflictingUser(t *testing.T) {
	written := writeConfigs(t,
		mergeConfig(t, mergeEntry{"a", "alpha", "https://a.example.com", "kubernetes-admin", "token-a"}),
		mergeConfig(t, mergeEntry{"b", "beta", "https://b.example.com", "kubernetes-admin", "token-b"}),
	)

	assertContext(t, written, "a", "https://a.example.com", "token-a")
	assertContext(t, written, "b", "https://b.example.com", "token-b")
	assert.Equal(t, []string{"alpha", "beta"}, entryNames(written.Clusters))
	assert.Equal(t, []string{"kubernetes-admin", "kubernetes-admin-1"}, entryNames(written.AuthInfos))
}

func TestWriteToFileSharesIdenticalEntries(t *testing.T) {
	written := writeConfigs(t,
		k3s(t, "a", "https://a.example.com", "token-a"),
		k3s(t, "also-a", "https://a.example.com", "token-a"),
	)

	assertContext(t, written, "also-a", "https://a.example.com", "token-a")
	assert.Equal(t, []string{"default"}, entryNames(written.Clusters))
	assert.Equal(t, []string{"default"}, entryNames(written.AuthInfos))
}

func TestWriteToFileReusesRenamedEntriesWhenAddedAgain(t *testing.T) {
	written := writeConfigs(t,
		k3s(t, "a", "https://a.example.com", "token-a"),
		k3s(t, "b", "https://b.example.com", "token-b"),
		k3s(t, "b", "https://b.example.com", "token-b"),
		k3s(t, "b", "https://moved.example.com", "new-token-b"),
	)

	assertContext(t, written, "a", "https://a.example.com", "token-a")
	assertContext(t, written, "b", "https://moved.example.com", "new-token-b")
	assert.Equal(t, []string{"default", "default-1"}, entryNames(written.Clusters))
	assert.Equal(t, []string{"default", "default-1"}, entryNames(written.AuthInfos))
}

func TestWriteToFileUpdatesAUserSharedOnlyByReplacedContexts(t *testing.T) {
	both := func(token string) api.Config {
		return mergeConfig(t,
			mergeEntry{"a", "alpha", "https://a.example.com", "admin", token},
			mergeEntry{"b", "beta", "https://b.example.com", "admin", token},
		)
	}

	written := writeConfigs(t, both("old-token"), both("new-token"))

	assertContext(t, written, "a", "https://a.example.com", "new-token")
	assertContext(t, written, "b", "https://b.example.com", "new-token")
	assert.Equal(t, []string{"admin"}, entryNames(written.AuthInfos))
}

func TestWriteToFileKeepsAUserSharedWithAContextThatIsNotReplaced(t *testing.T) {
	written := writeConfigs(t,
		mergeConfig(t,
			mergeEntry{"a", "alpha", "https://a.example.com", "admin", "old-token"},
			mergeEntry{"b", "beta", "https://b.example.com", "admin", "old-token"},
		),
		mergeConfig(t, mergeEntry{"b", "beta", "https://b.example.com", "admin", "new-token"}),
	)

	assertContext(t, written, "a", "https://a.example.com", "old-token")
	assertContext(t, written, "b", "https://b.example.com", "new-token")
}

func TestWriteToFileDoesNotTakeAnIncomingName(t *testing.T) {
	incoming := mergeConfig(t,
		mergeEntry{"b", "default", "https://b.example.com", "default", "token-b"},
		mergeEntry{"c", "default-1", "https://c.example.com", "default-1", "token-c"},
	)
	before := incoming.DeepCopy()

	written := writeConfigs(t, k3s(t, "a", "https://a.example.com", "token-a"), incoming)

	assertContext(t, written, "a", "https://a.example.com", "token-a")
	assertContext(t, written, "b", "https://b.example.com", "token-b")
	assertContext(t, written, "c", "https://c.example.com", "token-c")
	assert.Equal(t, before, &incoming, "the caller's config must not change")
}

func TestWriteToFileLeavesAnonymousContextsWithoutAUser(t *testing.T) {
	anonymous := func(context string) api.Config {
		config := api.NewConfig()
		config.Clusters[context] = &api.Cluster{Server: "https://" + context + ".example.com"}
		config.Contexts[context] = &api.Context{Cluster: context}

		return *config
	}
	incoming := anonymous("b")
	incoming.AuthInfos[""] = &api.AuthInfo{Token: "token-without-a-name"}

	written := writeConfigs(t, anonymous("a"), incoming)

	require.Contains(t, written.Contexts, "a")
	require.Contains(t, written.Contexts, "b")
	assert.Empty(t, written.Contexts["a"].AuthInfo)
	assert.NotContains(t, written.AuthInfos, "", "the user without a name must not become the other context's")

	// An empty user name is looked up like any other, so the user follows its context.
	require.NotEmpty(t, written.Contexts["b"].AuthInfo)
	require.Contains(t, written.AuthInfos, written.Contexts["b"].AuthInfo)
	assert.Equal(t, "token-without-a-name", written.AuthInfos[written.Contexts["b"].AuthInfo].Token)
}

// filesShared is a context of the entries that several contexts share, which refer to files by
// a relative path.
func filesShared(context string) api.Config {
	config := api.NewConfig()
	config.Clusters["shared"] = &api.Cluster{Server: "https://shared.example.com", CertificateAuthority: "ca.crt"}
	config.AuthInfos["shared"] = &api.AuthInfo{ClientCertificate: "client.crt", ClientKey: "client.key"}
	config.Contexts[context] = &api.Context{Cluster: "shared", AuthInfo: "shared"}

	return *config
}

func TestWriteToFileSharesEntriesThatReferToFilesByARelativePath(t *testing.T) {
	// The merge stores paths relative to the file as absolute ones, so the third write meets
	// stored paths that the same entry does not have.
	written := writeConfigs(t, filesShared("a"), filesShared("b"), filesShared("c"))

	assert.Equal(t, []string{"a", "b", "c"}, entryNames(written.Contexts))
	assert.Equal(t, []string{"shared"}, entryNames(written.Clusters))
	assert.Equal(t, []string{"shared"}, entryNames(written.AuthInfos))
}

func TestWriteToFileKeepsAnEntryNoContextUses(t *testing.T) {
	first := k3s(t, "a", "https://a.example.com", "token-a")
	first.Clusters["default-1"] = &api.Cluster{Server: "https://spare.example.com"}
	first.AuthInfos["default-1"] = &api.AuthInfo{Token: "spare-token"}

	written := writeConfigs(t, first, k3s(t, "b", "https://b.example.com", "token-b"))

	assertContext(t, written, "b", "https://b.example.com", "token-b")
	require.Contains(t, written.Clusters, "default-1")
	require.Contains(t, written.AuthInfos, "default-1")
	assert.Equal(t, "https://spare.example.com", written.Clusters["default-1"].Server)
	assert.Equal(t, "spare-token", written.AuthInfos["default-1"].Token)
}

func TestWriteToFileRemovesEntriesAContextLeavesForThePlainName(t *testing.T) {
	dir := t.TempDir()
	configFile := filepath.Join(dir, "config")

	require.NoError(t, kubeconfig.WriteToFile(k3s(t, "a", "https://a.example.com", "token-a"), dir))
	require.NoError(t, kubeconfig.WriteToFile(k3s(t, "b", "https://b.example.com", "token-b"), dir))
	require.NoError(t, kubeconfig.RemoveContextFromFile("a", configFile))
	require.NoError(t, kubeconfig.WriteToFile(k3s(t, "b", "https://b.example.com", "new-token-b"), dir))

	written, err := clientcmd.LoadFromFile(configFile)
	require.NoError(t, err)

	assertContext(t, written, "b", "https://b.example.com", "new-token-b")
	assert.Equal(t, []string{"default"}, entryNames(written.Clusters))
	assert.Equal(t, []string{"default"}, entryNames(written.AuthInfos))
}

func TestWriteToFileKeepsAUserAContextStopsUsing(t *testing.T) {
	written := writeConfigs(t,
		mergeConfig(t, mergeEntry{"a", "alpha", "https://a.example.com", "admin", "token-admin"}),
		mergeConfig(t, mergeEntry{"a", "alpha", "https://a.example.com", "viewer", "token-viewer"}),
	)

	assertContext(t, written, "a", "https://a.example.com", "token-viewer")
	assert.Equal(t, []string{"admin", "viewer"}, entryNames(written.AuthInfos))
}

// Numbered names written by hand are not ones the merge made, so they are kept.
func TestWriteToFileKeepsNumberedNamesWrittenByHand(t *testing.T) {
	written := writeConfigs(t,
		mergeConfig(t, mergeEntry{"a", "prod-1", "https://old.example.com", "admin-1", "old-token"}),
		mergeConfig(t, mergeEntry{"a", "prod", "https://new.example.com", "admin", "new-token"}),
	)

	assertContext(t, written, "a", "https://new.example.com", "new-token")
	assert.Equal(t, []string{"prod", "prod-1"}, entryNames(written.Clusters))
	assert.Equal(t, []string{"admin", "admin-1"}, entryNames(written.AuthInfos))
}

// A renamed context can share an entry that was there already. It stays when the
// context moves on, as the merge did not make it.
func TestWriteToFileKeepsASharedEntryItDidNotMake(t *testing.T) {
	dir := t.TempDir()
	configFile := filepath.Join(dir, "config")

	first := k3s(t, "a", "https://a.example.com", "token-a")
	first.Clusters["default-1"] = &api.Cluster{Server: "https://b.example.com"}
	first.AuthInfos["default-1"] = &api.AuthInfo{Token: "token-b"}
	b := k3s(t, "b", "https://b.example.com", "token-b")

	require.NoError(t, kubeconfig.WriteToFile(first, dir))
	require.NoError(t, kubeconfig.WriteToFile(b, dir))
	require.NoError(t, kubeconfig.RemoveContextFromFile("a", configFile))
	require.NoError(t, kubeconfig.WriteToFile(b, dir))

	written, err := clientcmd.LoadFromFile(configFile)
	require.NoError(t, err)

	assertContext(t, written, "b", "https://b.example.com", "token-b")
	assert.Equal(t, []string{"default", "default-1"}, entryNames(written.Clusters))
	assert.Equal(t, []string{"default", "default-1"}, entryNames(written.AuthInfos))
}
