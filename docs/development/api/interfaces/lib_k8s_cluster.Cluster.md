[API](https://headlamp.dev/docs/latest/development/api) / [lib/k8s/cluster](../modules/lib_k8s_cluster.md) / Cluster

# Interface: Cluster

[lib/k8s/cluster](../modules/lib_k8s_cluster.md).Cluster

## Indexable

▪ [propName: `string`]: `any`

## Properties

### auth\_type

• **auth\_type**: `string`

Either 'oidc' or ''. '' means unknown.

#### Defined in

[lib/k8s/cluster.ts:90](https://github.com/kubernetes-sigs/headlamp/blob/fe902420496747fbf514bfe1a55b2aaab48b46f0/frontend/src/lib/k8s/cluster.ts#L90)

___

### meta\_data

• `Optional` **meta\_data**: `Object`

Metadata the backend sends with the connection, such as its source and origin.

#### Index signature

▪ [key: `string`]: `any`

#### Type declaration

| Name | Type | Description |
| :------ | :------ | :------ |
| `discoveryOrigin?` | [`ClusterDiscoveryOrigin`](lib_k8s_cluster.ClusterDiscoveryOrigin.md) | The resource a discovered connection was created from, and the connection to its cluster. |
| `presentation?` | `ConnectionPresentation` | Human-readable name and fields to show for the connection. |

#### Defined in

[lib/k8s/cluster.ts:79](https://github.com/kubernetes-sigs/headlamp/blob/fe902420496747fbf514bfe1a55b2aaab48b46f0/frontend/src/lib/k8s/cluster.ts#L79)

___

### name

• **name**: `string`

Connection key used for routes, authentication and persisted settings.

#### Defined in

[lib/k8s/cluster.ts:77](https://github.com/kubernetes-sigs/headlamp/blob/fe902420496747fbf514bfe1a55b2aaab48b46f0/frontend/src/lib/k8s/cluster.ts#L77)

___

### useToken

• `Optional` **useToken**: `boolean`

#### Defined in

[lib/k8s/cluster.ts:86](https://github.com/kubernetes-sigs/headlamp/blob/fe902420496747fbf514bfe1a55b2aaab48b46f0/frontend/src/lib/k8s/cluster.ts#L86)

___

### uses\_service\_account\_token

• `Optional` **uses\_service\_account\_token**: `boolean`

Whether requests to this cluster are authenticated with the backend's own service
account token, in which case a user-supplied token is never applied.

#### Defined in

[lib/k8s/cluster.ts:95](https://github.com/kubernetes-sigs/headlamp/blob/fe902420496747fbf514bfe1a55b2aaab48b46f0/frontend/src/lib/k8s/cluster.ts#L95)
