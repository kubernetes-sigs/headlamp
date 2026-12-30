---
title: In-cluster
sidebar_position: 1
---

A common use case for any Kubernetes web UI is to deploy it in-cluster and
set up an ingress server for having it available to users.

## Using Helm

The easiest way to install headlamp in your existing cluster is to
use [helm](https://helm.sh/docs/intro/quickstart/) with our [helm chart](https://github.com/kubernetes-sigs/headlamp/tree/main/charts/headlamp).

```bash
# first add our custom repo to your local helm repositories
helm repo add headlamp https://kubernetes-sigs.github.io/headlamp/

# now you should be able to install headlamp via helm
helm install my-headlamp headlamp/headlamp --namespace kube-system
```

As usual, it is possible to configure the helm release via the [values file](https://github.com/kubernetes-sigs/headlamp/blob/main/charts/headlamp/values.yaml) or setting your preferred values directly.

```bash
# install headlamp with your own values.yaml
helm install my-headlamp headlamp/headlamp --namespace kube-system -f values.yaml

# install headlamp by setting your values directly
helm install my-headlamp headlamp/headlamp --namespace kube-system --set replicaCount=2
```

By default, a fresh install of the chart creates the Headlamp ServiceAccount
but does not bind it to `cluster-admin` or any other role. During a Helm upgrade,
the chart's automatic value preserves an existing legacy binding until an
administrator explicitly migrates it. Users continue to access Kubernetes with
their own credentials and permissions. See the chart's
[ServiceAccount permissions and migration](https://github.com/kubernetes-sigs/headlamp/blob/main/charts/headlamp/README.md#serviceaccount-permissions-and-migration)
guidance when enabling a server-side discovery feature or upgrading an older
release.

### Cluster Inventory

Cluster Inventory lets a shared Headlamp deployment discover clusters from
`ClusterProfile` resources. Each user signs in through Headlamp's OIDC provider;
the discovered Kubernetes API server validates that user's token and applies
that user's RBAC permissions.

```yaml
config:
  oidc:
    clientID: headlamp
    clientSecret: your-client-secret
    issuerURL: https://idp.example.com
    scopes: profile,email,offline_access
  clusterInventory:
    enabled: true
    namespaces:
      - inventory-team-a
      - inventory-team-b
```

All discovered clusters' API servers must trust the same OIDC issuer and client
as Headlamp. `offline_access` enables refresh tokens when the identity provider
requires that scope. Enabling Inventory without an OIDC client ID and issuer is
an error. Inventory remains an experimental/alpha feature and is disabled by
default.

| Connection                                           | Credential used        | Required permission                                            |
| ---------------------------------------------------- | ---------------------- | -------------------------------------------------------------- |
| Headlamp reads ClusterProfiles on the inventory root | Pod service account    | Get, list, and watch ClusterProfiles in the watched namespaces |
| A user opens a discovered cluster                    | That user's OIDC token | RBAC granted to that user on the discovered cluster            |

Without an explicit namespace list, Headlamp watches its pod namespace. Set
`namespaces: ["*"]` to watch all namespaces with equivalent cluster-wide
ClusterProfile access; `*` cannot be combined with named namespaces. The default
label selector excludes profiles carrying `headlamp.dev/ignore`.

Each valid `status.accessProviders` entry becomes a selectable connection, with
`-<access-provider-name>` and a hash of the ClusterProfile's UID appended to its
context name. Its `cluster` supplies the
HTTPS endpoint, inline CA data, TLS settings, and proxy URL. Invalid entries are
excluded independently. Provider names do not select credentials.
Headlamp does not execute access-provider plugins or read cluster credentials
from Inventory. The Helm chart ignores the former defaults
`accessProvidersConfig: {}` and `plugins: []` and rejects nonempty settings under
either key. The `--cluster-inventory-provider-file` flag returns an error.

### Cluster API

Set `config.clusterAPI.enabled: true` to discover v1beta2 Cluster API workloads
using the same OIDC configuration as Cluster Inventory. For example:

```yaml
config:
  clusterAPI:
    enabled: true
    namespaces: [workload-team-a]
```

Headlamp reads each Cluster and its `<cluster>-kubeconfig` Secret in the same
namespace for connection and TLS information. It uses each signed-in user's OIDC
identity, without using credentials in that Secret for workload access.
The management identity needs `get`, `list`, and `watch` on `clusters` in
`cluster.x-k8s.io` and core `secrets` in the selected namespaces.
See [Cluster API discovery](../../development/cluster-api-discovery.md) for the Secret
contract and supported settings.

### Upgrading Cluster Inventory and Cluster API connections

Cluster Inventory and Cluster API connection names now include a hash of the
ClusterProfile or Cluster UID. When upgrading from a version without this suffix,
existing connections receive new names even if the Kubernetes resources are
unchanged. Open each connection and sign in again, update bookmarked URLs, and
reapply any Headlamp settings saved under the old connection name.

### Namespace discovery for namespace-scoped users

Users who may not list namespaces (for example OIDC users with only
namespace-scoped RoleBindings) otherwise see empty lists until they configure
**Settings > Allowed namespaces** by hand. With namespace discovery enabled,
Headlamp finds the namespaces they can work in:

```yaml
config:
  extraArgs:
    - -enable-namespace-discovery
```

How it works:

- The Headlamp service account lists the namespace **names**. This is the only
  request made with the service account, so it needs `list` on `namespaces`.
  Grant this separately; the chart does not provide that permission by default.
- For each namespace, Headlamp sends a SelfSubjectAccessReview **with the
  user's own token**. A namespace is shown when the user may get that
  namespace or list pods, deployments, services or configmaps there. Users
  therefore only see the names of namespaces they can already access, and the
  decision comes from the API server's authorizers (RBAC, webhooks such as EKS
  access entries, ...).
- Users who may list namespaces are not affected. Results are cached for one
  minute per user, and the UI refreshes them every minute and after every
  login, logout or token change.
- Namespaces configured in **Settings > Allowed namespaces** (manual list or
  label selector) take precedence over discovered namespaces.

The flag only works with `-in-cluster`, and only for the in-cluster context.

One discovery run needs up to 5 access reviews per namespace the user cannot
access. With the defaults (`-namespace-discovery-qps=100`,
`-namespace-discovery-timeout=30s`) that covers roughly 600 namespaces. For
larger clusters raise either value, for example:

```yaml
config:
  extraArgs:
    - -enable-namespace-discovery
    - -namespace-discovery-qps=300
```

When a run hits the time limit, Headlamp logs a warning and the UI falls back
to the behaviour without discovery.

## Using simple yaml

We also maintain a simple/vanilla [file](https://github.com/kubernetes-sigs/headlamp/blob/main/kubernetes-headlamp.yaml)
for setting up a Headlamp deployment and service. Be sure to review it and change
anything you need. Like the Helm chart, the sample now runs Headlamp with a
read-only root filesystem as UID/GID 100/101. It mounts `emptyDir` volumes at
`/tmp` and places Headlamp's XDG and user-plugin configuration below it. The
raw manifest leaves Helm disabled, so it does not grant Helm-specific
configuration, cache, or data paths. Its `/headlamp/plugins` image directory
remains read-only; catalog-installed user plugins use
`/tmp/.config/Headlamp/user-plugins` and remain writable. This keeps readiness
and user-plugin updates writable without masking image-baked plugins or making
other image paths writable.

If you're happy with the options in this deployment file, and assuming
you have a running Kubernetes cluster and your `kubeconfig` pointing to it,
you can run:

```bash
kubectl apply -f https://raw.githubusercontent.com/kubernetes-sigs/headlamp/main/kubernetes-headlamp.yaml
```

**Custom images/plugins that write outside `/tmp`, configured XDG/Helm paths,
or the configured plugin directory require extra narrow mounts or the
documented opt-out.** Mount only the specific additional path at the required
permissions; do not make the root filesystem writable for one custom path.
For example:

```yaml
containers:
  - name: headlamp
    volumeMounts:
      - name: custom-data
        mountPath: /var/lib/headlamp-custom
volumes:
  - name: custom-data
    emptyDir: {}
```

Custom `plugins-dir` paths likewise need their own writable mount. If you
intentionally need the previous compatibility behavior, set
`readOnlyRootFilesystem: false` in the Headlamp container's `securityContext`;
this is the raw-YAML equivalent of the chart opt-out. Changing only the chart
value does not affect this manifest. When enabling Helm, add only the writable
configuration, cache, and data paths it needs. When overriding XDG or Helm
environment paths, add writable volumes only at the selected paths.

To reproduce the former raw-manifest locations rather than merely re-enable
root writes, also remove `XDG_CONFIG_HOME=/tmp/.config` (or point it back to
the desired mounted path) and adjust any existing mounts for kubeconfigs and
catalog-installed user plugins.

## Optional TLS Backend Termination

Headlamp supports optional TLS termination at the backend server. The default is to terminate at the ingress (default) or optionally directly at the Headlamp container. This enables use cases such as NGINX TLS passthrough and transport server. See [tls](./tls.md) for details and usage.

## Use a non-default kube config file

When Headlamp runs with the `-in-cluster` flag (the default for the Helm chart
and the sample deployment YAML), it automatically creates a cluster context
named `main` from the pod's service account. This context exists only in
memory: no kubeconfig file is written to the pod's filesystem. You do not need
to provide, generate, or mount any kubeconfig file for Headlamp to access the
cluster it is running in.

Mounting extra kubeconfig files is only needed if you want Headlamp to show
**additional** clusters besides the one it is deployed to.

:::note
In in-cluster mode, the standard `KUBECONFIG` environment variable is
ignored. Mounting a file is not enough: explicitly pass its path with
`-kubeconfig` or set `HEADLAMP_CONFIG_KUBECONFIG`. This declaration marks the
connection as operator-trusted. The desktop dynamic-persistence path under
`/home/headlamp/.config/Headlamp/kubeconfigs` is deliberately not loaded in
shared deployments. Kubeconfig files are read when the server starts, so
restart the pod after changing them.
:::

:::warning Upgrading a deployment that mounts the default kubeconfig path
Earlier versions loaded a kubeconfig mounted at
`/home/headlamp/.config/Headlamp/kubeconfigs/config` without any argument.
That is where desktop Headlamp saves the clusters users add, so in-cluster mode
no longer loads it: its clusters would be shared with every user. A deployment
that still mounts a kubeconfig there starts without those clusters and logs a
warning. Do not reuse that managed persistence path as an administrator
kubeconfig: Headlamp now rejects the overlap. Move the administrator kubeconfig
to a separate path and pass that path with `-kubeconfig` in `config.extraArgs`,
as shown below. The clusters are then listed with the origin _Kubeconfig_
instead of _Plugin_.
:::

First, store the kubeconfig for the extra cluster(s) in a Secret. The examples
below assume Headlamp is installed in the `kube-system` namespace:

```bash
kubectl create secret generic headlamp-kubeconfig \
  --from-file=config=./my-kubeconfig \
  --namespace kube-system
```

### Mount a trusted kubeconfig with the -kubeconfig argument

Mount the Secret wherever you like and pass the path with the `-kubeconfig`
argument through `config.extraArgs`:

```yaml
config:
  extraArgs:
    - -kubeconfig=/headlamp/kubeconfig/config
volumeMounts:
  - name: kubeconfig
    mountPath: /headlamp/kubeconfig
    readOnly: true
volumes:
  - name: kubeconfig
    secret:
      secretName: headlamp-kubeconfig
```

### Use several kubeconfig files

If you need to use more than one kubeconfig file at the same time, you can
list each file path with a ":" separator in the `-kubeconfig` argument:

```yaml
config:
  extraArgs:
    - -kubeconfig=/headlamp/kubeconfig/cluster-a:/headlamp/kubeconfig/cluster-b
volumeMounts:
  - name: kubeconfig
    mountPath: /headlamp/kubeconfig
    readOnly: true
volumes:
  - name: kubeconfig
    secret:
      secretName: headlamp-kubeconfig
```

with a Secret that contains one key per kubeconfig file:

```bash
kubectl create secret generic headlamp-kubeconfig \
  --from-file=cluster-a=./cluster-a-kubeconfig \
  --from-file=cluster-b=./cluster-b-kubeconfig \
  --namespace kube-system
```

### Using plain YAML instead of Helm

If you deploy Headlamp with a plain manifest (like
[kubernetes-headlamp.yaml](https://github.com/kubernetes-sigs/headlamp/blob/main/kubernetes-headlamp.yaml)),
apply the same idea directly on the Deployment:

```yaml
spec:
  template:
    spec:
      containers:
        - name: headlamp
          image: ghcr.io/headlamp-k8s/headlamp:latest
          args:
            - '-in-cluster'
            - '-plugins-dir=/headlamp/plugins'
            - '-kubeconfig=/headlamp/kubeconfig/config'
          volumeMounts:
            - name: kubeconfig
              mountPath: /headlamp/kubeconfig
              readOnly: true
      volumes:
        - name: kubeconfig
          secret:
            secretName: headlamp-kubeconfig
```

## Exposing Headlamp with an ingress server

With the instructions in the previous section, the Headlamp service should be
running, but you still need the
ingress server as mentioned. We provide a sample ingress YAML file
for this purpose, but you have to manually replace the **URL** placeholder
with the desired URL. The ingress file also assumes that you have Contour
and a cert-manager set up, but if you don't, then you'll just not have TLS.

Assuming your URL is `headlamp.mydeployment.io`, getting the sample ingress
file and changing the URL can quickly be done by:

```bash
curl -s https://raw.githubusercontent.com/kubernetes-sigs/headlamp/main/kubernetes-headlamp-ingress-sample.yaml | sed -e s/__URL__/headlamp.mydeployment.io/ > headlamp-ingress.yaml
```

and with that, you'll have a configured ingress file, so verify it and apply it:

```bash
kubectl apply -f ./headlamp-ingress.yaml
```

## Exposing Headlamp with port-forwarding

If you want to quickly access Headlamp (after having its service running) and
don't want to set up an ingress for it, you can run use port-forwarding as follows:

```bash
kubectl port-forward -n kube-system service/headlamp 8080:80
```

and then you can access `localhost:8080` in your browser.

## Accessing Headlamp

Once Headlamp is up and running, be sure to enable access to it either by creating
a [service account](../#create-a-service-account-token) or by setting up
[OIDC](./oidc).

## Plugin Management

Headlamp supports managing plugins through a sidecar container when deployed in-cluster.

### Using values.yaml

You can directly specify the plugin configuration in your `values.yaml`:

```yaml
config:
  watchPlugins: true
pluginsManager:
  enabled: true
  configContent: |
    plugins:
      - name: my-plugin
        source: https://artifacthub.io/packages/headlamp/my-repo/my_plugin
        version: 1.0.0
    installOptions:
      parallel: true
      maxConcurrent: 2
  baseImage: node:lts-alpine
  version: latest
```

### Using a Separate plugin.yml

Alternatively, you can maintain a separate `plugin.yml` file:

1. Create a `plugin.yml` file:

```yaml
plugins:
  - name: my-plugin
    source: https://artifacthub.io/packages/headlamp/my-repo/my_plugin
    version: 1.0.0
    # Optional: specify dependencies if needed
    dependencies:
      - another-plugin

installOptions:
  parallel: true
  maxConcurrent: 2
```

2. Install/upgrade Headlamp using the plugin configuration:

```bash
helm upgrade --install my-headlamp headlamp/headlamp --namespace kube-system -f values.yaml --set pluginsManager.configContent="$(cat plugin.yml)"
```

### Plugin Configuration Format

The plugin configuration supports the following fields:

- `plugins`: Array of plugins to install
  - `name`: Plugin name (required)
  - `source`: Plugin source URL from Artifact Hub (required)
  - `version`: Plugin version (required)
  - `dependencies`: Array of plugin names that this plugin depends on (optional)
- `installOptions`:
  - `parallel`: Whether to install plugins in parallel (default: false)
  - `maxConcurrent`: Maximum number of concurrent installations when parallel is true

### Auto-updating Plugins

Headlamp's plugin manager can automatically watch for changes in the plugin configuration. However, you need to enable watch for these changes in the main headlamp container. This can be enabled through the `watchPlugins` setting in `values.yaml`:

```yaml
config:
  watchPlugins: true # Set to true to enable automatic plugin updates in main headlamp container
```

When enabled, any plugins' changes (either through Helm upgrades or direct ConfigMap updates) will update in the main headlamp container by enabling --watch-plugins-changes flag on headlamp server.
