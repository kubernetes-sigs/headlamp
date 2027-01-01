# end to end tests with playwright

These tests run against Headlamp deployed **in-cluster**, across **two**
clusters whose kubectl contexts are named `test` and `test2`.

Those names are not arbitrary. The specs hardcode them: `podsPage.spec.ts`
navigates to `/c/test/pods`, and `multiCluster.spec.ts` asserts a home page
listing both `test` and `test2`. `headlamp.spec.ts` also asserts on a
`headlamp-admin` service account and on the `headlamp` Service, both of which
come from the in-cluster deployment rather than from a dev server.

The setup below mirrors what CI does in `.github/workflows/build-container.yml`,
which is the reference if anything here drifts.

## Authorization cache process E2E

`tests/authorizationCache.spec.ts` is a cluster-independent process E2E suite.
It builds the production Headlamp backend, starts that binary against a
deterministic mTLS Kubernetes API fixture, and drives requests through Headlamp's
external HTTP cluster API. It does not call cache-package internals.

The suite covers client-certificate rotation, same-name context and bearer-user
isolation across config replacement, concurrent capacity pressure across
separate Headlamp processes, and removal barriers that reject late clientset
completion before observing a real cache hit for the replacement connection.

Run it from `e2e-tests/` with:

```bash
npx playwright test tests/authorizationCache.spec.ts --project=chromium
```

It requires Go and Node.js but not Kind, kubectl, Chromium navigation, or a
pre-running Headlamp instance.

Set `HEADLAMP_E2E_BACKEND` to reuse an existing Headlamp executable instead of
building the backend for this suite. Relative paths are resolved from the
directory where Playwright is invoked; bare command names use `PATH`.

## Desktop dynamic cluster process E2E

`tests/desktopDynamicClusters.spec.ts` is also cluster-independent. It builds
the production Headlamp backend and runs it in desktop mode with a backend
token against a TLS fake Kubernetes API from
`fixtures/desktop-dynamic-clusters`.

It checks that cluster mutations require the backend token, that an uploaded
cluster can be used, renamed, and deleted, that a file-backed cluster can be
tagged, and that stateless kubeconfigs keep working with inline tokens, token
files, and exec credential plugins.

Run it from `e2e-tests/` with:

```bash
npx playwright test tests/desktopDynamicClusters.spec.ts --project=chromium
```

It requires Go and Node.js but not Kind, kubectl, or a running Headlamp.

Set `HEADLAMP_E2E_BACKEND` to reuse an existing Headlamp executable instead of
building the backend for this suite. Relative paths are resolved from the
directory where Playwright is invoked; bare command names use `PATH`.

## Offline Monaco smoke test

Point `HEADLAMP_TEST_URL` at a served production frontend build, then run from
`e2e-tests/`:

```bash
npx playwright test tests/monacoOffline.spec.ts --project=chromium
```

The test uses mock cluster and plugin responses, so it does not need a Kubernetes
cluster. It blocks external HTTP requests and checks that both the built-in
editor and a plugin load Monaco from the bundled `assets/vs` directory.

## Setup

Run these commands from the repository root on Linux with Docker running and
Node.js `>=22.0.0`, npm `>=11.0.0`, `curl`, `envsubst`, `grep`, `kind`, `kubectl`,
`jq`, and `make` installed.

Install the Playwright dependencies:

```bash
cd e2e-tests
npm ci
npx playwright install --with-deps chromium
cd ..
```

Set up the two clusters, Headlamp, and the Cluster Inventory fixture:

```bash
./e2e-tests/scripts/setup-multicluster.sh
```

The script writes the URL and credentials needed by Playwright to
`e2e-tests/.env`. Load them and run the multi-cluster and Cluster Inventory
specs:

```bash
set -a
source e2e-tests/.env
set +a
cd e2e-tests
npx playwright test tests/multiCluster.spec.ts tests/clusterInventory.spec.ts
cd ..
```

The setup is idempotent. It creates `test` and `test2` when neither exists,
reuses them when both exist, and fails without deleting anything when the
environment is only partially present. Clusters created by a successful setup
stay running for subsequent tests. The setup log reports whether it created or
reused the clusters.

If the setup reused the clusters, leave both clusters and contexts intact and
remove only the generated environment file:

```bash
rm -f e2e-tests/.env
```

If the setup created both clusters, remove that environment when finished:

```bash
kind delete cluster --name test
kind delete cluster --name test2
kubectl config delete-context test 2>/dev/null || true
kubectl config delete-context test2 2>/dev/null || true
rm -f e2e-tests/.env
```

CI reaches the Service on its NodePort, at
`http://<node InternalIP>:<nodePort>`. That address is reachable from the host
on Linux, but not on every platform; if it is not reachable on yours, any means
of exposing the Service will do, as long as `HEADLAMP_TEST_URL` points at it.

`HEADLAMP_TEST_URL` defaults to `http://localhost:3000` if unset
(`playwright.config.ts`), so an unset variable shows up as connection errors
rather than as an obvious configuration problem.

### Kubeconfig with certificates on disk

`dynamicCluster.spec.ts` reads your kubeconfig with `kubectl config view`, which
redacts embedded `certificate-authority-data` and the client certificate fields,
and then reads the referenced files from disk. If those fields are embedded
rather than file paths, seven tests in that file fail with `ENOENT`.

CI works around this by rewriting the kubeconfig so the certificates live in
files. If you hit those failures, do the same, and note that the paths must be
absolute, because the test resolves them relative to its own working directory:

```bash
umask 077
mkdir -p ~/headlamp-e2e-certs

# test cluster
kubectl config view --raw --minify --context=test -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 --decode > ~/headlamp-e2e-certs/test-ca.crt
kubectl config view --raw --minify --context=test -o jsonpath='{.users[0].user.client-certificate-data}' | base64 --decode > ~/headlamp-e2e-certs/test-client.crt
kubectl config view --raw --minify --context=test -o jsonpath='{.users[0].user.client-key-data}' | base64 --decode > ~/headlamp-e2e-certs/test-client.key

kubectl config set-cluster kind-test \
  --certificate-authority="$HOME/headlamp-e2e-certs/test-ca.crt" \
  --embed-certs=false

kubectl config set-credentials admin@kind-test \
  --client-certificate="$HOME/headlamp-e2e-certs/test-client.crt" \
  --client-key="$HOME/headlamp-e2e-certs/test-client.key" \
  --embed-certs=false

# test2 cluster
kubectl config view --raw --minify --context=test2 -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 --decode > ~/headlamp-e2e-certs/test2-ca.crt
kubectl config view --raw --minify --context=test2 -o jsonpath='{.users[0].user.client-certificate-data}' | base64 --decode > ~/headlamp-e2e-certs/test2-client.crt
kubectl config view --raw --minify --context=test2 -o jsonpath='{.users[0].user.client-key-data}' | base64 --decode > ~/headlamp-e2e-certs/test2-client.key

kubectl config set-cluster kind-test2 \
  --certificate-authority="$HOME/headlamp-e2e-certs/test2-ca.crt" \
  --embed-certs=false

kubectl config set-credentials admin@kind-test2 \
  --client-certificate="$HOME/headlamp-e2e-certs/test2-client.crt" \
  --client-key="$HOME/headlamp-e2e-certs/test2-client.key" \
  --embed-certs=false
```

### Namespace restrictions with mocked API traffic

The two `legacy namespace API` tests in `tests/namespaceRestrictions.spec.ts`
load a small plugin through Headlamp's plugin loader and exercise the public
`useApiList` API. They cover initial selector gating after Home-to-project navigation,
unselected-cluster resolution, live watch delivery and fail-closed cleanup,
native cross-tab settings/cache recovery, and project/YAML
form-state preservation during refresh. Mounting a settings resolver after a peer
failure cannot restore older query data: only a newer successful query update may
replace the tagged empty cache. A selector failure is a tagged empty cache,
not a missing entry that older successful query results can restore.

Config, plugin files, Kubernetes HTTP requests and WebSockets are intercepted,
so these tests need a running Headlamp instance serving the built frontend but
do not need cluster provisioning or a service-account token.

From `e2e-tests/`, with `HEADLAMP_TEST_URL` pointing at that instance, run:

```bash
npx playwright test tests/namespaceRestrictions.spec.ts --project=chromium --grep "legacy namespace API"
```

The `manually configured namespaces` tests in the same file restrict cluster `test` to
`allowedNamespaces` and answer each per-name namespace GET with a readable
namespace, a 403 or a 404. They cover the Namespaces page, editing a namespace,
the Projects view, project deletion, the new-project dialog and the Resource Map
when some configured namespaces cannot be read. They use the same interception and run the same way:

```bash
npx playwright test tests/namespaceRestrictions.spec.ts --project=chromium --grep "manually configured namespaces"
```

### Multiplexer protocol against a real backend and cluster

`backend/e2e/multiplexer_test.go` starts the actual Headlamp backend executable
and opens independent client WebSockets through `/wsMultiplexer` to a real
Kubernetes API server. This uses the existing Go test runner and dependencies,
not a mocked upstream or browser fixture.

With an existing disposable cluster, run from the repository root:

```bash
GOMAXPROCS=2 npm run backend:build
cd backend
HEADLAMP_E2E_BINARY="$PWD/headlamp-server" \
  HEADLAMP_E2E_CONTEXT=minikube GOMAXPROCS=2 \
  go test -p 2 -tags=e2e ./e2e -run '^TestMultiplexerLive' -count=1 -v -timeout=90s
```

Replace `minikube` with the explicit context of your test cluster. The selected identity needs permission to create/delete namespaces; create, get,
list, update, and watch ConfigMaps; create ServiceAccounts, Roles, and
RoleBindings in its test namespace; and create the `serviceaccounts/token`
subresource for the test ServiceAccount. Use a context with a static bearer
token or a client certificate and key. Contexts using an exec credential plugin
or auth provider are rejected before the backend starts or test resources are
created.
The tests copy only that context into a private temporary directory outside the
checkout, use an OS-assigned ephemeral backend port, and delete their own
generated namespaces and process/configuration files. They do not
change the source kubeconfig or create/delete clusters.

The harness creates a namespace-scoped service account with only ConfigMap
`get`, `list`, and `watch` permission, mints a Kubernetes token for that account,
and sends it in Headlamp's authenticated cluster cookie during each WebSocket
handshake. It also requires the negotiated protocol to be
`headlamp.multiplexer.v2.k8s.io`; a legacy-only handshake fails the suite. This
is authenticated **backend-protocol** coverage using a real Kubernetes token and
the production cookie decoder, rather than relying on the kubeconfig's bootstrap
credential for the client socket. The Go client intentionally adds the cookie
directly; separate browser-cookie-path coverage is provided below by Playwright.
For browser requests, `SetTokenCookie` also issues a distinct
`headlamp-multiplexer-auth-<cluster-hash>.<chunk>` HttpOnly/SameSite=Strict cookie
at the base-URL-prefixed `/wsMultiplexer` path. The ordinary cluster cookie remains restricted to
`/clusters/<cluster>`, while `/wsMultiplexer` receives the dedicated cookie and
`GetTokenFromCookie` selects the credential matching the request path.

The isolation test gives two sockets the same routing ID, resource, and opening
cursor, verifies both receive fresh events, then verifies one client's
unsubscribe and disconnect leave the other receiving new resource versions.
The cursor test explicitly replaces a watch after two real Kubernetes updates:
its first subsequent event must be fresh, not history replayed from the original
opening cursor. It covers both a collection cursor and an explicitly empty
opening cursor that advances after the first event.
Assertions synchronize on readiness, protocol statuses, close
acknowledgement, and concrete resource versions, without sleeps.

These are opt-in backend protocol E2E tests; the `e2e` build tag keeps them out
of cluster-independent unit runs. They do not exercise React shared-observer
hooks or a browser UI.

### Managed kubeconfig persistence in a real backend

`backend/e2e/kubeconfig_persistence_test.go` starts the actual Headlamp backend
without a Kubernetes cluster. It verifies accepted imports are persisted and
exposed without replacement on collision, and that an administrator kubeconfig
aliased or retargeted through a symlinked managed directory is neither exposed
through `/config` nor overwritten by a dynamic-cluster import.

After building the backend, run from `backend/`:

```bash
HEADLAMP_E2E_BINARY="$PWD/headlamp-server" \
  go test -tags=e2e ./e2e \
  -run '^TestLiveBackend.*ManagedKubeconfig' \
  -count=1 -v -timeout=90s
```

### Additional suites

`tests/logStreaming.spec.ts` creates a temporary namespace and a logging Deployment
on the real test cluster, then exercises pod logs and workload logs in both
All Pods and selected-pod modes.
It verifies incoming log lines, Since query parameters, cancellation of replaced
streams, and Reconnect after a deliberately interrupted WebSocket. Log messages
are forwarded from Kubernetes, not mocked. The namespace is deleted after each test.
Run it against Headlamp built from the branch under test:

```bash
cd e2e-tests
npx playwright test tests/logStreaming.spec.ts --project=chromium
```

It uses `HEADLAMP_TEST_URL` and `HEADLAMP_TEST_TOKEN` from the setup above.
`HEADLAMP_TEST_CLUSTER` defaults to `test`; `HEADLAMP_TEST_BACKEND_TOKEN` defaults
to `headlamp`. `HEADLAMP_TEST_TOKEN` is required. The test identity needs permission
to create and delete namespaces and Deployments and to read pods and pod logs.

`tests/pomeriumProxyAuth.spec.ts` verifies Headlamp behind the Pomerium Ingress Controller. Its harness creates a disposable kind cluster on the active Docker engine, deploys Dex as a test identity provider, and installs the local Headlamp chart. The harness pins the Kubernetes node image to `kindest/node:v1.36.1`.

Prerequisites are Docker, kind, kubectl, Helm, OpenSSL, curl, Node.js, and Google Chrome. Run it from the repository root:

```bash
cd e2e-tests
npm ci
cd ..
./e2e-tests/pomerium/run.sh
```

The [reference screenshot](pomerium/proof/headlamp-namespaces-through-pomerium.png) shows the authenticated identity in Headlamp. The harness writes the latest screenshot to `e2e-tests/pomerium/generated/pomerium-headlamp.png` and deletes its `headlamp-pomerium-e2e` kind cluster after a successful run. Set `KEEP_CLUSTER=1` to keep the cluster for inspection. The harness stops its port-forward processes when it exits. If a failed run leaves the cluster behind, remove that exact cluster with `kind delete cluster --name headlamp-pomerium-e2e`.

`tests/incluster-api.spec.ts` tests a separate Headlamp deployment running in
in-cluster mode. CI runs it in a dedicated step after deploying
`kubernetes-headlamp-incluster-ci.yaml` to the `test2` cluster. To reproduce
that setup locally:

```bash
kubectl config use-context test2
kubectl create serviceaccount headlamp --namespace kube-system
kubectl create clusterrolebinding headlamp \
  --serviceaccount=kube-system:headlamp --clusterrole=cluster-admin
kubectl apply -f e2e-tests/kubernetes-headlamp-incluster-ci.yaml
kubectl wait deployment -n kube-system headlamp \
  --for condition=Available=True --timeout=120s

kubectl port-forward -n kube-system service/headlamp 8080:80
```

Leave the port-forward running, then use a second terminal to set the URL and
service account token before running the spec:

```bash
export HEADLAMP_TEST_URL=http://localhost:8080
export HEADLAMP_SA_TOKEN=$(kubectl create token headlamp --duration=1h -n kube-system)

cd e2e-tests
npx playwright test tests/incluster-api.spec.ts
```

### Cluster Inventory

The same OIDC assertions run for Cluster Inventory and Cluster API connections.
The fixture publishes a v1beta2 Cluster and its standard kubeconfig Secret for
`test2`; that Secret contains management credentials to verify that workload
requests still use the signed-in user's identity. The fixture's minimal Cluster
CRD tests discovery without installing provisioning controllers.

The Cluster Inventory E2E uses the same `test` and `test2` clusters and the same
Headlamp Deployment as the regular multi-cluster tests. It installs the v0.1.3
Cluster Inventory API CRD on `test` and publishes one `ClusterProfile`,
`kube-system/inventory-test2`, for `test2`. Dex runs on `test`, and the `test2`
API server is configured to trust it. Headlamp holds no shared credential for
`test2`, so the signed-in user's own token decides what each request can do.

`tests/clusterInventory.spec.ts` sends requests for the Pods in `inventory-demo`
on `test2`:

| Caller                      | Permission on `test2`                           | Expected result                                                                     |
| --------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------- |
| Unauthenticated request     | none                                            | `401`                                                                               |
| `headlamp-e2e@example.com`  | `inventory-reader` Role (get, list, watch Pods) | List succeeds, a WebSocket watch delivers an `ADDED` event, creating a Pod is `403` |
| `forbidden-e2e@example.com` | none                                            | List is `403`                                                                       |

Both Dex users use the fixture password `headlamp-e2e-password`. The generated
`.env` enables this spec; it is otherwise skipped unless
`HEADLAMP_CLUSTER_INVENTORY_E2E=true`.

## Compact real-cluster watch recovery

`tests/watchRecovery.spec.ts` adds four browser scenarios without starting pods
or creating clusters:

Current security model: v2 watches use a dedicated, chunked `/wsMultiplexer`
HttpOnly cookie; authentication-change notifications replace active transports;
cluster identity resets fence cached rows and retained settings; and refresh
tokens remain owned by their OIDC client and issuer. Any earlier descriptions
that say the authentication scope and APIs are unchanged are historical notes,
not the current contract.

- List expiry while recovery is pending/forbidden: cached rows stay usable,
  mutations during the gap are reconciled by a fresh snapshot, and watching
  resumes at its cursor when connectivity returns.
- A held real detail GET cannot undo a newer deletion; recreation is observed,
  and closing one tab leaves another tab watching the same object.
- Legacy LIST-allowed/WATCH-denied RBAC keeps cached rows visible and exhausts
  its snapshot budget instead of relisting forever.
- Authenticated v2 `/wsMultiplexer` behavior: the browser token login form sets
  a real HttpOnly, endpoint-scoped cookie, paced v2 requests carry the matching
  credential, list and detail aliases use independent requests, closing one
  tab cannot stop the survivor, and the survivor reconnects and receives later
  ConfigMap creation events.

HTTP responses and watch updates come from real Kubernetes through the real
backend. Only an expiry event and a temporary recovery 403 are injected.
Playwright's clock skips backoffs and long negative-observation windows.
Each scenario creates and deletes its own namespace, ConfigMaps, and (for the
RBAC case) a namespaced ServiceAccount/Role/RoleBinding.

Run against a token-authenticated Headlamp and the corresponding kubectl
context. The signed-in token needs get/list/watch ConfigMaps and namespace
discovery; kubectl needs permission to create the isolated fixtures. Do not use
a kubeconfig client-certificate identity that bypasses the browser's token when
checking the denied-WATCH scenario.

```bash
cd e2e-tests
HEADLAMP_WATCH_E2E=true \
HEADLAMP_WATCH_E2E_CLUSTER=test \
HEADLAMP_WATCH_E2E_CONTEXT=kind-test \
npx playwright test tests/watchRecovery.spec.ts --project=chromium --workers=1 \
  --grep-invert "authenticated v2 browser sessions"
```

Set `HEADLAMP_TEST_URL` and `HEADLAMP_SA_TOKEN` as for the regular browser suite.
The authenticated v2 scenario requires `HEADLAMP_SA_TOKEN` and the default
`REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER=true` frontend build. Run it separately:

```bash
cd e2e-tests
HEADLAMP_WATCH_E2E=true \
HEADLAMP_WATCH_E2E_CLUSTER=test \
HEADLAMP_WATCH_E2E_CONTEXT=kind-test \
HEADLAMP_SA_TOKEN="$TOKEN" \
npx playwright test tests/watchRecovery.spec.ts \
  --project=chromium --workers=1 \
  --grep "authenticated v2 browser sessions"
```

Run the other scenarios with a legacy frontend build
(`REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER=false npm run frontend:build`) because
they explicitly assert direct `/clusters/...` watch URLs and opaque handshake
recovery. Restart the backend after changing the frontend build: it loads the
HTML entry point at startup. Real-backend v2 client isolation and cursor
replacement are separately covered by `backend/e2e/multiplexer_test.go`.
No CI workflow changes or additional dependencies are required.

### Related watch and identity E2E scenarios

The following opt-in specs share `HEADLAMP_WATCH_E2E=true`,
`HEADLAMP_WATCH_E2E_CLUSTER`, and `HEADLAMP_WATCH_E2E_CONTEXT`, but have
different frontend and fixture requirements:

- `snapshotRecovery.spec.ts` requires the default multiplexer-enabled frontend
  build. It creates and deletes Pods and therefore needs `HEADLAMP_SA_TOKEN`
  with get/list/watch permissions for Pods plus kubectl permissions to create
  namespaces and run or delete Pods. The runner must be able to pull
  `registry.k8s.io/pause:3.9`.
- `recoveryUi.spec.ts` requires the multiplexer-enabled build for its injected
  recovery scenario; the optional workload API scenario can also run against
  the legacy build. Set `HEADLAMP_WATCH_E2E_TRANSPORT=legacy` to skip the
  v2-only scenario.
- `identityReset.spec.ts` exercises both browser token identities with a real
  Secret. It requires permission to create a namespace, Secret,
  ServiceAccounts, Role, RoleBinding, and service-account tokens. The browser
  token for `editor` receives get/list/watch/patch/update on Secrets; the
  replacement `denied` identity intentionally has none.

Use `HEADLAMP_WATCH_E2E_TRANSPORT=legacy` when running `watchRecovery.spec.ts`
against a frontend built with
`REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER=false`. The no-Pods fixture statement
above remains specific to `watchRecovery.spec.ts`; the other specs create the
resources documented here.

### Helm repository authentication and isolation

`tests/helmRepositoryAuth.spec.ts` is self-contained: it builds and starts the
Headlamp backend with an OIDC kubeconfig, runs local Kubernetes
`SelfSubjectReview` and Helm chart-repository fixtures, and drives the HTTP
boundary from Chromium. It verifies valid-token repository/chart operations,
missing/malformed/forged-token rejection without credential leakage, and
per-session repository isolation including blocked cross-user update/remove
attempts. No external chart repository or cluster is required.

From `e2e-tests/`, run:

```bash
npx playwright test tests/helmRepositoryAuth.spec.ts --project=chromium
```

Set `HEADLAMP_E2E_BACKEND` to reuse an existing backend executable instead of
building one before the suite. `HEADLAMP_HELM_E2E_BACKEND` remains supported
for compatibility. Relative paths are resolved from the directory where
Playwright is invoked; bare command names use `PATH`.

## Run all tests

- from the terminal navigate to the e2e-tests directory within the headlamp repository
  `cd headlamp/e2e-tests`

- run the following command

```bash
npx playwright test
```

To use CI's settings (two workers, retries, and per-test durations in the
output), run `CI=1 npx playwright test`.

## Run a single test

You can run a single test with the grep flag:

- from the terminal navigate to the e2e-tests directory within the headlamp repository
  `cd headlamp/e2e-tests`

- run the following command

```shell
npx playwright test -g "404 page is present"
```

## Run a single test in browser

- You can run a single test in a real browser with the `--headed` flag, this can be useful if you want to troubleshoot errors with a visual of the test.

```shell
npx playwright test -g "404 page is present" --headed
```

## Writing tests

CI runs the suite with two Playwright workers against the same clusters, so
tests run in parallel and must not depend on each other:

- Give the resources a test creates unique names (for example with
  `Date.now()`) and delete them when the test ends.
- Don't assume which row a list shows first. Lists sort newest first, and other
  tests create pods in the `default` namespace while yours runs. Tests don't
  create pods in `kube-system`, so pick one there when any pod will do.
- Create fixtures such as namespaces through the API. CI loads every example
  plugin, and the `sidebar` example removes the Namespaces page, so a test that
  needs that page is skipped in CI.

`HeadlampPage.navigateToCluster(cluster, token)` signs in by setting the
backend's per-cluster auth cookie rather than filling in the login form. The
login form is still covered by the login and logout tests in
`multiCluster.spec.ts` and by `helmPlugins.spec.ts`, which runs against a
non-root base URL.

## OAuth2-Proxy + Dex e2e test (opt-in)

The spec `tests/dexOauth2Proxy.spec.ts` exercises the
[Headlamp + OAuth2-Proxy + Dex tutorial](../docs/installation/in-cluster/dex/index.md)
end-to-end against the runnable
[`test-scripts/`](../docs/installation/in-cluster/dex/test-scripts/)
stack (Minikube + Dex + Headlamp + OAuth2-Proxy). It covers the
authentication gating, login and logout, Kubernetes API access, session
handling, redirects, and common bypass attempts. It is **opt-in**: the
whole `describe` block is skipped unless
`HEADLAMP_TEST_DEX_OAUTH2_PROXY=1` is set — because the stack takes
several minutes to bring up.

The browser must resolve `host.minikube.internal` to the machine running Dex.
If Playwright runs outside WSL or a VM, add the mapping on the browser side and
use the WSL/VM address that reaches Dex rather than assuming `127.0.0.1`.

Two modes are supported:

1. **Have the test bring the stack up and tear it down (recommended):**

   ```shell
   export HEADLAMP_TEST_DEX_OAUTH2_PROXY=1
   export HEADLAMP_TEST_DEX_OAUTH2_PROXY_MANAGE=1
   npx playwright test tests/dexOauth2Proxy.spec.ts
   ```

   The test runs
   `../docs/installation/in-cluster/dex/test-scripts/run.sh`
   in `beforeAll` and `cleanup.sh` in `afterAll`.

2. **Use a stack you already brought up:**

   ```shell
   cd ../docs/installation/in-cluster/dex/test-scripts
   ./run.sh
   cd -
   export HEADLAMP_TEST_DEX_OAUTH2_PROXY=1
   npx playwright test tests/dexOauth2Proxy.spec.ts
   # …when done:
   ../docs/installation/in-cluster/dex/test-scripts/cleanup.sh
   ```

The test points at `http://localhost:8080` (the port `run.sh`
port-forwards to OAuth2-Proxy) and signs in to Dex as
`admin@example.com` / `password` (the static user from
`dex-config.yaml`). Override with `HEADLAMP_TEST_DEX_OAUTH2_PROXY_URL`,
`HEADLAMP_TEST_DEX_USER` and `HEADLAMP_TEST_DEX_PASSWORD` if needed.

## Recommended configuration

### Playwright UI Mode

- The Playwright UI mode is similar to the VSCode extension where you are able to see the tests run in real-time and can be a great way to troubleshoot issues with the tests. (for more information see: https://playwright.dev/docs/test-ui-mode)

- You can run the tests in UI mode by adding the `--ui` flag to the command.

  - command `npx playwright test --ui`

- This will open a browser window that will show the test running in real-time, this can be ran as a substitute or in pair with the VS code extension.

## Optional configuration

### System Chromium

Playwright downloads a supported Chromium build by default. On an unsupported
Linux distribution, use an existing Chromium executable instead:

```bash
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$(command -v chromium)"
```

### Headed vs Headless

- If you wish to see the test run in a real browser, you can add the `--headed` flag to the command.

- You can also modify the playwright.config.ts file to change the browser that is used for the tests. You must be sure not to add this change to the repository when you push.
  - within the playwright.config.ts file locate the `const config: PlaywrightTestConfig` object. within the object, modify the use object to contain a field for headless set to false ex. `use: { ..., headless: false }` property to run the tests in a real browser.

### Slow down the tests

- You can modify the playwright.config.ts file to slow down the tests. You must be sure not to add this change to the repository when you push.
  - within the playwright.config.ts file locate the `const config: PlaywrightTestConfig` object. within the object, modify the use object to contain a field for `launchOptions: { slowMo: }` set to a number of milliseconds ex. `use: { ..., launchOptions: { slowMo: 1000 }` property to slow down the tests to take 1 second between each step.

## Running Playwright through a Virtual Machine (VM)

> Note: this section predates the two-cluster kind setup described above and has
> not been updated for it. It still refers to a single minikube cluster and to
> `kubernetes-headlamp-ci.yml`, which is now `kubernetes-headlamp-ci.yaml`.

### Log into Azure CLI

1. **Open a new Ubuntu terminal window.**
   - Verify the installation of Azure CLI on your machine by typing:
     ```
     az version
     ```
   - Log into your Azure account with the following command:
     ```
     az login
     ```

### Prepare the VM Creation Script

1. **Open another terminal window.**

   - Before running the script, replace `VM_NAME` and `RESOURCE_GROUP` with your specific values. You can find the default script template or use a GitHub gist link.

2. **Modify and run the script:**
   - Replace the placeholders in the script with actual values for `VM_NAME` and `RESOURCE_GROUP`.
   - Execute the script using the following command:
     ```
     curl -sSfL https://headlamp.dev/blog/2024/04/user-added-cluster-support-in-shared-headlamp-deployments/create-azurevm.sh | bash
     ```

### Verify VM Creation

1. **Use a web browser to access the Azure portal.**
   - Navigate to the resource page and search for the `VM_NAME` you used in the script to check if the VM was successfully created.

### Connect and Setup the VM

1. **SSH into the newly created VM.**

   - Use this command to connect:
     ```
     ssh your-username@your-vm-ip
     ```

2. **Install essential tools on the VM:**
   - Install Docker:
     ```
     sudo apt install docker.io
     ```
     You can find more details on the [official Docker installation guide](https://docs.docker.com/engine/install/ubuntu).
   - Install Git:
     ```
     sudo apt install git
     ```
   - Clone the Headlamp repository:
     ```
     git clone https://github.com/kubernetes-sigs/headlamp
     ```

### Build and Push Docker Image

1. **Navigate to the workflow file and build the Headlamp image:**

   - Inside `.github/workflows/build-container.yml` is the source line we need, locate the step for building the image and run in your terminal:
     ```
     DOCKER_IMAGE_VERSION=latest npm run image:build
     ```

2. **Tag and push the Docker image to a registry (e.g., ttl.sh):**

   - Tag your Docker image and push it using ttl.sh:
     ```
     docker tag ghcr.io/headlamp-k8s/headlamp:latest ttl.sh/headlamp-k8s/headlamp
     docker push ttl.sh/headlamp-k8s/headlamp
     ```

3. **Pull the Docker image to your local machine:**
   - After pushing, exit back to your local machine and pull the image:
     ```
     docker pull ttl.sh/headlamp-k8s/headlamp
     ```

### Setup Minikube and Run Tests

1. **Ensure Minikube is running on your local machine.**

2. **Update the Kubernetes Headlamp CI configuration:**

   - Navigate to `e2e-tests/kubernetes-headlamp-ci.yml`.
   - Change the `image` field under `spec.containers` to match the Docker image you pulled:
     ```
     image: ttl.sh/headlamp-k8s/headlamp
     ```

3. **Deploy to the cluster and run end-to-end tests:**
   - Follow the steps outlined in `Deploy to cluster` and `Run e2e tests` sections to execute these actions on your local machine.
