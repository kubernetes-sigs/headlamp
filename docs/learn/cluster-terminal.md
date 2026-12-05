---
title: Cluster Terminal
sidebar_position: 7
---

Headlamp can open an interactive shell for a supported cluster without
leaving the Kubernetes UI. The terminal is opt-in and only appears when
the selected connection supports it.

## Install and Configure the In-cluster Terminal

Start with the [in-cluster installation guide](../installation/in-cluster/index.md).
The terminal is disabled by default. The built-in Pod-backed mode currently
requires Kubernetes 1.28 or later and one Headlamp replica. Kubernetes 1.28
provides the `authentication.k8s.io/v1` `SelfSubjectReview` API used to verify
the requester before provisioning a Pod.

### 1. Determine the Kubernetes Username

The `clusterTerminal.rbac.user` value must exactly match the username that the
Kubernetes API server assigns to the signed-in Headlamp user. It is case- and
prefix-sensitive.

If the current `kubectl` command can use Kubernetes 1.27 or later, ask the API
server for the authenticated username:

```shell
kubectl auth whoami
```

Otherwise, obtain the username from your OIDC or authentication-provider
configuration, including the configured username claim and any username prefix.
A display name or email address is not necessarily the Kubernetes username.

The generated Role grants one user `create`, `get`, and `delete` on Pods plus
`create` on `pods/exec` in the terminal namespace. Use a separate terminal
namespace for each user; sharing one namespace and binding several users can
allow one terminal user to exec into another user's Pod.

### 2. Create Terminal Values

Create a values file for the terminal. The following example installs a release
named `headlamp` in namespace `headlamp`, uses the chart's `headlamp-terminals`
namespace and `alpine/k8s:1.31.4` image defaults, and configures the terminal for
`alice@example.com`:

```yaml
# terminal-values.yaml
replicaCount: 1

config:
  tlsCertPath: /terminal-tls/tls.crt
  tlsKeyPath: /terminal-tls/tls.key

probes:
  scheme: HTTPS

clusterTerminal:
  enabled: true
  namespace: headlamp-terminals
  createNamespace: true
  image: alpine/k8s:1.31.4
  # This HTTPS endpoint must be reachable from terminal Pods and must route
  # to the one Headlamp Pod. The port is the Service port, not the Pod port.
  backendURL: https://headlamp.headlamp.svc:80
  caCertFile: /terminal-tls/ca.crt
  rbac:
    create: true
    user: alice@example.com
  networkPolicy:
    # Optional, but recommended where the CNI enforces NetworkPolicy.
    create: true
    backendPorts:
      - 4466

volumes:
  - name: terminal-tls
    secret:
      secretName: headlamp-terminal-tls
volumeMounts:
  - name: terminal-tls
    mountPath: /terminal-tls
    readOnly: true
```

Create the TLS Secret before installing the chart. The certificate must be valid
for `headlamp.headlamp.svc`, which is
`<service>.<Headlamp namespace>.svc`; change the URL and SAN if the release or
namespace differs:

```shell
kubectl -n headlamp create secret generic headlamp-terminal-tls \
  --from-file=tls.crt=./tls.crt \
  --from-file=tls.key=./tls.key \
  --from-file=ca.crt=./ca.crt
```

The endpoint must be HTTPS. If it uses a certificate signed by a public CA,
omit `ca.crt` from the Secret and set `clusterTerminal.caCertFile: ""`. If a
TLS-terminating proxy is used instead, set `backendURL` to the proxy, remove the
Headlamp server TLS settings, and set the NetworkPolicy for that topology. The
chart's generated NetworkPolicy selects only Headlamp Pods; a separate ingress
controller or proxy requires an additional narrowly scoped egress policy.

### 3. Mount a Signing Key When Issuer Authentication Is Used

When `trustedIssuerURLs` is configured, create a random key of at least 32 bytes,
store it in a Secret, and mount it through `volumes` and `volumeMounts`. Add the
following to the values file:

```yaml
clusterTerminal:
  trustedIssuerURLs: https://headlamp.headlamp.svc:80
  issuerSigningKeyFile: /terminal-issuer/issuer.key

volumes:
  - name: terminal-issuer
    secret:
      secretName: headlamp-terminal-issuer
volumeMounts:
  - name: terminal-issuer
    mountPath: /terminal-issuer
    readOnly: true
```

Merge these list entries with the existing TLS entries rather than replacing
them. `issuer.key` must contain cryptographically secure random data. The
`trustedIssuerURLs` setting does not remove the chart's one-replica requirement.
Do not commit the Secret data or signing key to the values file.

### 4. Install and Verify the Release

Install the chart or upgrade the existing release:

```shell
helm upgrade --install headlamp ./charts/headlamp \
  --namespace headlamp \
  --create-namespace \
  --values terminal-values.yaml \
  --wait
```

For a release from a published chart repository, replace `./charts/headlamp`
with the chart reference used by your installation. Wait for the Deployment to
be Available and inspect the generated objects:

```shell
kubectl -n headlamp rollout status deployment/headlamp
kubectl -n headlamp get pods
kubectl get namespace headlamp-terminals
kubectl -n headlamp-terminals get role,rolebinding,networkpolicy
```

Confirm that the RoleBinding subject is the exact username identified in step 1.
If the Headlamp Pod restarts with a terminal configuration error, inspect its
logs before continuing.

In Headlamp Desktop, the terminal can use a local process for an eligible
local connection when the desktop app enables cluster terminal support. This
is separate from the in-cluster Pod configuration above.

## Open a Terminal

1. Select the supported in-cluster connection.
2. Open the cluster's sidebar.
3. Select **Cluster > Terminal**.
4. Wait for the status to change from **Connecting** to **Connected**.
5. Enter a Kubernetes command, for example:

   ```shell
   kubectl get nodes
   ```

6. Verify that target-cluster RBAC is still enforced. Run a command for a
   resource the user is not allowed to access and confirm that Kubernetes
   returns `Forbidden`, for example:

   ```shell
   kubectl delete node <node-name>
   ```

Use a real denial appropriate to the user's policy; do not run a destructive
command merely to test permissions if that operation is allowed. The terminal
uses the same authenticated user's permissions as Headlamp. A successful sign-in
does not automatically grant command-line access to every resource.

## Session Behavior

- In-cluster sessions run in a short-lived hardened Pod.
- Desktop local sessions run in an isolated local process.
- Leaving the terminal, disconnecting, logging out, or timing out cleans
  up the session.
- The terminal Pod does not receive a mounted service-account token.
- Only the verified Headlamp in-cluster connection supports Pod-backed
  terminal sessions. Remote kubeconfig, dynamic, Cluster Inventory, and
  Discovered connections do not show the terminal.
- The Headlamp Desktop local terminal is a separate process-backed mode and is
  not configured by these chart values.
- `config.unsafeUseServiceAccountToken` is refused for cluster terminals. Do
  not enable that mode as a workaround.

## If Terminal Is Not Available

The Terminal item is hidden when the backend feature is disabled or the
selected connection is unsupported. If it is visible but cannot connect,
check that:

- The selected user has the required terminal-Pod RBAC.
- The configured backend URL is HTTPS and reachable from terminal Pods.
- Any private CA is mounted and configured.
- The deployment uses one Headlamp replica.
- The terminal image contains `sh`, `kubectl`, and `helm`.

Do not enable Headlamp's unsafe service-account-token mode to work around
terminal errors. That mode is intentionally rejected for cluster
terminal sessions.
