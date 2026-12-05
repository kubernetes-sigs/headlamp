# Interface: Cluster

Defined in: lib/k8s/cluster.ts:75

## Indexable

```ts
[propName: string]: any
```

## Properties

### auth\_type

```ts
auth_type: string;
```

Defined in: lib/k8s/cluster.ts:90

Either 'oidc' or ''. '' means unknown.

***

### meta\_data?

```ts
optional meta_data?: object;
```

Defined in: lib/k8s/cluster.ts:79

Metadata the backend sends with the connection, such as its source and origin.

#### Index Signature

```ts
[key: string]: any
```

#### discoveryOrigin?

```ts
optional discoveryOrigin?: ClusterDiscoveryOrigin;
```

The resource a discovered connection was created from, and the connection to its cluster.
See [ClusterDiscoveryOrigin](lib_k8s_cluster.ClusterDiscoveryOrigin.md).

#### presentation?

```ts
optional presentation?: ConnectionPresentation;
```

Human-readable name and fields to show for the connection.

***

### name

```ts
name: string;
```

Defined in: lib/k8s/cluster.ts:77

Connection key used for routes, authentication and persisted settings.

***

### uses\_service\_account\_token?

```ts
optional uses_service_account_token?: boolean;
```

Defined in: lib/k8s/cluster.ts:95

Whether requests to this cluster are authenticated with the backend's own service
account token, in which case a user-supplied token is never applied.

***

### useToken?

```ts
optional useToken?: boolean;
```

Defined in: lib/k8s/cluster.ts:86
