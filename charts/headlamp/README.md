# Headlamp Helm Chart

Headlamp is an easy-to-use and extensible Kubernetes web UI that provides:

- 🚀 Modern, fast, and responsive interface
- 🔒 OIDC authentication support
- 🔌 Plugin system for extensibility
- 🎯 Real-time cluster state updates

## Prerequisites

- Kubernetes 1.21+
- Helm 3.x
- Cluster admin access for initial setup

## Quick Start

Add the Headlamp repository and install the chart:

```console
$ helm repo add headlamp https://kubernetes-sigs.github.io/headlamp/
$ helm repo update
$ helm install my-headlamp headlamp/headlamp --namespace kube-system
```

Access Headlamp:

```console
$ kubectl port-forward -n kube-system svc/my-headlamp 8080:80
```

Then open http://localhost:8080 in your browser.

## Installation

### Basic Installation

```console
$ helm install my-headlamp headlamp/headlamp --namespace kube-system
```

### Installation with OIDC

```console
$ helm install my-headlamp headlamp/headlamp \
  --namespace kube-system \
  --set config.oidc.clientID=your-client-id \
  --set config.oidc.clientSecret=your-client-secret \
  --set config.oidc.issuerURL=https://your-issuer-url
```

For mounted credentials, pass `-oidc-client-id-file` and
`-oidc-client-secret-file` through `config.extraArgs`, or set their
`HEADLAMP_CONFIG_OIDC_CLIENT_ID_FILE` and `HEADLAMP_CONFIG_OIDC_CLIENT_SECRET_FILE`
environment variables. File-backed client IDs also satisfy the Cluster Inventory
and Cluster API discovery checks; the issuer URL is still required. Remove direct
credential settings that generate flags when switching to files, because direct
flags take precedence.

For discovery validation, direct client-ID flags in `config.extraArgs` override
file-backed IDs and other client-ID settings. The last direct flag wins, including
an empty value; an empty ID cannot fall back to a credential file and is rejected
when discovery is enabled.

Discovery flags in `config.extraArgs` also override the chart's enabled settings.
Validation uses the final issuer and credential-file values, so earlier empty
values are allowed when a later occurrence replaces them.

Literal `HEADLAMP_CONFIG_ENABLE_CLUSTER_INVENTORY` and
`HEADLAMP_CONFIG_ENABLE_CLUSTER_API` environment values seed discovery validation;
generated chart flags and final `extraArgs` take precedence. References such as
`$(DISCOVERY_ENABLED)` are resolved when their environment value is literal.
Invalid discovery environment strings behave as false, matching the backend;
explicit discovery argument values still require a valid boolean.

Environment references in discovery and OIDC arguments are expanded once for
validation, including references to earlier literal environment entries and
escaped dollars. Known empty client IDs, issuer URLs, and credential-file paths
are checked after expansion. Pod-only values defer only the checks that depend
on them to Headlamp's startup validation rather than guessing their values.

When migrating from a chart-created OIDC Secret, first create a separately managed
Secret with a different name, such as `headlamp-oidc-files`, containing the credential
keys. Mount that Secret through `volumes` and `volumeMounts` before switching to file
flags. Set `config.oidc.secret.create=false`, clear the direct credential settings,
and disable `config.oidc.externalSecret.enabled` if it was generating direct flags.
Do not use the old chart-managed Secret as the mounted source: removing its values
can remove its credential keys, and disabling its creation can delete it on upgrade.

If disabling `config.oidc.externalSecret.enabled`, migrate the issuer URL as well,
for example to `config.oidc.issuerURL` or `HEADLAMP_CONFIG_OIDC_IDP_ISSUER_URL`.
Preserve any required scopes, callback URL, validator settings, and other OIDC
options; credential files supply only the client ID and secret.

Credential files are read only at startup. Restart Headlamp pods after rotating
credentials; updating Kubernetes Secret or CSI-mounted files alone does not
reload the credentials used for sign-in and token refresh.

### Installation with Ingress

```console
$ helm install my-headlamp headlamp/headlamp \
  --namespace kube-system \
  --set ingress.enabled=true \
  --set ingress.hosts[0].host=headlamp.example.com \
  --set ingress.hosts[0].paths[0].path=/
```

### Upgrade note about image tags

If `image.tag` is set explicitly (for example in a values file or via `--set image.tag=...`), Helm upgrades will keep that value.
This means the release can show a newer chart/app version while still running an older container image.

To ensure the running image matches the chart version during upgrade, set the tag explicitly to the chart's appVersion-derived format.

```console
$ helm upgrade my-headlamp headlamp/headlamp \
  --namespace kube-system \
  --reuse-values \
  --set image.tag=v<appVersion>
```

`--reuse-values` also retains older values when a new chart changes a default.
For an existing release upgrading to the read-only-root default, explicitly
enable it unless the release already has an intentional opt-out:

```console
$ helm upgrade my-headlamp headlamp/headlamp \
  --namespace kube-system \
  --reuse-values \
  --set securityContext.readOnlyRootFilesystem=true
```

### Service proxy upgrades

The Kubernetes service proxy was previously always available. It now follows
the backend's Helm setting by default, so both features are off on a default
chart installation. If a plugin uses the service proxy without Helm operations,
set `config.enableServiceProxy: true` when upgrading. Set it to `false` to
disable the proxy even when Helm operations are enabled. Leave it unset or
`null` to follow Helm.

### ServiceAccount permissions and migration

New installations do not create a `ClusterRoleBinding` by default. Normal
Headlamp requests use each user's Kubernetes credentials, so the pod's
ServiceAccount should be granted only permissions required by server-side
features:

- Namespace discovery (`-enable-namespace-discovery`) needs `list` on
  cluster-scoped `namespaces`.
- Cluster Inventory discovery needs `get`, `list`, and `watch` on
  `clusterprofiles` in `multicluster.x-k8s.io` in each configured namespace.
- Cluster API discovery needs `get`, `list`, and `watch` on `clusters` in
  `cluster.x-k8s.io` and on core `secrets` in each configured namespace.

These resources are read by the server. Requests for Kubernetes objects in the
UI continue to use each user's token and are authorized with that user's RBAC.
Choose namespaced permissions where possible, including `RoleBinding`s managed
outside this chart.

To bind an existing reviewed `ClusterRole` cluster-wide, explicitly opt in:

```yaml
clusterRoleBinding:
  create: true
  clusterRoleName: headlamp-server
```

This chart creates the binding, not the referenced role. Operators intentionally
using the pod's ServiceAccount for broader access can set `clusterRoleName:
cluster-admin`, but this makes every user who can use the ServiceAccount-backed
mode share that permission. In particular, `config.unsafeUseServiceAccountToken`
is not a substitute for per-user authentication in multi-user deployments.

> **Compatibility and release note:** `clusterRoleBinding.create` is `null` by
> default. A fresh install creates no binding. During a Helm upgrade, Helm's live
> cluster lookup preserves an existing chart binding and its role reference.
> This prevents ordinary upgrades from removing or changing existing
> permissions. The `true` and `false` values always opt in or out explicitly.
> A legacy release whose generated name now belongs to another Helm release
> fails closed because Helm's previous manifest may still contain that name.

Automatic preservation is safe only while the live binding still grants the
chart's current ServiceAccount. If its name or namespace changes, the upgrade
fails rather than leaving `cluster-admin` attached to an old ServiceAccount.
Changing `fullnameOverride` or the release namespace similarly requires an
explicit decision because the previous live Deployment and binding cannot be
correlated safely. Set `create=true` to bind the new identity explicitly, or
`create=false` when removing chart-managed permissions.

When a legacy release stores an explicit boolean, `--reuse-values` retains
that value and discards a null override during coalescing. Use
`--reset-then-reuse-values` to retain other release settings while adopting
the new chart's automatic preservation default:

```console
$ helm upgrade my-headlamp headlamp/headlamp \
  --namespace kube-system \
  --reset-then-reuse-values \
  --set-json clusterRoleBinding.create=null
```

Kubernetes treats a binding's `roleRef` as immutable. Migrating an existing
binding to a different role therefore requires two upgrades: first explicitly
remove the old binding, then create a binding to the reviewed role.

1. Inspect the existing binding, its Helm ownership, subject, and role reference:

```console
$ helm get manifest my-headlamp --namespace kube-system |
  grep -A20 'kind: ClusterRoleBinding'
$ kubectl get clusterrolebinding <binding-name> -o yaml
```

2. Determine which workflows need the binding and create the scoped role or
   namespaced bindings they require. The role should not already be broader than
   the documented feature permissions.

3. Remove the old binding explicitly:

```console
$ helm upgrade my-headlamp headlamp/headlamp \
  --namespace kube-system \
  --reuse-values \
  --set clusterRoleBinding.create=false
```

Verify that the chart-generated binding is absent:

```console
$ kubectl get clusterrolebinding <binding-name>
```

This command must return `NotFound`; the ServiceAccount and the shared
`cluster-admin` ClusterRole remain.

4. Create the scoped binding in a separate upgrade:

```console
$ helm upgrade my-headlamp headlamp/headlamp \
  --namespace kube-system \
  --reuse-values \
  --set clusterRoleBinding.create=true \
  --set clusterRoleBinding.clusterRoleName=headlamp-server
```

5. Keep `create=false` in release values when no binding is wanted. A later
   explicit `true` is the only way to recreate it.

A binding annotated with `helm.sh/resource-policy: keep` is intentionally
retained by Helm. Orphaned resources can also remain after interrupted or
unmanaged changes.

GitOps controllers that run Helm upgrades can use the same live lookup. Before
upgrading with a controller that renders manifests without cluster lookup, pin
`clusterRoleBinding.create: true`. Then perform the two-step migration above and
persist the final explicit `true` with a scoped role, or `false`, in desired
state. Do not rely on the chart's automatic `null` value in render-only GitOps
workflows.

Previews that render an upgrade without reading the cluster also cannot use
the automatic value. With `clusterRoleBinding.create` unset, a client-side
`helm upgrade --dry-run` (the default dry-run mode), `helm diff upgrade`, or
`helmfile diff` fails with `Cannot resolve the previous Deployment for Helm
release`. Preview with server-side lookups instead, or pin
`clusterRoleBinding.create` explicitly:

```console
$ helm upgrade my-headlamp headlamp/headlamp --namespace kube-system --dry-run=server
$ helm diff upgrade my-headlamp headlamp/headlamp --namespace kube-system --dry-run=server
```

`helm diff` supports `--dry-run=server` from helm-diff 3.9.0.

Use `<fullname>-admin` as the generated binding name, and prefer the exact name
from the rendered manifest or `kubectl get clusterrolebinding -l
app.kubernetes.io/instance=<release>` over guessing it from the release name.

Before manually deleting a retained or orphaned binding, verify all of the
following match the release: the Helm ownership annotations
`meta.helm.sh/release-name` and `meta.helm.sh/release-namespace`, the
`app.kubernetes.io/instance` label, the ServiceAccount name and namespace, and
the intended role reference. Delete only that exact `ClusterRoleBinding`. Never
delete the shared `cluster-admin` `ClusterRole`, the Headlamp `ServiceAccount`,
or an unrelated binding when cleaning up.

## Configuration

### Plugin settings

> **Experimental / Preview:** `config.settings`, schema-backed plugin settings,
> `pluginsManager.config`, and related rollout behavior are preview features.
> Their values.schema and merge behavior may change; validate chart renders
> and plugin behavior before production use.

Prefer `pluginsManager.config` over the legacy `configContent` string. The
structured form is validated by Helm tooling and supplies organization defaults
for each plugin:

```yaml
pluginsManager:
  enabled: true
  config:
    plugins:
      - name: example-plugin
        source: https://artifacthub.io/packages/headlamp/example/example-plugin
        settings:
          endpoint: https://api.example.com
```

Known plugins can expose `headlamp.settingsSchema` in their package manifest.
The chart imports curated schemas listed in
`plugin-settings-schema-sources.json`, providing plugin-specific validation and
documentation in `values.schema.json`. Committed copies under
`plugin-settings-schema-cache/` contain the settings-relevant package metadata,
so validation and chart tests do not need network access. Maintainers can add
official or external plugins with an immutable `upstream` package-manifest URL,
refresh the committed metadata, and update the generated chart schema with:

```sh
npm run plugins:sync-settings-schemas -- --refresh
```

The ordinary command and `make helm-template-test` perform offline checks using
the committed metadata and do not fetch upstream manifests. `--refresh` is the
explicit networked update operation and has a 30-second timeout. The command
warns about plugins that do not yet publish a schema. Sources are pinned so
chart schema generation is reproducible.

When the plugin manager `name` differs from the plugin's `package.json` name,
set `settingsName` to the package name. This keeps organization defaults under
the identifier used by the plugin at runtime; synced schemas require it for
known aliases.

### Core Parameters

| Key              | Type   | Default                   | Description                                        |
| ---------------- | ------ | ------------------------- | -------------------------------------------------- |
| replicaCount     | int    | `1`                       | Number of desired pods                             |
| image.registry   | string | `"ghcr.io"`               | Container image registry                           |
| image.repository | string | `"headlamp-k8s/headlamp"` | Container image name                               |
| image.tag        | string | `""`                      | Container image tag (defaults to Chart appVersion) |
| image.pullPolicy | string | `"IfNotPresent"`          | Image pull policy                                  |

### Application Configuration

| Key                | Type   | Default               | Description                                                               |
|--------------------|--------|-----------------------|---------------------------------------------------------------------------|
| config.inCluster   | bool   | `true`                | Run Headlamp in-cluster                                                   |
| config.baseURL     | string | `""`                  | Base URL path for Headlamp UI                                             |
| config.sessionTTL  | int    | `86400`               | The time in seconds for the internal session to remain valid (Default: 86400/24h, Min: 1 , Max: 31536000/1yr) |
| config.unsafeUseServiceAccountToken | bool | `false` | UNSAFE: authenticate every user as the pod's service account when running in-cluster. Only safe behind an auth proxy |
| config.serviceAccountTokenPath | string | `""` | Path to the service account token file. Used only when `unsafeUseServiceAccountToken` is true |
| config.pluginsDir  | string | `"/headlamp/plugins"` | Directory to load Headlamp plugins from                                   |
| config.staticPlugins.enabled | bool | `true` | Serve the bundled static plugins shipped in the image (e.g. the Prometheus "Show Prometheus metrics" plugin). Set to false to disable them |
| config.enableHelm  | bool   | `false`               | Enable Helm operations like install, upgrade and uninstall of Helm charts |
| config.enableServiceProxy | bool or null | `null` | Enable the Kubernetes service proxy. By default it follows the effective Helm setting. |
| config.podDebugImage | string | `""`                | Default image to use when creating pod debug containers                    |
| config.nodeShellImage | string | `""`               | Default image to use when creating node shell pods                         |
| config.nodeShellNamespace | string | `""`            | Default namespace to use when creating node shell pods                      |
| config.settings | object | `null` | Experimental / Preview: organization-wide Headlamp and plugin settings; validate before production use |
| config.dynamicClusterAllowedNetworks | string | `""` | Comma-separated CIDRs or IPs that shared dynamic cluster upstreams may resolve to in addition to public addresses. Requires `-enable-dynamic-clusters`; cloud metadata endpoints stay blocked |
| config.dynamicClusterAllowedPorts | string | `""` | Comma-separated ports or ranges (e.g. `8443,30000-32767`) that shared dynamic cluster upstreams may use in addition to 443 and 6443 |
| config.clusterInventory.enabled | bool | `false` | Enable experimental/alpha Cluster Inventory discovery |
| config.clusterInventory.labelSelector | string | `"!headlamp.dev/ignore"` | Kubernetes label selector used to filter experimental/alpha ClusterProfile resources |
| config.clusterInventory.namespaces | list | `[]` | Namespaces watched for experimental/alpha ClusterProfile resources. Empty uses the Headlamp pod namespace for in-cluster roots and the kubeconfig context namespace for kubeconfig roots; `["*"]` watches all and requires equivalent cluster-wide RBAC permissions |
| config.clusterInventory.rootReconcileInterval | string | `""` | Override the experimental/alpha Cluster Inventory root reconcile interval. Empty uses the Headlamp default |
| config.clusterInventory.noCRDCacheTTL | string | `""` | Override the experimental/alpha Cluster Inventory no-CRD cache TTL. Empty uses the Headlamp default |
| config.clusterAPI.enabled | bool | `false` | Enable Cluster API v1beta2 discovery with per-user OIDC |
| config.clusterAPI.labelSelector | string | `"!headlamp.dev/ignore"` | Select Cluster API Cluster resources |
| config.clusterAPI.namespaces | list | `[]` | Management namespaces; empty uses each root default, `["*"]` watches all |
| config.extraArgs   | array  | `[]`                  | Additional arguments for Headlamp server                                  |
| config.tlsCertPath | string | `""`                  | Certificate for serving TLS                                               |
| config.tlsKeyPath  | string | `""`                  | Key for serving TLS                                                       |

When `config.unsafeUseServiceAccountToken` is enabled, the token file must be
mounted and readable in the Headlamp container. The default path is provided by
`automountServiceAccountToken`; custom paths require a matching projected
volume or volume mount.

### OIDC Configuration

| Key                                | Type   | Default  | Description                                                                                                                                      |
| ---------------------------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| config.oidc.clientID               | string | `""`     | OIDC client ID                                                                                                                                   |
| config.oidc.clientSecret           | string | `""`     | OIDC client secret                                                                                                                               |
| config.oidc.issuerURL              | string | `""`     | OIDC issuer URL                                                                                                                                  |
| config.oidc.scopes                 | string | `""`     | OIDC scopes to be used                                                                                                                           |
| config.oidc.usePKCE                | bool   | `false`  | Use PKCE (Proof Key for Code Exchange) for enhanced security in OIDC flow                                                                        |
| config.oidc.useCookie              | bool   | `false`  | Enable using OIDC cookie for authentication outside of cluster                                                                                   |
| config.oidc.autoLogin              | bool   | `false`  | Enable automatic redirect to the OIDC provider                                                                                                   |
| config.oidc.useTokenBroadcast      | bool   | `false`  | After a login, also set the auth cookie for other kubeconfig contexts with the same issuer URL and client ID. Also applies with `externalSecret` |
| config.oidc.secret.create          | bool   | `true`   | Create OIDC secret using provided values                                                                                                         |
| config.oidc.secret.name            | string | `"oidc"` | Name of the OIDC secret                                                                                                                          |
| config.oidc.externalSecret.enabled | bool   | `false`  | Enable using external secret for OIDC                                                                                                            |
| config.oidc.externalSecret.name    | string | `""`     | Name of external OIDC secret                                                                                                                     |
| config.oidc.meUserInfoURL          | string | `""`     | URL to fetch additional user info for the /me endpoint. Useful for providers like oauth2-proxy.                                                  |

There are three ways to configure OIDC:

1. Using direct configuration:

```yaml
config:
  oidc:
    clientID: 'your-client-id'
    clientSecret: 'your-client-secret'
    issuerURL: 'https://your-issuer'
    scopes: 'openid profile email'
    autoLogin: true
    meUserInfoURL: 'https://headlamp.example.com/oauth2/userinfo'
```

2. Using automatic secret creation:

```yaml
config:
  oidc:
    secret:
      create: true
      name: oidc
```

3. Using external secret:

```yaml
config:
  oidc:
    secret:
      create: false
    externalSecret:
      enabled: true
      name: your-oidc-secret
```

### Cluster Inventory Configuration

> **Warning**
> Cluster Inventory support in Headlamp is alpha/experimental and disabled by
> default. The upstream Cluster Inventory API is currently `v1alpha1` and this
> integration uses the `v0.1.x` API, so fields and behavior may change.

When `config.clusterInventory.enabled` is true, every discovered cluster uses
Headlamp's configured OIDC login. Its Kubernetes API server validates each
user's token and applies that user's RBAC. The chart requires an OIDC client ID
and issuer, supplied through `config.oidc`, the existing OIDC environment
variables, or `config.oidc.externalSecret`.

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
```

The pod's service account reads ClusterProfiles; it is not used to authenticate
user requests to discovered clusters. Each valid access-provider entry becomes a
separate selectable connection with `-<access-provider-name>` and a hash of the
ClusterProfile's UID appended to its name.
Invalid entries are excluded independently. All discovered API servers must trust
the configured OIDC issuer and client.

The chart no longer creates a provider ConfigMap or mounts access-provider
binaries. It ignores the former defaults `accessProvidersConfig: {}` and
`plugins: []` and rejects nonempty settings under either key. Headlamp UI plugins
configured elsewhere are independent of Cluster Inventory.

### Cluster API discovery

Enable `config.clusterAPI.enabled` to discover `cluster.x-k8s.io/v1beta2` Clusters.
The adapter reads each Cluster's standard `<cluster>-kubeconfig` Secret for
connection and TLS settings, then uses the same OIDC kubeconfig loader as Cluster
Inventory. Credentials in the Secret are not used for workload access.

```yaml
config:
  clusterAPI:
    enabled: true
    namespaces:
      - workload-team-a
```

The OIDC settings above are required. The Headlamp service account needs
`get`, `list`, and `watch` permissions on Cluster API `clusters` and core `secrets`
in the selected namespaces. `config.clusterAPI.labelSelector` defaults to
`!headlamp.dev/ignore`. With empty `namespaces`, discovery uses the pod namespace
in-cluster or the management kubeconfig context's namespace outside a cluster.
Use `["*"]` only when discovery has equivalent cluster-wide permissions.

### Deployment Configuration

| Key                   | Type   | Default                   | Description                                                           |
| --------------------- | ------ | ------------------------- | --------------------------------------------------------------------- |
| replicaCount          | int    | `1`                       | Number of desired pods                                                |
| image.registry        | string | `"ghcr.io"`               | Container image registry                                              |
| image.repository      | string | `"headlamp-k8s/headlamp"` | Container image name                                                  |
| image.tag             | string | `""`                      | Container image tag (defaults to Chart appVersion)                    |
| image.pullPolicy      | string | `"IfNotPresent"`          | Image pull policy                                                     |
| imagePullSecrets      | list   | `[]`                      | Image pull secrets references                                         |
| nameOverride          | string | `""`                      | Override the name of the chart                                        |
| fullnameOverride      | string | `""`                      | Override the full name of the chart                                   |
| namespaceOverride     | string | `""`                      | Override the deployment namespace; defaults to .Release.Namespace     |
| initContainers        | list   | `[]`                      | Init containers to run before main container                          |
| extraContainers       | list   | `[]`                      | Optional list of extra containers to run alongside the main container |
| deploymentLabels      | object | `{}`                      | Labels to add to the deployment, supports templated values.           |
| deploymentAnnotations | object | `{}`                      | Annotations to add to the deployment                                  |
| extraManifests        | list   | `[]`                      | Additional templated Kubernetes manifests to deploy as nested YAML    |

### Security Configuration

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| automountServiceAccountToken | bool | `true` | Mount Service Account token in pod |
| serviceAccount.create | bool | `true` | Create service account |
| serviceAccount.name | string | `""` | Service account name |
| serviceAccount.annotations | object | `{}` | Service account annotations |
| clusterRoleBinding.create | bool or null | `null` | `null` creates no binding on install and preserves an existing binding on Helm upgrade; set explicitly to `true` or `false` |
| clusterRoleBinding.clusterRoleName | string | `"cluster-admin"` | Existing ClusterRole to bind when `create` is `true` |
| clusterRoleBinding.annotations | object | `{}` | Cluster role binding annotations |
| hostUsers | bool | `true` | Run in host uid namespace |
| podSecurityContext | object | `{}` | Pod security context (e.g., fsGroup: 2000) |
| securityContext.runAsNonRoot | bool | `true` | Run container as non-root |
| securityContext.privileged | bool | `false` | Run container in privileged mode |
| securityContext.runAsUser | int | `100` | User ID to run container |
| securityContext.runAsGroup | int | `101` | Group ID to run container |
| securityContext.allowPrivilegeEscalation | bool | `false` | Allow a process to gain more privileges than its parent |
| securityContext.capabilities | object | `{"drop":["ALL"]}` | Container capabilities |
| securityContext.seccompProfile.type | string | `"RuntimeDefault"` | Seccomp profile |
| securityContext.readOnlyRootFilesystem | bool | `true` | Mount root filesystem as read-only |

NOTE: for `hostUsers=false` user namespaces must be supported. See: https://kubernetes.io/docs/concepts/workloads/pods/user-namespaces/

### Storage Configuration

| Key                                    | Type   | Default | Description                            |
| -------------------------------------- | ------ | ------- | -------------------------------------- |
| persistentVolumeClaim.enabled          | bool   | `false` | Enable PVC                             |
| persistentVolumeClaim.annotations      | object | `{}`    | PVC annotations                        |
| persistentVolumeClaim.size             | string | `""`    | PVC size (required if enabled)         |
| persistentVolumeClaim.storageClassName | string | `""`    | Storage class name                     |
| persistentVolumeClaim.accessModes      | list   | `[]`    | PVC access modes (required if enabled) |
| persistentVolumeClaim.selector         | object | `{}`    | PVC selector                           |
| persistentVolumeClaim.volumeMode       | string | `""`    | PVC volume mode                        |
| volumeMounts                           | list   | `[]`    | Container volume mounts                |
| volumes                                | list   | `[]`    | Pod volumes                            |

### Read-only root filesystem

When `securityContext.readOnlyRootFilesystem: true` is set, the application needs a writable `/tmp` directory. The chart handles this automatically:

- An `emptyDir` volume named `headlamp-tmp` is created and mounted at `/tmp` in the main container.
- If `pluginsManager` is enabled and its effective security context (own or inherited) also sets `readOnlyRootFilesystem: true`, a separate `emptyDir` volume named `headlamp-plugins-tmp` is created and mounted at `/tmp` in the plugin manager container.

**Overriding the automatic `/tmp` volume:**

You can customise this behaviour without losing the automatic mount:

```yaml
# Provide your own headlamp-tmp volume (e.g. to set a size limit).
# The chart will skip creating the volume but will still add the /tmp mount.
volumes:
  - name: headlamp-tmp
    emptyDir:
      sizeLimit: 256Mi
```

To take full control of `/tmp` (and suppress both the automatic mount and volume entirely), add your own `volumeMount` with `mountPath: /tmp`:

```yaml
volumeMounts:
  - name: my-tmp
    mountPath: /tmp
volumes:
  - name: my-tmp
    emptyDir: {}
```

### Network Configuration

| Key                       | Type   | Default       | Description                                                                    |
| ------------------------- | ------ | ------------- | ------------------------------------------------------------------------------ |
| service.type              | string | `"ClusterIP"` | Kubernetes service type                                                        |
| service.port              | int    | `80`          | Kubernetes service port                                                        |
| service.extraServicePorts | list   | `[]`          | Additional ports to expose on the Service in addition to the default http port |
| ingress.enabled           | bool   | `false`       | Enable ingress                                                                 |
| ingress.ingressClassName  | string | `""`          | Ingress class name                                                             |
| ingress.annotations       | object | `{}`          | Ingress annotations (e.g., kubernetes.io/tls-acme: "true")                     |
| ingress.labels            | object | `{}`          | Additional labels for the Ingress resource                                     |
| ingress.hosts             | list   | `[]`          | Ingress hosts configuration                                                    |
| ingress.tls               | list   | `[]`          | Ingress TLS configuration                                                      |

Example ingress configuration:

```yaml
ingress:
  enabled: true
  annotations:
    kubernetes.io/tls-acme: 'true'
  labels:
    app.kubernetes.io/part-of: traefik
    environment: prod
  hosts:
    - host: headlamp.example.com
      paths:
        - path: /
          type: ImplementationSpecific
  tls:
    - secretName: headlamp-tls
      hosts:
        - headlamp.example.com
```

The Ingress annotations and host name can use templated values; for example:

Example ingress configuration:

```yaml
global:
  ingress:
    hostAlias: headlamp-alias.example.com
    host: headlamp.example.com
ingress:
  enabled: true
  annotations:
    kubernetes.io/tls-acme: 'true'
    example.com/alias: '{{ .Values.global.ingress.hostAlias }}'
  labels:
    app.kubernetes.io/part-of: traefik
    environment: prod
  hosts:
    - host: '{{ .Values.global.ingress.host }}'
      paths:
        - path: /
          type: ImplementationSpecific
  tls:
    - secretName: headlamp-tls
      hosts:
        - '{{ .Values.global.ingress.host }}'
```

Each path under `ingress.hosts[].paths[]` may optionally specify
`backend.service.{name,port}` to override the default Headlamp Service /
`service.port`. This is typically combined with `service.extraServicePorts` to
route different paths to different ports of the same Service:

```yaml
service:
  extraServicePorts:
    - name: extra
      port: 9090
      targetPort: extra

ingress:
  enabled: true
  hosts:
    - host: headlamp.example.com
      paths:
        - path: /
          type: Prefix
        - path: /extra
          type: Prefix
          backend:
            service:
              # name is optional; defaults to the Headlamp Service.
              # When set, it is rendered with `tpl` so values like
              # "{{ .Release.Name }}-other" are supported.
              port:
                name: extra # or: number: 9090
```

The same approach works for the Gateway API: define additional ports under
`service.extraServicePorts` and reference them from `httpRoute.rules[].backendRefs[].port`.

### HTTPRoute Configuration (Gateway API)

For users who prefer Gateway API over classic Ingress resources, Headlamp supports HTTPRoute configuration.

| Key                   | Type   | Default | Description                                                |
| --------------------- | ------ | ------- | ---------------------------------------------------------- |
| httpRoute.enabled     | bool   | `false` | Enable HTTPRoute resource for Gateway API                  |
| httpRoute.annotations | object | `{}`    | Annotations for HTTPRoute resource                         |
| httpRoute.labels      | object | `{}`    | Additional labels for HTTPRoute resource                   |
| httpRoute.parentRefs  | list   | `[]`    | Parent gateway references (REQUIRED when enabled)          |
| httpRoute.hostnames   | list   | `[]`    | Hostnames for the HTTPRoute                                |
| httpRoute.rules       | list   | `[]`    | Custom routing rules (optional, defaults to path prefix /) |

Example HTTPRoute configuration:

```yaml
httpRoute:
  enabled: true
  annotations:
    gateway.example.com/custom-annotation: 'value'
  labels:
    app.kubernetes.io/component: ingress
  parentRefs:
    - name: my-gateway
      namespace: gateway-namespace
  hostnames:
    - headlamp.example.com
  # Optional custom rules (defaults to path prefix / if not specified)
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /headlamp
      backendRefs:
        - name: my-headlamp
          port: 80
```

### Metrics Configuration

Headlamp exposes a Prometheus `/metrics` endpoint on the backend when `HEADLAMP_CONFIG_METRICS_ENABLED=true` is set. Use the `metrics` values below to enable the endpoint and optionally create a `monitoring.coreos.com/v1` `ServiceMonitor` resource for Prometheus Operator (for example, `kube-prometheus-stack`).

> **Note:** Setting `metrics.serviceMonitor.enabled: true` requires `metrics.enabled: true` and requires the `monitoring.coreos.com/v1` `ServiceMonitor` CRD to be installed in the cluster.
>
> When `metrics.serviceMonitor.namespace` is empty, the `ServiceMonitor` is created in the Headlamp workload namespace (`headlamp.namespace`, which respects `namespaceOverride`). `spec.namespaceSelector.matchNames` always targets the Headlamp workload namespace so cross-namespace `ServiceMonitor` deployments continue scraping the Headlamp `Service`. The scraped endpoint path automatically includes `config.baseURL` when configured (for example, `/headlamp/metrics`). ServiceMonitor rendering respects literal `env` and `config.extraArgs` overrides for metrics enablement, `baseURL`, and TLS certificate/key paths.
>
> **Warning:** The backend serves `/metrics` without authentication on the shared `http` port (`4466`). When `metrics.enabled` is `true` and Headlamp is exposed through an Ingress, HTTPRoute, or LoadBalancer Service, block `/metrics` (or `<config.baseURL>/metrics`) in your external routing rules so Prometheus metrics are not publicly reachable.

| Key                                        | Type   | Default | Description                                                                                                       |
| ------------------------------------------ | ------ | ------- | ----------------------------------------------------------------------------------------------------------------- |
| metrics.enabled                            | bool   | `false` | Enable the Prometheus `/metrics` endpoint on the Headlamp backend (`HEADLAMP_CONFIG_METRICS_ENABLED=true`)        |
| metrics.serviceMonitor.enabled             | bool   | `false` | Create a `ServiceMonitor` resource (requires `metrics.enabled: true` and the Prometheus Operator CRD)             |
| metrics.serviceMonitor.namespace           | string | `""`    | Namespace for the `ServiceMonitor`. Defaults to the Headlamp workload namespace (respecting `namespaceOverride`)  |
| metrics.serviceMonitor.labels              | object | `{}`    | Additional labels for the `ServiceMonitor` (e.g. for Prometheus `serviceMonitorSelector` matching)                  |
| metrics.serviceMonitor.annotations         | object | `{}`    | Annotations for the `ServiceMonitor`                                                                              |
| metrics.serviceMonitor.interval            | string | `"30s"` | Prometheus scrape interval                                                                                        |
| metrics.serviceMonitor.scrapeTimeout       | string | `"10s"` | Prometheus scrape timeout                                                                                         |
| metrics.serviceMonitor.scheme              | string | `""`    | Scrape scheme (`"http"` or `"https"`). Defaults to `"https"` when `config.tlsCertPath` and `config.tlsKeyPath` are both set |
| metrics.serviceMonitor.tlsConfig           | object | `{}`    | Prometheus Operator `tlsConfig` for HTTPS scrapes (for example, `ca`, `serverName`, or `insecureSkipVerify`)      |
| metrics.serviceMonitor.honorLabels         | bool   | `false` | Whether to honor labels from the scraped data over labels attached by Prometheus                                  |
| metrics.serviceMonitor.metricRelabelings   | list   | `[]`    | `MetricRelabelConfigs` to apply to samples before ingestion                                                       |
| metrics.serviceMonitor.relabelings         | list   | `[]`    | `RelabelConfigs` to apply to samples before scraping                                                              |

Example Metrics and ServiceMonitor configuration:

```yaml
metrics:
  enabled: true
  serviceMonitor:
    enabled: true
    namespace: monitoring
    labels:
      release: kube-prometheus-stack
    interval: '15s'
    scrapeTimeout: '5s'
```

### Probe Configuration

| Key                                       | Type   | Default  | Description                                                                                             |
| ----------------------------------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------- |
| probes.scheme                             | string | `"HTTP"` | Scheme for the default liveness/readiness HTTP probes. Set to HTTPS when TLS is enabled at the backend. |
| probes.livenessProbe.custom               | object | `{}`     | Complete Kubernetes liveness probe; when nonempty, replaces the default HTTP probe and its settings.    |
| probes.readinessProbe.custom              | object | `{}`     | Complete Kubernetes readiness probe; when nonempty, replaces the default HTTP probe and its settings.   |
| probes.livenessProbe.initialDelaySeconds  | int    | `0`      | Initial delay before liveness probe starts                                                              |
| probes.livenessProbe.periodSeconds        | int    | `10`     | Period between liveness checks                                                                          |
| probes.livenessProbe.timeoutSeconds       | int    | `1`      | Timeout for liveness probe                                                                              |
| probes.livenessProbe.successThreshold     | int    | `1`      | Must be 1 for liveness probes (Kubernetes requirement)                                                  |
| probes.livenessProbe.failureThreshold     | int    | `3`      | Minimum consecutive failures                                                                            |
| probes.readinessProbe.initialDelaySeconds | int    | `0`      | Initial delay before readiness probe starts                                                             |
| probes.readinessProbe.periodSeconds       | int    | `10`     | Period between readiness checks                                                                         |
| probes.readinessProbe.timeoutSeconds      | int    | `1`      | Timeout for readiness probe                                                                             |
| probes.readinessProbe.successThreshold    | int    | `1`      | Minimum consecutive successes                                                                           |
| probes.readinessProbe.failureThreshold    | int    | `3`      | Minimum consecutive failures                                                                            |

By default, both probes use HTTP against the chart's `http` port and
`config.baseURL`. Set either `custom` value to a complete Kubernetes probe to
use a different handler (such as `exec`, `httpGet`, `tcpSocket`, or `grpc`). A
nonempty override replaces that probe completely: `probes.scheme` and the
other settings for that probe are ignored. Kubernetes defaults apply to any
omitted timing fields, and a custom liveness probe's `successThreshold` must
be 1.

For example, if Headlamp is configured to listen on container loopback port
4467 behind an authentication proxy, an exec probe can check the backend without
exposing an unauthenticated network endpoint. Verify the configured executable
exists in your chosen image:

```yaml
probes:
  livenessProbe:
    custom:
      exec:
        command: ['/usr/bin/wget', '-q', '--spider', '-T', '3', 'http://127.0.0.1:4467/']
      timeoutSeconds: 5
  readinessProbe:
    custom:
      exec:
        command: ['/usr/bin/wget', '-q', '--spider', '-T', '3', 'http://127.0.0.1:4467/']
      timeoutSeconds: 5
```

When using TLS termination at the backend server, set `probes.scheme` to
`HTTPS` for the default HTTP probes:

```yaml
config:
  tlsCertPath: '/headlamp-cert/tls.crt'
  tlsKeyPath: '/headlamp-cert/tls.key'

probes:
  scheme: HTTPS # Required when TLS is enabled at backend

volumes:
  - name: headlamp-cert
    secret:
      secretName: headlamp-tls

volumeMounts:
  - name: headlamp-cert
    mountPath: /headlamp-cert
```

### Resource Management

| Key                       | Type   | Default | Description                                                                                                                                                                        |
| ------------------------- | ------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| resources                 | object | `{}`    | Container resource requests/limits                                                                                                                                                 |
| nodeSelector              | object | `{}`    | Node labels for pod assignment                                                                                                                                                     |
| tolerations               | list   | `[]`    | Pod tolerations                                                                                                                                                                    |
| affinity                  | object | `{}`    | Pod affinity settings                                                                                                                                                              |
| hostAliases               | list   | `[]`    | Optional list of host/IP mappings injected into the pod's /etc/hosts. Useful when an external host (e.g. an OIDC issuer behind cluster ingress) is not resolvable via cluster DNS. |
| topologySpreadConstraints | list   | `[]`    | Topology spread constraints for pod assignment                                                                                                                                     |
| podAnnotations            | object | `{}`    | Pod annotations                                                                                                                                                                    |
| podLabels                 | object | `{}`    | Pod labels                                                                                                                                                                         |
| priorityClassName         | string | `""`    | Pod priority class name                                                                                                                                                            |
| env                       | list   | `[]`    | Additional environment variables                                                                                                                                                   |

Example resource configuration:

```yaml
resources:
  limits:
    cpu: 100m
    memory: 128Mi
  requests:
    cpu: 100m
    memory: 128Mi
```

Example environment variables:

```yaml
env:
  - name: KUBERNETES_SERVICE_HOST
    value: 'localhost'
  - name: KUBERNETES_SERVICE_PORT
    value: '6443'
```

Example topology spread constraints:

```yaml
# Spread pods across availability zones with best-effort scheduling
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway # Prefer spreading but allow scheduling even if it violates the constraint
    matchLabelKeys:
      - pod-template-hash
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: DoNotSchedule # Hard requirement - don't schedule if it violates the constraint
    matchLabelKeys:
      - pod-template-hash
```

The `labelSelector` is automatically populated with the pod's selector labels if not specified. You can also provide a custom `labelSelector`:

```yaml
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        app.kubernetes.io/name: headlamp
        custom-label: value
```

### Pod Disruption Budget (PDB)

| Key                                            | Type                      | Default | Description                                                                                                                                                                               |
| ---------------------------------------------- | ------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| podDisruptionBudget.enabled                    | bool                      | `false` | Create a PodDisruptionBudget resource                                                                                                                                                     |
| podDisruptionBudget.minAvailable               | integer \| string \| null | `0`     | Minimum pods that must be available. Rendered only when set to a positive integer or a percentage string (e.g. `"1"` or `"50%"`). Schema default is 0, but the chart skips rendering `0`. |
| podDisruptionBudget.maxUnavailable             | integer \| string \| null | `null`  | Maximum pods allowed to be unavailable. Accepts integer >= 0 or percentage string. Mutually exclusive with `minAvailable`; the template renders this field when set.                      |
| podDisruptionBudget.unhealthyPodEvictionPolicy | string \| null            | `null`  | Eviction policy: `"IfHealthyBudget"` or `"AlwaysAllow"`. Emitted only on clusters running Kubernetes >= 1.27 and when explicitly set in values.                                           |

Note: Ensure `minAvailable` and `maxUnavailable` are not both set (use `null` to disable one). To include `minAvailable` in the rendered PDB, set a positive integer or percentage; the template omits a `0` value.

Example, Require at least 1 pod available (ensure maxUnavailable is disabled):

```yaml
podDisruptionBudget:
  enabled: true
  minAvailable: 1
  maxUnavailable: null
```

Example, Allow up to 50% of pods to be unavailable:

```yaml
podDisruptionBudget:
  enabled: true
  maxUnavailable: '50%'
  minAvailable: null
```

Example, Set unhealthyPodEvictionPolicy (requires Kubernetes >= 1.27):

```yaml
podDisruptionBudget:
  enabled: true
  maxUnavailable: 1
  minAvailable: null
  unhealthyPodEvictionPolicy: 'IfHealthyBudget'
```

Ensure your replicaCount and maintenance procedures respect the configured PDB to avoid blocking intended operations.

### pluginsManager Configuration

| Key             | Type    | Default           | Description                                                                               |
| --------------- | ------- | ----------------- | ----------------------------------------------------------------------------------------- |
| enabled         | boolean | `false`           | Enable plugin manager                                                                     |
| configFile      | string  | `plugin.yml`      | Plugin configuration file name                                                            |
| config          | object  | `null`            | Structured plugin manager configuration (takes precedence over `configContent`). |
| configContent   | string  | `""`              | Legacy YAML string plugin configuration when `pluginsManager.config` is not set. |
| baseImage       | string  | `node:lts-alpine` | Base node image to use                                                                    |
| version         | string  | `latest`          | Headlamp plugin package version to install                                                |
| env             | list    | `[]`              | Plugin manager env variable configuration                                                 |
| resources       | object  | `{}`              | Plugin manager resource requests/limits                                                   |
| volumeMounts    | list    | `[]`              | Plugin manager volume mounts                                                              |
| securityContext | object  | `{}`              | Plugin manager security context. If omitted, inherits the global `securityContext`.       |

Example resource configuration:

```yaml
pluginsManager:
  enabled: true
  baseImage: node:lts-alpine
  version: latest
  env:
    - name: HTTPS_PROXY
      value: 'proxy.example.com:8080'
  resources:
    requests:
      cpu: '500m'
      memory: '2048Mi'
    limits:
      cpu: '1'
      memory: '4Gi'
```

## Contributing

We welcome contributions to the Headlamp Helm chart! To contribute:

1. Fork the repository and create your branch from `main`.
2. Make your changes and test them thoroughly.
3. Run Helm chart template tests to ensure your changes don't break existing functionality:

   ```console
   $ make helm-template-test
   ```

   This command executes the script at `charts/headlamp/tests/test.sh` to validate Helm chart templates against expected templates.

4. If you've made changes that intentionally affect the rendered templates (like version updates or new features):

   ```console
   $ make helm-update-template-version
   ```

   This updates the expected templates with the current versions from Chart.yaml and only shows files where versions changed.

5. Review the updated templates carefully to ensure they contain only your intended changes.

6. Submit a pull request with a clear description of your changes.

For more details, refer to our [contributing guidelines](https://github.com/kubernetes-sigs/headlamp/blob/main/CONTRIBUTING.md).

## Links

- [GitHub Repository](https://github.com/kubernetes-sigs/headlamp)
- [Documentation](https://headlamp.dev/)
- [Maintainers](https://github.com/kubernetes-sigs/headlamp/blob/main/OWNERS_ALIASES)
