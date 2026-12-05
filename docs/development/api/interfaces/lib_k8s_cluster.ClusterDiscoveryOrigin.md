# Interface: ClusterDiscoveryOrigin

Defined in: lib/k8s/cluster.ts:60

The Kubernetes resource and source entry used to discover a Headlamp cluster.

## Properties

### cluster

```ts
cluster: string;
```

Defined in: lib/k8s/cluster.ts:62

Headlamp name of the management cluster, or an empty string if its connection cannot be resolved.

***

### entryKey

```ts
entryKey: string;
```

Defined in: lib/k8s/cluster.ts:72

Identifies the entry within the source resource, such as a ClusterProfile access provider.

***

### resource

```ts
resource: object;
```

Defined in: lib/k8s/cluster.ts:63

#### apiVersion

```ts
apiVersion: string;
```

#### name

```ts
name: string;
```

#### namespace

```ts
namespace: string;
```

#### plural

```ts
plural: string;
```

The Kubernetes API resource name, for example `clusterprofiles`.

#### uid

```ts
uid: string;
```
