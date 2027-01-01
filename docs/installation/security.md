---
title: Security Requirements and Expectations
sidebar_label: Security
sidebar_position: 6
---

Headlamp is a Kubernetes web UI and desktop application that forwards user
credentials to Kubernetes API servers, optionally manages Helm releases and
kubeconfigs, and loads user-installed plugins. This page summarizes the security
requirements and operational expectations for deploying and running Headlamp.

For vulnerability reporting and supported versions, see the
[Security Policy](https://github.com/kubernetes-sigs/headlamp/blob/main/SECURITY.md).
For the threat model and the argument that Headlamp meets these requirements,
see the [security assurance case](../development/assurance-case.md).

## Deployment modes and network exposure

Headlamp has two primary deployment models with different trust boundaries:

- **In-cluster (`-in-cluster`):** Runs as a web service inside Kubernetes. Users
  authenticate per request with their own credentials (bearer token, OIDC, or
  an authenticating proxy). With `-enable-dynamic-clusters`, users can add
  clusters only as _stateless_ clusters: the browser keeps the kubeconfig and
  sends it with each request, as described below. The routes that add, delete,
  rename, or tag clusters (`POST /cluster`, `DELETE /cluster/<name>`,
  `PUT /cluster/<name>`, and `PUT /cluster/<name>/tags`) return 403 in this
  mode, because they change the cluster list for every user and Headlamp has no
  per-user permission check for them; `-allow-kubeconfig-changes` does not
  re-enable them. Helm is not available for stateless clusters in this mode.
  Keep `-enable-helm` disabled unless explicitly needed, and do not expose an
  unauthenticated instance to untrusted networks.
- **Desktop / local (`headlamp-server`):** Runs locally for a single user. The
  desktop app generates a random `HEADLAMP_BACKEND_TOKEN` on launch and passes
  it to the backend (`X-HEADLAMP_BACKEND-TOKEN` header or WebSocket subprotocol).
  When running `headlamp-server` standalone, bind to loopback
  (`-listen-addr=127.0.0.1`). If other local users or processes could still
  reach its cluster, Helm, proxy, or plugin-deletion routes, use the desktop app
  instead. `HEADLAMP_BACKEND_TOKEN` protects those routes too, but only for
  clients that send the token themselves. Outside the desktop app, the browser
  UI does not, so it cannot load clusters when the token is set. See
  [Backend token protection](../development/backend.md#backend-token-protection).

## Authentication and RBAC

- **Per-user credentials:** Headlamp relies on Kubernetes
  [RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac) to
  enforce authorization. Configure
  [OIDC](./in-cluster/oidc.md),
  user-supplied bearer tokens, or an
  [identity-aware proxy](./in-cluster/identity-aware-proxy.md) (`-proxy-auth`
  only behind a trusted proxy that strips and sets the configured headers).
  With `-proxy-auth`, identity headers only identify the user to the UI; when
  per-user Kubernetes authorization is required, the proxy must also forward a
  Kubernetes-accepted user token via `-proxy-auth-token-header` (default
  `X-Forwarded-Id-Token`), rather than relying on the pod's shared
  ServiceAccount.
- **Dynamic cluster separation:** In shared mode, `/config` lists the clusters
  the operator configured, plus only the calling user's own stateless
  clusters. Each stateless connection belongs to the user who created it, and
  other users cannot see or reuse it. Headlamp identifies that user by asking
  an operator-configured cluster to validate their login with a
  `SelfSubjectReview`; anonymous and invalid logins are rejected. The
  `X-HEADLAMP-USER-ID` header the browser sends is never trusted as an
  identity. The login is sent to a stateless cluster only when that cluster is
  the same API server as the operator-configured cluster that validated it,
  and the connection then uses that cluster's TLS settings rather than the
  kubeconfig's. Every other stateless cluster receives only the credentials
  written in its own kubeconfig.
  In shared mode, browser-delivered kubeconfigs must contain inline tokens,
  certificates, and CA data; file paths and executable credential plugins are
  rejected because they otherwise name secrets or programs on the Headlamp
  host. Shared deployments also reject kubeconfig OIDC providers until their
  discovery and token transports can share the dynamic destination policy.
  Operator-loaded trusted kubeconfigs and desktop kubeconfigs, including those
  loaded through the desktop UI, retain file-backed and plugin-based
  credential support.
- **Persistence paths:** Keep operator- and administrator-selected kubeconfig
  files separate from the directory configured with `-kubeconfig-dir` (Headlamp
  persists desktop imports in `<kubeconfig-dir>/config`). This applies to
  shared in-cluster deployments as well as desktop mode. A configured kubeconfig
  path is rejected if it is, resolves to, or is a hard link of the managed file,
  including when the file is missing and is created later. Upgrades that used
  `<kubeconfig-dir>/config` as an operator-trusted file must move it to a
  separate path and update `-kubeconfig`. Administrator kubeconfig files can
  themselves be hard-linked or single-file bind mounted for read-only loading,
  but Headlamp cannot edit them: atomic replacement would detach a hard link
  or cannot replace a single-file mount. Every kubeconfig that Headlamp must
  edit, not only the managed file, requires a writable parent directory and a
  regular, single-linked file; writable file contents alone are not sufficient.
  A symlink at the
  managed `<kubeconfig-dir>/config` path is hidden from loading and rejected
  for mutations, even if its target is readable; replace it with a regular file
  to restore managed loading and editing. Headlamp mutations reject hard-linked
  managed files and commit validated kubeconfigs by atomic replacement while
  preserving file metadata (including ownership and access permissions). Because
  atomic replacement stages files beside the destination and uses platform
  atomic-exchange and no-replace rename primitives (Linux `renameat2`
  `RENAME_EXCHANGE`/`RENAME_NOREPLACE`, macOS `renamex_np` `RENAME_SWAP`/`RENAME_EXCL`,
  and Windows `ReplaceFileW`/`MoveFileExW`), each editable kubeconfig parent,
  including `-kubeconfig-dir`, must be writable and on a supported local
  filesystem rather than a single-file bind mount or filesystem lacking atomic
  exchange support. The directory must also be writable to create the Headlamp
  file lock and client-go-compatible locks for edits and imports. Headlamp locks
  both the configured name and its resolved target when they differ, so concurrent
  writers using either spelling cannot overwrite an acknowledged edit. A lock
  named `<kubeconfig>.lock` (for example, `<kubeconfig-dir>/config.lock`) can
  remain empty: client-go writers and older Headlamp versions can leave it behind
  even after a successful write. Headlamp waits up to 30 seconds for it and never
  deletes an existing lock based on its age or contents. After upgrading, if an
  edit or import still reports a lock conflict, first stop or confirm that no
  Headlamp, kubectl, or other kubeconfig writer is active; then manually remove
  the reported lock once and retry. Do not remove a lock while any writer could
  still be using it. Managed fallback loading holds the managed read lock through
  publication, and watcher shutdown waits for in-progress reloads. The policy retains a bounded set of managed file
  identities across rotations; if that limit is reached, unrecognized administrator
  origins fail closed rather than risking a historical alias. Restart Headlamp to
  reset that history after investigating repeated rotations.
- **Shared stateless ownership:** Stateless kubeconfig requests in shared mode
  always require a Headlamp login that the trusted cluster validates; a
  kubeconfig alone is never accepted as proof of ownership, so deployments
  without per-user logins (such as `-unsafe-use-service-account-token`) cannot
  use stateless clusters. Browsers exchange the login of a server-configured
  cluster for a 10-minute, HMAC-signed `headlamp-dynamic-owner` session cookie
  through `POST /clusters/<cluster>/dynamic-owner-session`. The cookie never
  contains a login token, is cleared on logout or login change, and binds
  stateless WebSocket capabilities to their owner. Every successful login,
  logout, or login replacement closes and fences active stateless WebSockets;
  the real multiplexer route retains the owner-generation snapshot captured
  when routing began so registration rechecks revocation or expiry during the
  upgrade. If an owner generation was evicted from the bounded cache, a
  still-signed old session is used only to revoke its previous sockets after
  an account change, never to authorize new state. The new account must
  establish a new owner session before it can use shared state. Requests that send an
  explicit `Authorization` or proxy header are validated directly, with
  results cached for up to 30 seconds. Each owner can hold 64 stateless
  connections and the server 4096. The signing key is generated per process,
  so replicas without session affinity each establish their own session.
  Destination denials and owner authentication failures are logged and
  counted in the `headlamp.dynamic_cluster.destination_denials` and
  `headlamp.dynamic_cluster.owner_auth_failures` metrics.
- **Avoid shared service-account fallback:** Do not enable
  `-unsafe-use-service-account-token` in multi-user or untrusted environments;
  it disables per-user authentication and uses the pod's service account token
  for all users.
- **Least-privilege service account:** When running in-cluster, grant the
  Headlamp pod's own ServiceAccount only the permissions required for its
  configured features. A fresh install of the Helm chart does not create a
  `ClusterRoleBinding`; the automatic `null` value preserves a legacy
  chart-created binding during Helm upgrades until an administrator explicitly
  sets `create=false`. Namespace discovery needs to list `namespaces`; Cluster
  Inventory needs to get, list, and watch `ClusterProfile` resources in watched
  namespaces; Cluster API discovery needs the same operations on `Cluster`
  resources and their kubeconfig `Secret` objects. Normal per-user requests use
  the user's credentials instead of the pod ServiceAccount. If a server-side
  feature needs cluster-wide access, explicitly bind a reviewed role with
  `clusterRoleBinding.create=true` and `clusterRoleBinding.clusterRoleName`.
  Avoid retaining `cluster-admin`; enabling the unsafe ServiceAccount-token mode
  makes users share the ServiceAccount's permissions.

## Login endpoint rate limiting

The unauthenticated login endpoints `/oidc`, `/oidc-callback`,
`/auth/set-token` and `/clusters/<name>/set-token` are rate limited per client
IP with a token bucket. A client that exceeds its budget receives
`429 Too Many Requests` with a `Retry-After` header. These endpoints share one budget per client.

- `-auth-rate-limit` (or `HEADLAMP_CONFIG_AUTH_RATE_LIMIT`) sets the sustained
  requests per minute per client IP. The default is `300`; `0` disables the
  limit.
- `-auth-rate-limit-burst` (or `HEADLAMP_CONFIG_AUTH_RATE_LIMIT_BURST`) sets how
  many requests a client can make at once. The default is `30`.
- `-trusted-proxy-cidrs` (or `HEADLAMP_CONFIG_TRUSTED_PROXY_CIDRS`) lists the
  CIDRs or IPs of reverse proxies in front of Headlamp. Zone-qualified IPv6
  addresses such as `fe80::1%eth0` are rejected. By default the
  connection's peer address is used and `X-Forwarded-For` is ignored, so a
  client cannot spoof its identity. When the peer is a trusted proxy, the
  `X-Forwarded-For` chain is read from the right, skipping trusted proxies,
  and the first other address is the client.

The budget is kept in memory by each backend process. When you run several
Headlamp replicas, each one enforces the limit on its own, so a client can make
up to the configured rate on every replica. Size the limit with that in mind.
The table of tracked clients is bounded; if it fills up, clients that are not
yet tracked share one overflow budget until idle entries are cleared.

When Headlamp runs behind an ingress or load balancer, set
`-trusted-proxy-cidrs` to that proxy's address range. Otherwise all users
appear to come from the proxy and share a single budget. IPv6 clients are
limited per `/64` prefix.

The allowlist must contain only proxy addresses, never ranges that also hold
clients. Each listed proxy must append the source address it observed to
`X-Forwarded-For`, or replace the header with a verified chain. A proxy that
forwards a client-supplied header unchanged lets that client choose the address
the limiter uses.

## Transport security (TLS)

- **Always use HTTPS in-cluster:** Terminate TLS at your Ingress/Gateway or
  directly at the Headlamp backend using `-tls-cert-path` / `-tls-key-path`
  (`HEADLAMP_CONFIG_TLS_CERT_PATH` / `HEADLAMP_CONFIG_TLS_KEY_PATH`). See
  [TLS and TLS pass through](./in-cluster/tls.md).
- **Verify upstream certificates:** Never enable `-insecure-ssl`,
  `-oidc-skip-tls-verify`, or `-oidc-api-proxy-skip-tls-verify` in production
  deployments.

## External proxies, Helm, and iframe embedding

- **Kubernetes service proxy (`-enable-service-proxy`):** The proxy is off by
  default unless Helm operations are enabled. When upgrading, explicitly set
  `-enable-service-proxy=true` (chart: `config.enableServiceProxy: true`) if
  you rely on this proxy without Helm. To keep Helm operations enabled but
  disable the proxy, set `-enable-service-proxy=false`. Some App Catalog
  configurations use the proxy to retrieve chart details and values.
- **External proxy allowlist (`-proxy-urls`):** Keep `-proxy-urls` unset or
  restricted to narrow, explicitly trusted external URL patterns (such as
  `https://artifacthub.io/*` if needed). Because this setting controls
  server-side fetches, never use catch-all patterns or patterns that can reach
  loopback, link-local/metadata, or cluster-internal services. Patterns are
  matched by URL component, so a hostname wildcard cannot continue into a
  path, query, or fragment. A `?` remains a single-character glob in an
  unambiguous hostname or path position (for example,
  `https://api?.example.com/*`). Use `[?]` (or `\?`) when the question mark is
  intended as the literal URL query delimiter, especially next to a hostname
  or port where glob and query syntax could otherwise be ambiguous. Raw
  question marks in a port glob remain single-character port wildcards (for
  example, `http://grafana:30??/*`); use `[?]` after the completed port to
  match a query (for example, `http://grafana:3000[?]tenant=trusted`). Classes
  that can match `?`, `#`, or `/` are treated as glob syntax unless they are
  explicitly disambiguated as URL delimiters. In particular, do not place
  authorization-significant suffixes behind a path or query class that can
  match `#`: that interpretation makes the suffix a URL fragment. For
  example, `tenant=[!a]trusted` also admits a fragment interpretation and
  should not be used as a query restriction; exclude delimiters explicitly
  (for example, `[!a#]`) or use literal, non-glob component restrictions.
- **Shared in-cluster dynamic cluster destination policy:** Stateless dynamic
  connections supplied through `-enable-dynamic-clusters` in shared in-cluster
  mode may dial only public unicast addresses on ports 443 and 6443 by
  default. Loopback, private, link-local, metadata, carrier-grade NAT, and
  special-use destinations, including their IPv4-embedding IPv6 forms, are
  rejected at connection time after DNS resolution and again on redirects.
  NAT64 (including `64:ff9b:1::/48`), IPv4-compatible, translated, 6to4,
  Teredo, and ISATAP addresses are unwrapped before policy evaluation.
  An allowance covering the enclosing IPv6 prefix does not permit a private,
  loopback, link-local, or metadata IPv4 destination embedded in that address.
  For a legitimate private Kubernetes API, set
  `-dynamic-cluster-allowed-networks` (or
  `HEADLAMP_CONFIG_DYNAMIC_CLUSTER_ALLOWED_NETWORKS`) to narrow comma-separated
  CIDRs or individual IP addresses, and `-dynamic-cluster-allowed-ports` (or
  `HEADLAMP_CONFIG_DYNAMIC_CLUSTER_ALLOWED_PORTS`) to additional ports or
  ranges such as `8443,30000-32767` (Helm: `config.dynamicClusterAllowedNetworks`
  and `config.dynamicClusterAllowedPorts`). Cloud metadata endpoints
  (`169.254.0.0/16`, `fd00:ec2::/64`, `168.63.129.16`, and `100.100.100.200`)
  stay blocked even when an allowance covers them. Prefixes shorter than `/8`
  are rejected so a typo or copied `/0` cannot disable the default network
  boundary. Prefer the smallest possible prefixes; each resolved IP is checked
  and the validated IP, not the hostname, is dialed to prevent DNS rebinding.
  This policy does not constrain desktop dynamic connections, which retain the
  destination and credential behavior of the locally managed kubeconfig.
- **Content returned through cluster proxies:** For every cluster, in every
  deployment mode, responses that the cluster proxy forwards get
  `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`, and
  lose any upstream `Set-Cookie` and `Clear-Site-Data` headers. A page that a
  workload serves therefore cannot run scripts as Headlamp or set its cookies.
  The Kubernetes service proxy applies the same sandbox. See
  [Service proxy content isolation](../development/backend.md#service-proxy-content-isolation).
- **Helm repositories and charts:** When `-enable-helm` is enabled, Headlamp
  restricts repository URLs to `http://` and `https://` and install/upgrade
  requests to `<repository>/<chart>` from the caller's registered repositories,
  but does not constrain which HTTP(S) repository URLs (including
  internal/localhost targets) can be registered, accepts
  `insecureSkipTLSverify`, and allows a registered repository's index to
  reference arbitrary chart URLs. Register only trusted HTTPS repositories, keep
  repository TLS verification enabled, and review charts before installing or
  upgrading. See [Helm repositories and authentication](#helm-repositories-and-authentication).
- **Backstage / iframe embedding (`-backstage-origin`):** By default, Headlamp
  rejects Backstage `window.postMessage` events and does not broadcast
  `HEADLAMP_READY`. Set `-backstage-origin` / `HEADLAMP_CONFIG_BACKSTAGE_ORIGIN`
  (or build-time `REACT_APP_BACKSTAGE_ORIGIN`) to an explicit comma-separated
  list of trusted `http://` or `https://` origins only when embedding Headlamp
  in Backstage.

## Helm repositories and authentication

### Caller verification

By default, in-cluster deployments, OIDC connections, and request-supplied dynamic
kubeconfigs require a Kubernetes Bearer token, sent as an
`Authorization: Bearer` header or through the Headlamp login cookie, on every
Helm route, including read-only routes and action-status polling. Headlamp
verifies the token with a `SelfSubjectReview` and then runs Helm with only
that token, so stored kubeconfig credentials are never used on the caller's
behalf. The cluster must serve `SelfSubjectReview` (`authentication.k8s.io/v1`
from Kubernetes 1.28, or `v1beta1` from 1.27), the user must be allowed to
create `selfsubjectreviews`, which the default RBAC policy allows for
authenticated users, and the connection's API endpoint and any OIDC API proxy
must be `https://` URLs without embedded credentials.

Helm routes return `401` for a missing, malformed, or invalid credential,
`403` when Kubernetes denies the caller, `503` when identity verification is
unavailable, and `400` for connection settings that can't be verified safely,
such as a plain HTTP endpoint, credentials in a URL, or CA or token file paths
in a request-supplied kubeconfig. Identity responses are limited to 64 KiB and
10 seconds; an oversized or stalled response fails closed.

When dynamic clusters are enabled, in-cluster deployments reject Helm requests
for dynamic clusters with `400`, whether the kubeconfig comes in the
`KUBECONFIG` header used for stateless clusters or was supplied by an earlier
request. The desktop app and other servers that don't run in-cluster still
accept them.

For clusters imported through **Load from KubeConfig** or added through the
API, the desktop app can use inline kubeconfig credentials and the shared
repository store without a `SelfSubjectReview`. This requires a verified
desktop backend token, an HTTPS endpoint without embedded credentials, and
no Kubernetes Bearer token on the request. The kubeconfig must contain a
token, a username and password, or both a client certificate and its key.
The exception does not apply to WebSockets, file references, exec plugins,
auth providers, or OIDC. If `HEADLAMP_BACKEND_TOKEN` is unset, the exception
is disabled.

Desktop mode with persisted kubeconfigs and `--unsafe-use-service-account-token`
keep the previous behavior: they don't verify the caller and use one shared
repository store.

### Repository stores

Each verified user gets a private repository store for each connection. The
store is keyed by the username and the connection's details: its context name
and source, kubeconfig path, API server, proxy and TLS settings (including CA
contents), and OIDC issuer, client, and API proxy. Changing any of these, for
example renaming a cluster, moving a kubeconfig, or rotating a CA, selects a
new, empty store, so repository credentials are never reused across trust
authorities. Headlamp doesn't migrate or delete old stores; an administrator
can remove an old store's directory once nobody uses it.

Stores with saved repositories are kept. Stores without any, including ones
left behind by failed requests, are reclaimed when space is needed. While the
repository templates described below are set, operator-trusted stores are
always kept, so repositories a user removed don't come back.
Operator-trusted connections use the store limit below as a soft target;
request-supplied dynamic connections use it as a hard limit and reject new
identities once stores with saved repositories fill it. Store files and
directories are private to the Headlamp process.

To give users default repositories, mount a trusted `repositories.yaml` and
its downloaded `*-index.yaml` files, then set both
`HEADLAMP_HELM_REPOSITORY_TEMPLATE_CONFIG` and
`HEADLAMP_HELM_REPOSITORY_TEMPLATE_CACHE`. Headlamp copies them into each new
store for operator-trusted connections; stores for request-supplied dynamic
kubeconfigs start empty. Templates are copied only when a store is created, so
later template changes, including rotated credentials, don't reach existing
stores. If the templates can't be read or are invalid, creating a store fails.
Don't point these variables at shared, user-writable Helm paths.

A repository URL update downloads the replacement index first and keeps the
old URL and index if that fails. When a repository sets a CA file, that file
replaces the system roots for that repository. Every index download is
bounded in size and time before Helm parses it; a repository whose index
exceeds the limit can't be added or updated, so serve oversized catalogs from
a curated mirror.

When a repository index can't be downloaded or parsed, repository add and
update requests return `502` with a reference ID, for example
`failed to download or parse the repository index (reference: 3f9a0c1d2b4e5f67)`.
Install and upgrade action statuses use the same message when a dependency
repository index fails. Other unexpected repository errors return `500` with a
reference ID. The Headlamp server log contains the full error under that
reference, with user info, query strings, and passwords removed from
repository URLs.

When the action-status route is polled without a `namespace`, Headlamp returns
the most recently updated status for that release and action from the
caller's own scope.

### Failed repository fetches

When a repository index can't be downloaded or parsed, Headlamp responds after
a short minimum delay, 1 second by default plus up to 250 ms of random jitter,
so clients that retry in a loop are slowed down. This applies to repository
add and update requests, and to dependency repository indexes refreshed during
an install or upgrade, where the delay holds back the reported action status.
Successful requests and validation errors aren't delayed.

Each repository store also has a budget for failed index fetches. A user has
their own store for each connection; in desktop mode and with
`-unsafe-use-service-account-token`, all users share one store, and so one
budget. Only index download or parse failures use the budget, whether they
come from adding or updating a repository or from an install or upgrade.
Once it's used up, Headlamp doesn't contact the repository until the budget
refills: add and update requests return `429 Too Many Requests` with
`Retry-After: 60`, and installs and upgrades fail with the same message. With
the defaults, a store can fail 5 times in a row, then about once every 6
seconds. Charts whose dependencies are all `file://` or OCI references don't
download a repository index, so they don't use the budget.

Requests that are still running hold part of the remaining budget, even ones
that will succeed, so concurrent requests can't fail more often than the budget
allows. A request that would exceed it returns `429` with `Retry-After: 5` and
a message saying requests are in progress. With the default burst of 5, a sixth
concurrent repository add, update or dependency refresh on the same store gets
this response even if nothing has failed. Where users share one store, this
limit is shared too, so raise the burst if many users change repositories at
the same time.

Budgets are kept in memory by each Headlamp replica, for up to 10,000 stores.
When that many are tracked, a store is dropped only once it has no requests
running and its full budget back; until then, requests from stores that
aren't tracked return `429` with `Retry-After: 5`.

| Flag                             | Environment variable                            | Default | Meaning                                                   |
| -------------------------------- | ----------------------------------------------- | ------- | --------------------------------------------------------- |
| `-helm-repository-failure-rate`  | `HEADLAMP_CONFIG_HELM_REPOSITORY_FAILURE_RATE`  | `10/m`  | Refill rate, as `N/s`, `N/m` or `N/h`                     |
| `-helm-repository-failure-burst` | `HEADLAMP_CONFIG_HELM_REPOSITORY_FAILURE_BURST` | `5`     | Failures allowed in a row; at least 1                     |
| `-helm-repository-failure-delay` | `HEADLAMP_CONFIG_HELM_REPOSITORY_FAILURE_DELAY` | `1s`    | Minimum response time for failures; `0` disables, max 10s |

The values are checked only when Helm is enabled, and invalid values then stop
Headlamp at startup. With the Helm chart, pass the flags through
`config.extraArgs`.

### Upgrading

After upgrading, in-cluster, OIDC, and dynamic-kubeconfig users no longer see
the shared `repositories.yaml` that the Headlamp process used before. To keep
offering those repositories, review the file first, since earlier versions let
unauthenticated callers change it in in-cluster deployments. Then copy it and
its `*-index.yaml` cache to an administrator-owned location and set the two
template variables above before rolling out.

### Limits

| Limit                                              | Value                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Repository stores                                  | 256 per root; a soft target for operator-trusted connections, a hard limit for dynamic ones |
| Repositories per dynamic store                     | 16                                                                                          |
| Index size                                         | 32 MiB; 8 MiB in dynamic stores                                                             |
| Index cache per dynamic store                      | 32 MiB                                                                                      |
| `repositories.yaml` per dynamic store              | 256 KiB                                                                                     |
| Repository add or update request body              | 64 KiB                                                                                      |
| Index download timeout                             | 120 s; 30 s in dynamic stores                                                               |
| Chart preparation for install or upgrade           | 120 s, including dependencies                                                               |
| Concurrent chart preparations                      | 2 per user and connection, 8 in total; callers wait up to 30 s for a slot                   |
| Concurrent repository snapshots                    | 8; callers wait up to 30 s for a slot                                                       |
| Template file size                                 | 32 MiB                                                                                      |
| Action status retention                            | 20 minutes                                                                                  |
| Background install, upgrade, rollback or uninstall | 10 minutes for each Helm hook or wait step; not started once Headlamp is shutting down      |

## Plugins and release verification

- **Plugin trust:** Frontend plugins run in the Headlamp browser/Electron
  origin with access to the user's session and UI capabilities. Only install or
  mount plugins from trusted sources, and keep `-watch-plugins-changes` disabled
  in production in-cluster deployments. See the
  [Plugin development guide](../development/plugins/index.md).
- **Verify releases:** Verify container images, desktop installers, and Helm
  charts using their published signatures and SLSA provenance as described in
  [Verifying Releases](./verify-releases.md).
