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
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/dynamic/dynamicinformer"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/util/flowcontrol"
)

var (
	clusterAPIResource = schema.GroupVersionResource{Group: "cluster.x-k8s.io", Version: "v1beta2", Resource: "clusters"}
	secretResource     = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
)

const (
	clusterNameLabel        = "cluster.x-k8s.io/cluster-name"
	clusterKubeconfigSuffix = "-kubeconfig"
)

// clusterAPISource discovers Cluster API workload clusters from Clusters and their
// kubeconfig Secrets.
type clusterAPISource struct {
	// clientForConfig creates the client for a discovery root. Tests replace it.
	clientForConfig        func(*rest.Config) (dynamic.Interface, error)
	metadataForConfig      func(*rest.Config) (metadata.Interface, error)
	defaultMetadataLimiter flowcontrol.RateLimiter
}

// clusterAPISecretConnection is the projection stored by the Secret informer.
type clusterAPISecretConnection struct {
	metav1.TypeMeta
	metav1.ObjectMeta
	cluster          *api.Cluster
	defaultNamespace string
	validationErr    error
}

// DeepCopyObject implements runtime.Object for client-go's cache checks.
func (s *clusterAPISecretConnection) DeepCopyObject() runtime.Object {
	result := *s
	result.ObjectMeta = *s.DeepCopy()
	result.cluster = s.cluster.DeepCopy()

	return &result
}

// NewClusterAPISource discovers v1beta2 workload clusters without importing their credentials.
func NewClusterAPISource() Source {
	return &clusterAPISource{
		metadataForConfig: func(config *rest.Config) (metadata.Interface, error) {
			httpClient, err := kubeconfig.HTTPClientFor(config)
			if err != nil {
				return nil, err
			}

			return metadata.NewForConfigAndClient(config, httpClient)
		},
		defaultMetadataLimiter: flowcontrol.NewTokenBucketRateLimiter(
			ownerVerificationWorkers*rest.DefaultQPS, ownerVerificationWorkers*rest.DefaultBurst),
		clientForConfig: func(config *rest.Config) (dynamic.Interface, error) {
			httpClient, err := kubeconfig.HTTPClientFor(config)
			if err != nil {
				return nil, err
			}

			return dynamic.NewForConfigAndClient(config, httpClient)
		},
	}
}

// Descriptor identifies the source and the fields shown for its connections.
func (*clusterAPISource) Descriptor() Descriptor {
	return Descriptor{
		ID: "cluster_api", DisplayName: "Cluster API", Resource: clusterAPIResource,
		View: SourceView{
			NameLabel: "Cluster",
			Columns: []SourceColumn{
				{Key: logFieldNamespace, Label: "Resource namespace"}, {Key: logFieldRoot, Label: "Management context"},
			},
			DetailFields:  []SourceColumn{{Key: "secret", Label: "Kubeconfig Secret"}},
			SummaryFields: []string{logFieldNamespace, logFieldRoot},
		},
	}
}

// Watches watches the Clusters matching the selector, and the Secrets that carry a
// Cluster API cluster name label.
func (s *clusterAPISource) Watches(config *rest.Config, namespace, selector string) ([]ResourceWatch, error) {
	client, err := s.clientForConfig(config)
	if err != nil {
		return nil, err
	}

	// Share the default budget across watches so adding namespaces does not
	// multiply the metadata request rate. Honor explicit client-go limits.
	metadataConfig := rest.CopyConfig(config)
	if metadataConfig.RateLimiter == nil && metadataConfig.QPS == 0 && metadataConfig.Burst == 0 {
		metadataConfig.RateLimiter = s.defaultMetadataLimiter
	}

	reader, err := s.metadataForConfig(metadataConfig)
	if err != nil {
		return nil, err
	}

	clusters := dynamicinformer.NewFilteredDynamicSharedInformerFactory(
		client,
		0,
		namespace,
		func(opts *metav1.ListOptions) {
			opts.LabelSelector = selector
		},
	)
	secrets := dynamicinformer.NewFilteredDynamicSharedInformerFactory(
		client,
		0,
		namespace,
		func(opts *metav1.ListOptions) {
			opts.LabelSelector = clusterNameLabel
		},
	)

	secretInformer := secrets.ForResource(secretResource).Informer()
	if err := secretInformer.SetTransform(projectClusterAPISecret); err != nil {
		return nil, err
	}

	checks := &clusterAPIKubeconfigChecks{reader: reader, owners: make(map[types.NamespacedName]*clusterAPIKubeconfigPair)}

	return []ResourceWatch{
		{
			Resource: clusterAPIResource, Factory: clusters, Informer: clusters.ForResource(clusterAPIResource).Informer(),
			pendingVerification: checks.pendingVerification,
		},
		{Resource: secretResource, Factory: secrets, Informer: secretInformer},
	}, nil
}

// OwnersForChange maps a Cluster to itself and a "<cluster>-kubeconfig" Secret to its
// Cluster. Other Secrets have no owner.
func (*clusterAPISource) OwnersForChange(resource schema.GroupVersionResource, obj interface{}) []types.NamespacedName {
	owners := objectOwner(obj)
	if resource == secretResource {
		if len(owners) != 1 || !strings.HasSuffix(owners[0].Name, clusterKubeconfigSuffix) {
			return nil
		}

		owners[0].Name = strings.TrimSuffix(owners[0].Name, clusterKubeconfigSuffix)
	}

	return owners
}

// Build returns the connection of a Cluster from its kubeconfig Secret, or none while
// either of them is missing. Only the endpoint, TLS settings and namespace of the
// selected kubeconfig context are used.
func (*clusterAPISource) Build(
	root string,
	owner types.NamespacedName,
	snapshot Snapshot,
) ([]GeneratedKubeconfig, error) {
	obj, exists := snapshot.Get(clusterAPIResource, owner)
	if !exists {
		return nil, nil
	}

	cluster, ok := obj.(metav1.Object)
	if !ok {
		return nil, errors.New("unexpected Cluster API Cluster")
	}

	secretName := owner.Name + clusterKubeconfigSuffix

	obj, exists = snapshot.Get(secretResource, types.NamespacedName{Namespace: owner.Namespace, Name: secretName})
	if !exists {
		return nil, nil
	}

	connection, ok := obj.(*clusterAPISecretConnection)
	if !ok || connection.Name != secretName || connection.Namespace != owner.Namespace {
		return nil, errors.New("unexpected Cluster API Secret connection")
	}

	if !connection.matchesClusterOwner(cluster) {
		return nil, nil
	}

	if connection.validationErr != nil {
		return nil, connection.validationErr
	}

	key := makeOwnerKey(root, owner.Namespace+"/"+owner.Name)
	sum := sha256.Sum256([]byte(key))
	name := "cluster-api-" + kubeconfig.MakeDNSFriendly(key) + "--" + hex.EncodeToString(sum[:6])

	metadata, err := clusterAPIMetadata(root, owner, secretName)
	if err != nil {
		return nil, err
	}

	return []GeneratedKubeconfig{
		{
			Key:          "default",
			Name:         name,
			ClusterID:    "cluster-api/" + key,
			Config:       ConfigForCluster(name, connection.cluster.DeepCopy(), connection.defaultNamespace),
			Metadata:     map[string]json.RawMessage{"clusterAPI": metadata},
			Presentation: &kubeconfig.ConnectionPresentation{Fields: map[string]string{"secret": secretName}},
		},
	}, nil
}

// A Cluster owner reference identifies an incarnation, even if the Secret was
// written using an older Cluster API version. Control-plane providers can also
// own kubeconfigs themselves, without setting a direct Cluster reference.
func (s *clusterAPISecretConnection) matchesClusterOwner(cluster metav1.Object) bool {
	for _, ref := range s.OwnerReferences {
		if ref.Name != cluster.GetName() || ref.UID == "" || ref.UID != cluster.GetUID() {
			return false
		}
	}

	return true
}

// The cache worker and metadata workers select pairs under the runner's publication
// lock. An in-flight GET can only mark its own pair, even after it is replaced.
type clusterAPIKubeconfigChecks struct {
	reader metadata.Interface
	owners map[types.NamespacedName]*clusterAPIKubeconfigPair
}

type clusterAPIKubeconfigPair struct {
	clusterUID types.UID
	secret     *clusterAPISecretConnection
	confirmed  atomic.Bool
}

func (c *clusterAPIKubeconfigChecks) pendingVerification(owner types.NamespacedName, snapshot Snapshot) metadataCheck {
	cluster := cachedOwner(snapshot, clusterAPIResource, owner)
	key := types.NamespacedName{Namespace: owner.Namespace, Name: owner.Name + clusterKubeconfigSuffix}
	obj, _ := snapshot.Get(secretResource, key)

	secret, ok := obj.(*clusterAPISecretConnection)
	if cluster == nil || !ok || secret.validationErr != nil || len(secret.OwnerReferences) > 0 {
		delete(c.owners, owner)
		return nil
	}

	pair := c.owners[owner]
	if pair == nil || pair.clusterUID != cluster.GetUID() || pair.secret != secret {
		pair = &clusterAPIKubeconfigPair{clusterUID: cluster.GetUID(), secret: secret}
		c.owners[owner] = pair
	}

	if pair.confirmed.Load() {
		return nil
	}

	return func(ctx context.Context) (bool, error) { return c.confirm(ctx, cluster, pair) }
}

// The cached Secret preceded both live reads. Matching its current version
// after reading the Cluster proves that this pair coexisted.
func (c *clusterAPIKubeconfigChecks) confirm(
	ctx context.Context, cluster metav1.Object, pair *clusterAPIKubeconfigPair,
) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	current, err := c.currentMetadata(ctx, clusterAPIResource, cluster)
	if err != nil || current == nil || current.UID == "" || current.UID != pair.clusterUID {
		return false, err
	}

	secret := pair.secret

	current, err = c.currentMetadata(ctx, secretResource, secret)
	if err != nil || current == nil || current.UID == "" || current.UID != secret.UID ||
		current.ResourceVersion == "" || current.ResourceVersion != secret.ResourceVersion {
		return false, err
	}

	pair.confirmed.Store(true)

	return true, nil
}

func (c *clusterAPIKubeconfigChecks) currentMetadata(
	ctx context.Context, resource schema.GroupVersionResource, cached metav1.Object,
) (*metav1.PartialObjectMetadata, error) {
	objects := c.reader.Resource(resource).Namespace(cached.GetNamespace())

	current, err := objects.Get(ctx, cached.GetName(), metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return nil, nil
	}

	return current, err
}

// clusterAPIMetadata returns the public metadata that identifies a Cluster and its
// kubeconfig Secret.
func clusterAPIMetadata(root string, owner types.NamespacedName, secretName string) (json.RawMessage, error) {
	return json.Marshal(
		map[string]interface{}{
			"cluster": map[string]string{
				"root":      root,
				"namespace": owner.Namespace,
				"name":      owner.Name,
				"key":       makeOwnerKey(root, owner.Namespace+"/"+owner.Name),
			},
			"kubeconfigSecret": map[string]string{
				"namespace": owner.Namespace,
				"name":      secretName,
			},
		},
	)
}

// selectedKubeconfigContext returns the current context of config, or its only context
// when no current context is set.
func selectedKubeconfigContext(config *api.Config) (*api.Context, error) {
	if config.CurrentContext != "" {
		selected := config.Contexts[config.CurrentContext]
		if selected == nil {
			return nil, errors.New("workload kubeconfig current-context does not reference a context")
		}

		return selected, nil
	}

	if len(config.Contexts) != 1 {
		return nil, errors.New("workload kubeconfig requires current-context or exactly one context")
	}

	for _, selected := range config.Contexts {
		if selected != nil {
			return selected, nil
		}
	}

	return nil, errors.New("workload kubeconfig context is nil")
}

// projectClusterAPISecret replaces full Secrets before client-go queues or caches them.
// A malformed kubeconfig still produces an update so the runner can remove a stale connection.
func projectClusterAPISecret(obj interface{}) (interface{}, error) {
	switch secret := obj.(type) {
	case *clusterAPISecretConnection:
		return secret, nil
	case *unstructured.Unstructured:
		connection := &clusterAPISecretConnection{
			TypeMeta: metav1.TypeMeta{APIVersion: secret.GetAPIVersion(), Kind: secret.GetKind()},
			ObjectMeta: metav1.ObjectMeta{
				Name:            secret.GetName(),
				Namespace:       secret.GetNamespace(),
				UID:             secret.GetUID(),
				ResourceVersion: secret.GetResourceVersion(),
			},
		}
		if strings.HasSuffix(connection.Name, clusterKubeconfigSuffix) {
			connection.OwnerReferences = slices.DeleteFunc(secret.GetOwnerReferences(), func(ref metav1.OwnerReference) bool {
				group, _, _ := strings.Cut(ref.APIVersion, "/")
				return group != clusterAPIResource.Group || ref.Kind != "Cluster"
			})
			connection.cluster, connection.defaultNamespace, connection.validationErr = clusterAPIConnection(secret)
		}

		return connection, nil
	default:
		return nil, errors.New("unexpected Cluster API Secret object")
	}
}

// clusterAPIConnection reads only the kubeconfig of a matching Cluster API Secret and
// returns the selected connection fields. Validation errors never include Secret data.
func clusterAPIConnection(secret *unstructured.Unstructured) (*api.Cluster, string, error) {
	clusterName := secret.GetLabels()[clusterNameLabel]
	if secret.Object["type"] != "cluster.x-k8s.io/secret" || clusterName == "" ||
		secret.GetName() != clusterName+clusterKubeconfigSuffix {
		return nil, "", errors.New("kubeconfig Secret must match its Cluster API Cluster by type and label")
	}

	value, _, err := unstructured.NestedString(secret.Object, "data", "value")
	if err != nil || value == "" {
		return nil, "", errors.New("kubeconfig Secret requires data.value")
	}

	data, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		return nil, "", errors.New("invalid kubeconfig in Cluster API Secret")
	}

	config, err := clientcmd.Load(data)
	if err != nil {
		return nil, "", errors.New("invalid kubeconfig in Cluster API Secret")
	}

	selected, err := selectedKubeconfigContext(config)
	if err != nil {
		return nil, "", err
	}

	cluster, err := ConnectionCluster(config.Clusters[selected.Cluster])

	return cluster, selected.Namespace, err
}
