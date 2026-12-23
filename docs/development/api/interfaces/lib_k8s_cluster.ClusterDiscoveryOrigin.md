[API](https://headlamp.dev/docs/latest/development/api) / [lib/k8s/cluster](../modules/lib_k8s_cluster.md) / ClusterDiscoveryOrigin

# Interface: ClusterDiscoveryOrigin

[lib/k8s/cluster](../modules/lib_k8s_cluster.md).ClusterDiscoveryOrigin

The Kubernetes resource and source entry used to discover a Headlamp cluster.

## Properties

### cluster

• **cluster**: `string`

Headlamp name of the management cluster, or an empty string if its connection cannot be resolved.

#### Defined in

[lib/k8s/cluster.ts:62](https://github.com/kubernetes-sigs/headlamp/blob/fe902420496747fbf514bfe1a55b2aaab48b46f0/frontend/src/lib/k8s/cluster.ts#L62)

___

### entryKey

• **entryKey**: `string`

Identifies the entry within the source resource, such as a ClusterProfile access provider.

#### Defined in

[lib/k8s/cluster.ts:72](https://github.com/kubernetes-sigs/headlamp/blob/fe902420496747fbf514bfe1a55b2aaab48b46f0/frontend/src/lib/k8s/cluster.ts#L72)

___

### resource

• **resource**: `Object`

#### Type declaration

| Name | Type | Description |
| :------ | :------ | :------ |
| `apiVersion` | `string` | - |
| `name` | `string` | - |
| `namespace` | `string` | - |
| `plural` | `string` | The Kubernetes API resource name, for example `clusterprofiles`. |
| `uid` | `string` | - |

#### Defined in

[lib/k8s/cluster.ts:63](https://github.com/kubernetes-sigs/headlamp/blob/fe902420496747fbf514bfe1a55b2aaab48b46f0/frontend/src/lib/k8s/cluster.ts#L63)
