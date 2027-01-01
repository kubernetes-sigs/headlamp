---
title: Backend
sidebar_position: 1
---

Headlamp's backend is written in Go. It is in charge of redirecting
client requests to the right clusters and returning any available
plugins for the client to use.

The backend's most essential function is to read the cluster information
from the given configuration and set up proxies to the defined clusters as
well as endpoints to them. This means that instead of having a set of
endpoints related to the functionality available to the client, it simply
redirects the requests to the defined proxies.

## Building and running

The backend (Headlamp's server) can be quickly built using:

```bash
npm run backend:build
```

Once built, it can be run in development mode (insecure / don't use in production) using:

```bash
npm run backend:start
```

The development launcher forwards `SIGINT`, `SIGTERM`, `SIGHUP`, and `SIGBREAK`
to the backend, matching cross-env's signal handling.

### Compiler flags and debugging information

The npm and Makefile backend builds use a shared Go driver with no external
dependencies. Make backend builds do not require Node.js. The npm path uses a
small Node.js launcher, which does not add a requirement beyond npm itself.
The stdlib-only bootstrap ignores surrounding module requirements; the actual
backend build retains the caller's module and automatic toolchain settings.
With no linker overrides, both retain the existing `-trimpath`, `-s`, and `-w`
defaults.

`GOFLAGS` settings, including those saved with `go env -w`, are honored.
Use Go's `-ldflags` setting in `GOFLAGS` to replace the default stripping flags.
Makefile builds retain the application version and name, and embedded builds add
the required `embed` tag without discarding caller-supplied build tags.
Package-specific `-ldflags` settings keep Go's matching and precedence rules.

To retain symbol tables and DWARF debugging information:

```bash
GOFLAGS='-ldflags=' npm run backend:build
GOFLAGS='-ldflags=' make backend
```

For easier stepping through unoptimized code with local source paths, use Go's
quoting syntax for settings containing spaces:

```bash
GOFLAGS="-trimpath=false -ldflags= '-gcflags=all=-N -l'" make backend
```

These variables are inherited by desktop packaging hooks and embedded
cross-compilation targets. `CC`, `CXX`, `CGO_CFLAGS`, `CGO_CXXFLAGS`, and
`CGO_LDFLAGS` are passed through to Go unchanged when cgo is enabled. Embedded
Linux and Windows targets disable cgo; Darwin artifacts explicitly set
`CGO_ENABLED=1` to preserve Darwin ACLs and use the native macOS DNS resolver. Darwin builds require
macOS, or `ALLOW_DARWIN_CGO_CROSS_COMPILE=1` with a Darwin SDK and a compatible
cross-compiler. The aggregate `backend-embed-all` and `backend-embed-all-compressed`
targets check this requirement before cleaning `backend/dist` or building Windows
artifacts; standalone Linux and Windows targets do not require the Darwin SDK.
Generic C/C++ `CFLAGS` and `LDFLAGS` are not reinterpreted as Go options; use the
Go and cgo variables above.
The container build uses `-trimpath` and `-ldflags=-w` by default (omitting
DWARF while keeping the ELF symbol table) and accepts `--build-arg GOFLAGS=...`
to override them (for example, `--build-arg GOFLAGS='-ldflags='` to retain
DWARF debugging information).

CI exercises native Make/npm entrypoints on Linux, macOS, and Windows. Desktop
packaging and a backend-only container build request
`GOFLAGS='-trimpath=false -ldflags=-compressdwarf=false'`; the artifact verifier
then checks the recorded flags and uncompressed DWARF entries in the resulting
backend binaries, including packaged desktop resources.

## Backend token protection

`HEADLAMP_BACKEND_TOKEN` enables a local trust boundary around protected backend
routes. The desktop app generates a random token for each launch and sends it to
its backend and renderer. Development commands such as `npm run backend:start`
set a predictable token for local use.

When `HEADLAMP_BACKEND_TOKEN` is unset or empty, backend-token enforcement is
disabled. This opt-in behavior preserves standalone development and test setups
that start the backend directly. Do not expose a non-in-cluster server with an
empty token: protected cluster, plugin, Helm, and proxy routes are then available
without this additional credential check.

When the variable is non-empty, clients must send the same value in the
`X-HEADLAMP_BACKEND-TOKEN` header. WebSocket clients use Headlamp's private
backend-token subprotocol instead. In-cluster mode does not use this desktop
token boundary and continues to rely on its configured authentication and
authorization mechanisms.

Only the desktop app and development builds give the browser UI this token. In
the UI that a standalone server serves, requests to protected routes return
`403`, so the UI cannot load clusters while the token is set.

## Multiplexed WebSocket ownership

Each `/wsMultiplexer` client socket owns its upstream subscriptions. Routing
`userId` values are not authenticated identities: a second socket using identical
cluster/path/user fields must establish its own upstream connection with its own
credentials. Its `CLOSE` messages and disconnect cannot stop another client's
subscription.

Watches (`watch=true` or `watch=1`) also include the exact original subscription
query in that ownership key. Different selectors or resource versions on the same
path are independent, and `CLOSE` targets only its own query. `STATUS`, data,
retry errors, and ACKs preserve the original query and userId even when an
upstream resume handshake uses a newer cursor. Explicit `reopen` replaces only
that exact watch subscription, never another query's connection.

Concurrent initial requests for the same client-owned route share one upstream
dial and its result. Other clients and routes dial independently. A waiting
request can cancel without cancelling the owner; `CLOSE` still invalidates the
reservation so a retired dial cannot install or remove a newer subscription.

An upstream connection retains the credential used for its handshake. Changing
credentials requires a new subscription/client connection; replacing a stored
token cannot reauthenticate an existing socket. Explicit unsafe service-account
mode still uses its configured service-account credential, with separate
subscriptions per client.

Finite stream completion closes the upstream socket and leaves the subscription
available to its client. Watches retain the main branch's exponential
backoff and resume from the last resource version successfully forwarded to the
client; expired watches ask the client to list again instead of resuming.
Routine upstream watch timeouts (close code 1000) and going-away closes (1001)
resume in the same way. An `ErrCloseSent` ping waits for the reader's close
classification; it does not stop the sole monitor. A pending explicit reopen
also leaves that monitor alive so a failed watch replacement can retry.
Non-watch streams, including exec and logs, never redial automatically after a
failed ping or reader exit. Only a new explicit `REQUEST` can reopen them.
`CLOSE` and client disconnect cancel a pending replacement.
Requests received during a replacement get a retry error. The multiplexer also
reports upstream write failures to the requesting client.

Opted-in list and single-object watch subscriptions recognize the
`subscription_reconnecting` error code. Open watch transports in the error state
return the same coded error during backoff even when no dial is currently reserved.
Once the pending replacement finishes, they explicitly send `REQUEST` with
`reopen: true` and their own query and original routing identity. This watch-only
operation checks the existing handshake credential before replacing the socket.
Both explicit replacements and heartbeat recovery resume from the last forwarded
resource version and seed the replacement's cursor, even before its first event.
Status and data keep the exact original query for routing. Multiplexed browser
watches share the opening cursor per cached query and pin it until a relist/refetch;
cache updates do not change their subscription identity. Normal object watches
open with an empty cursor rather than an object's possibly expired last-write
version. Once the watch is connected, a named GET reconciles an object that was
deleted before the handshake; this does not add LIST permissions to normal
GET/watch use. A shared event revision prevents successful reads from replacing
newer watch updates or restoring a deleted object. Accepting a changed GET
snapshot renews the watch generation, so a reconnect cannot replay older events
over it. Until that generation receives its first event, renewal preserves the
empty cursor instead of using an object's potentially compacted last-write
version. A named GET newly returning 404 retires the previous generation and
starts a fresh empty-cursor watch for recreation; repeated absence does not renew
it again. Remounting a cached deletion starts an empty-cursor watch and named GET,
not a collection LIST.
Renewed object-watch generations use a query-cache-owner-scoped multiplexer
session. The existing protocol routes frames by query, not stream generation, so
replacing callbacks on the same session cannot fence queued frames when the
cursor remains empty. Observers of the same owner/generation share that session;
other owners and healthy sibling sessions are unaffected. Retired sessions close
after their last observer leaves, and the owner's recovery budget survives
generation changes. Existing list and finite-stream callers retain their shared
multiplexer session and wire format.
Legacy watches resume from their latest observed cursor. Since browsers hide an
HTTP 410 handshake rejection as a generic socket failure, repeated failed legacy
handshakes trigger a fresh snapshot before reopening. Recovery is scoped to the
query-cache owner, not just the watch URL: lists with different cache keys, such
as different limits, cannot advance each other's shared transport cursor.
There are at most three snapshot recoveries per owner between successful socket
opens. Cursor changes and successful LIST responses do not reset this budget.
Exhaustion stops automatic recovery and reports an error; a successful open
resets it. Legacy transport errors remain visible with cached items until
readiness, even when LIST continues to succeed.
An explicit 410 suspends that list's watch and rejects retired callbacks until
a network snapshot succeeds. Failed snapshots leave it suspended with the error
visible; ordinary cache updates cannot resume it. Unsubscribing prevents pending
recovery from opening another socket, and paginated snapshots stay unwatched.
Reconciliation preserves unchanged per-entry sockets: recovery in one namespace
does not reopen healthy watches for other namespaces.
After a single-object watch expires, a name-filtered collection LIST supplies a
fresh snapshot and collection cursor: a named GET can keep returning an expired
object version. This recovery requires LIST permission, and failures are surfaced
through the query error. If a snapshot fails, the last successfully loaded object
remains visible with a warning in the details view; its expired watch stays
disabled until a snapshot succeeds. All observers adopt the fresh cursor,
including when the fetching observer unmounts. Deleted objects report 404 while
the watch remains active to observe recreation. Failed post-connect checks also
retain the last object with an error until reconciliation succeeds. Joining
seeded observers cannot overwrite the shared object or clear its error while a
post-connect check is pending or failed. Loaded CRD
pages, loaded custom-resource detail pages, and resolved environment values retain
usable resources alongside a warning instead of replacing them with a recovery
error. Custom-resource instance lists identify loaded snapshots from cluster
results, not the combined items array: an initial failed LIST can also return an
empty array. Successfully loaded empty snapshots remain usable during recovery;
initial failures remain blocking, and other pending lists retain their loader.
The outer definition LIST also keeps its loader while no snapshot exists, even
when aggregation returns an empty array; cached empty definitions remain visible
during their own refetches.
Transport-only failures do not change a successfully loaded object's `status`,
`isError`, or `isSuccess`; its `error` still exposes the live-update warning until
readiness returns. Actual read failures and authoritative deletions remain errors
and take precedence over transport warnings. Manually composed list views and
related-resource tables must forward `watchErrors` separately from fetch `errors`
to `ResourceListView`, `ResourceTable`, or `ClusterGroupErrorMessage`, including
when the last successful snapshot was empty.
New browser multiplexer sessions reconcile watches that have already applied
events before resubscribing, rather than replaying their pinned opening queries
into newer cached objects. This uses the same snapshot/error path on both v2
and legacy servers, without changing routing identities or the wire protocol.
Observers joining a route already waiting for reconciliation receive the same
snapshot-required notification. Upstream error statuses reach that route's error
listeners; connected status clears its warning through readiness.
The error's `retryReady` acknowledgement handles errors delivered after the
connected status or normal completion without retrying against a stale
pre-reconnect status. This retries only an outstanding rejected watch request.
Unsubscribed watches cancel the pending retry; generic and exec subscriptions do
not opt in.

Each client retains at most 64 unreserved completed subscriptions for explicit
reopening. Older completed entries are removed without affecting other clients
or reserved replacements. Retained entries still reject changed credentials;
an evicted route needs a fresh authenticated handshake. Retention indexes completed
entries per client and examines at most 65 entries when evicting, without scanning
active subscriptions or other clients. Successful replacements skip retention
entirely. Cleanup uses no additional timers or workers.

Client reads remain responsive while initial or replacement handshakes are
pending. `CLOSE` and disconnect invalidate the subscription and cancel the dial,
including a blocked HTTP upgrade; a canceled request cannot install a socket or
send its payload. Requests are processed by one bounded worker per client.
REQUEST queue exhaustion closes the client socket with a retry-later reason rather than
creating unbounded dial goroutines. Requests arriving during a pending dial are
not saved for automatic replay. CLOSE cancellation and transport cleanup are
immediate; their status notifications have a separate bounded queue, so they cannot
exhaust REQUEST capacity. Notifications are best effort and may be dropped when
that queue is full or the same route has already reopened.

Clients offer `headlamp.multiplexer.v2.k8s.io` before the original
`headlamp.multiplexer.k8s.io` protocol, alongside the existing private desktop
backend-token protocol when needed. The backend prefers v2 when offered and
continues to accept the original protocol or no selected protocol.
V2 advertises explicit ACK support. Independently of the selected protocol, the
backend honors every REQUEST carrying an optional `requestId` with a matching
`ACK` after the worker settles it, including a request canceled by `CLOSE`.
Parsed REQUESTs with missing routing fields receive ERROR followed by ACK without
executing upstream work.
This preserves older ACK-waiting clients that offer only the original protocol
or no protocol during rolling upgrades. ACK is flow-control credit, not an
upstream success result; requests without a `requestId` do not receive ACKs.
Only negotiated v2 enables browser request pacing and `requestId` fields. Legacy
connections send requests unpaced without request IDs or waiting for ACKs; STATUS,
ERROR, DATA, and COMPLETE are never processing credits. COMPLETE is a watch-batch
boundary, not subscription termination.
For v2, one per-socket 60-second missing-ACK deadline reports an explicit error
and closes the socket with private code 4000, triggering bounded watch-only
recovery and notifying finite-stream listeners. This does not create a timer
per subscription. The browser sends at most one unacknowledged
list-watch request per socket and keeps at most one queued request per active watch,
so distinct-subscription bursts do not exhaust the backend's 32-slot queue.
Concurrent socket opens share one promise rather than per-subscriber polling timers.
If a legacy burst nevertheless closes the socket with code 1013, the browser
reconnects and restores only opted-in active list watches with the same queries
and fresh handshake credentials. Automatic watch recovery is capped at three
attempts without ACK progress, including across snapshot-driven route changes;
failures are surfaced to subscription listeners. Original/no-protocol sessions
reset this budget after 60 seconds of healthy connected watch operation instead
of waiting for ACKs they never receive. An error or socket close cancels that
health window. Ordinary browser/backend socket closes also notify watch listeners
and trigger this bounded watch-only recovery without an explicit reconnect call.
The internal connection reset without a close event does not start recovery.
Generic/exec subscriptions are not automatically replayed by
recovery; interrupted finite operations receive an explicit error on ordinary
socket closes as well as overload and missing-ACK closes.

Multiplexer credentials use the same bounded chunk budget as login cookies
(up to 32 chunks of 3.8 KiB). Reverse proxies must
still allow the combined WebSocket `Cookie` request header for the number of
simultaneously authenticated clusters; deployments with smaller header limits
should reauthenticate before opening another cluster rather than increasing the
proxy limit.

Replacement reservations exclude upstream payload writes before the error status
is published. Status delivery never holds subscription lifecycle or global map
locks, so a stalled client cannot block other clients' lookups or cleanup.
Cleanup closes transports before sending statuses, and retiring transports are
detached before the replacement publishes its connected status.

A request queued during a heartbeat reservation gets an explicit retry even if
another client worker operation delays its processing until after installation.
A superseded watch reader retires its transport without closing the subscription,
so a failed replacement can retry with backoff from the last forwarded cursor.
Finite-stream completion, explicit close, disconnect, and watch expiry still
terminate their lifecycles as described above.

Protocol-level end-to-end tests use real client WebSockets, the production
multiplexer handler, and a local TLS upstream that rejects forged credentials:

```bash
cd backend
go test -race ./cmd -run 'Test(Multiplexer|Reconnect|MonitorConnection)' -count=20
```

These tests do not require a live Kubernetes cluster or enable multiplexing in
the frontend. Ordinary logs/terminal streams use their direct cluster endpoints.

## Service proxy content isolation

The Kubernetes service proxy follows `--enable-helm` by default. This keeps it
off on a default server and on in the desktop app, which enables Helm. Use
`--enable-service-proxy=true` or `--enable-service-proxy=false` to override
that default. The flag takes precedence over `HEADLAMP_CONFIG_ENABLE_SERVICE_PROXY`.
An empty environment variable is treated as unset, so the proxy follows Helm.
When disabled, service proxy requests return `404` instead of being forwarded
to the Kubernetes API. The external proxy is configured separately.

Service proxy responses set `Content-Security-Policy: sandbox` and
`X-Content-Type-Options: nosniff` to isolate service content from Headlamp's
origin. The cluster proxy (`/clusters/<cluster>/...`) applies the same
`Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`
headers to every response it forwards, replaces any upstream
`Content-Security-Policy` (and removes `Content-Security-Policy-Report-Only`),
and drops upstream `Set-Cookie` and `Clear-Site-Data` headers. This isolates
pages returned by service, pod, and node proxy subresources across all cluster
contexts. JSON, streaming, and WebSocket responses are unchanged; interactive
applications need a separate origin, such as a port-forward or an Ingress.

## Service proxy port selection

`GET /clusters/<cluster>/serviceproxy/<namespace>/<name>?request=<path>` reaches
the Service port named `https` when present, otherwise the port named `http`.
Add `servicePort=<name>` or `servicePort=<number>` to select another port
declared in the Service spec. The number is the Service `port`, not its
`targetPort`. Only TCP ports are considered, with an empty `protocol` meaning
TCP; a selector that matches no declared TCP port returns 404. The same 404 is
returned without a selector when the Service declares neither an `http` nor an
`https` port.

Port names keep their historical precedence: `https` is reached over HTTPS and
`http` is always plain HTTP, even on port 443. For any other port, a declared
`appProtocol` of `https` or `http` decides the scheme; without one the proxy
uses HTTPS when the port is numbered 443 and HTTP otherwise. A TLS endpoint on
another port therefore needs `appProtocol: https` to be reached over TLS.

The `servicePort` key is reserved at the outer query level. Encode `&` inside
`request` as `%26` so inner query parameters are proxied intact; otherwise they
are split off and ignored.

## Persistent cluster deletion

`removeKubeConfig=true` requires `--allow-kubeconfig-changes` and a registered
file-backed cluster. The backend uses its loaded file and original context key,
not client-supplied identifiers; configured external files and symlinks work.
Runtime imports and renames retain this origin.
Imports and deletions lock the same recorded path, including symlinks.
File updates precede in-memory removal, so failures keep the stored cluster.
Memory-only deletion does not require file-mutation permission.

## JSON request body limits

Cluster add and rename, node drain, token-setting, and kubeconfig-parsing
endpoints accept one JSON value with a maximum body size of 1 MiB, including
trailing whitespace. Larger bodies return `413 Request Entity Too Large`;
malformed JSON or additional JSON values return `400 Bad Request`.
Unknown fields remain accepted for compatibility.

The limit is local to these endpoints, not global middleware. Kubernetes
API proxy requests are unchanged and can still forward larger manifests.

## Node drain authentication

The frontend submits node drains and polls their status through
`/clusters/<cluster>/drain-node` and `/clusters/<cluster>/drain-node-status`.
These paths receive the existing cluster-scoped authentication cookie and OIDC
refresh middleware; the current drain uses the refreshed user credential.
Kubernetes RBAC and audit events therefore use the caller's identity.

In-cluster requests without a user credential are rejected unless the existing
unsafe service-account mode was explicitly enabled. Drain does not implicitly
fall back to the pod's service account or forward that credential to an external
context. Legacy unscoped routes remain available for existing callers, but
cookie-only browser clients should use the cluster-scoped routes.

## Helm release history

`GET /clusters/<cluster>/helm/release/history` requires non-empty `name` and
`namespace` query parameters. Missing or empty values return `400 Bad Request`
before Helm accesses the cluster. Valid requests retain the existing
`{"releases": [...]}` response and release-lookup error handling.

## Helm authentication

By default, for in-cluster, OIDC, and request-supplied dynamic connections, every Helm
route requires a Kubernetes Bearer token and verifies it with a
`SelfSubjectReview` (`authentication.k8s.io/v1`, falling back to `v1beta1`
only when `v1` isn't served) before doing anything else. Helm then runs with
only that token, and repository stores and action status are scoped to the
verified user and connection. Missing, malformed, or invalid credentials
return `401`, denied callers `403`, an unavailable identity API `503`, and
unsupported connection settings `400`. When dynamic clusters are enabled,
in-cluster deployments reject Helm requests for dynamic clusters, whether the
kubeconfig comes with the request or an earlier one. See
[Security](../installation/security.md#helm-repositories-and-authentication)
for the prerequisites and limits.

For an imported or API-added cluster, an HTTP request authenticated by the
desktop backend token can use inline kubeconfig credentials when no Kubernetes
Bearer token is supplied. The endpoint must still use HTTPS without embedded
credentials. Running outside a cluster alone does not enable this exception.

## Helm chart sources

Helm install (`POST /clusters/<cluster>/helm/release/install`) and
upgrade (`PUT /clusters/<cluster>/helm/releases/upgrade`) requests
accept only a `chart` of the form
`<repository>/<chart>`, where `<repository>` is a Helm repository in
the caller's repository store, registered through the repository routes.
Other values are rejected with `400`: `http(s)` and `oci://` URLs, absolute and
relative paths, and references that also exist as a path on the
backend's filesystem. This only checks the `chart` value in the request,
so a client cannot pass a chart URL or a local path. It does not limit
which repository URLs can be registered, or the chart URLs listed in a
repository's index; those are not covered by this check. Clients that
installed charts from a direct URL must add the repository first and
install from it.

## Kubernetes response cache

With `--cache-enabled`, users share resource responses within the same cluster
connection. Each GET still checks the caller's permissions through a Kubernetes
SelfSubjectAccessReview. Keys distinguish API versions, resources, namespaces,
names, query parameters and the `Accept` representation. For example,
`/api/v1/namespaces/team/pods/shared` and
`/api/v1/namespaces/team/secrets/shared` never share an entry.

A shared metadata list/watch invalidates each resource scope. It uses the
connection's credentials when available, or a requesting user's token for a
connection without stored credentials. Tokens are not saved to the context
store. Until the watch is synchronized, and whenever it disconnects, requests go
directly to Kubernetes. Authorization-check errors also bypass the cache.
Watch events and writes invalidate both existing responses and pending fills;
idle watches stop after ten minutes. Streaming, paginated, conditional, range,
impersonated and subresource requests bypass the response cache, as do requests
for a specific resource version or with `Cache-Control: no-cache`. Only successful
Kubernetes objects are stored, and never responses that set cookies, send
`Cache-Control: no-store` or vary on anything but `Accept` and `Accept-Encoding`.

## Port-forward authentication and ownership

Port-forwarding requires **Kubernetes 1.28+**: every create/list/get/stop/delete
request authenticates using `authentication.k8s.io/v1` SelfSubjectReview,
[stable since Kubernetes 1.28](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#self-subject-review).
The API server must permit the authenticated user to create self-subject reviews.
On older clusters, the unsupported v1 endpoint causes port-forward requests to
return HTTP 503 (Service Unavailable), rather than forwarding without verified
ownership. An unavailable review endpoint also fails closed; unverified JWT
claims or arbitrary nonempty bearer text are never trusted.

An Authorization bearer token takes precedence over the cluster cookie. Supplied
user tokens replace stored authentication methods for the request, so invalid
tokens cannot fall back to a configured certificate or token file. Static
kubeconfig credentials still work when no user token is supplied.
Cluster and effective API-proxy URLs containing credentials are rejected when a
request token is supplied: HTTP URL Basic authentication must not replace the caller's bearer
identity. Trusted configured URL credentials still work without a request token.
This check uses client-go's server normalization, including scheme-less
`user:password@host:port` credentials, while preserving valid `IP:port` servers.
When proxy authentication is enabled, its configured token header takes
precedence and is subject to the same Kubernetes identity verification.
Using `Authorization` itself as that proxy header is supported case-insensitively;
an existing Bearer prefix is normalized only once. An explicitly supplied empty
credential is rejected, never replaced by a cookie or stored identity. Static
contexts with names that cannot form cookie names can still use their configured
credentials when no Authorization header was supplied.
The outer cluster OIDC middleware validates supplied Authorization before
refresh: an expiring cookie cannot replace an invalid header or collapse multiple
headers into an accepted credential. Legitimate cookie-only refresh still works.

Sessions are scoped by the exact context key, effective API server or
gateway/TLS/proxy authority, and the Kubernetes-returned username and UID.
Another user cannot list, inspect,
stop, delete, or overwrite them by
supplying the same forwarding ID. Refreshed tokens for the same principal retain
access; a different UID does not. Public cluster names and response shapes remain
unchanged. Existing unowned cache entries are not adopted by the next caller.
The store is in memory; no persistent session migration is required.

Stateless requests resolve their supplied `KUBECONFIG` afresh and use that same
context snapshot for authentication and forward creation. A cached routing key
cannot supply another caller's credentials. `X-HEADLAMP-USER-ID` is a routing
label, not authentication. Requests addressing a cached internal context without
their own token or request kubeconfig cannot borrow its stored credentials.
Cached internal contexts and in-cluster request-supplied contexts cannot read backend-local CA
files, even with an independent request token. They must embed the CA data or
use default system trust. An embedded CA takes precedence over a filename
without reading it. Trusted server-configured contexts retain file-backed CAs.
In-cluster request-supplied kubeconfigs cannot read backend-local token/certificate/key
files or run exec/auth-provider credential plugins. These methods require an
independent request token that replaces the configured credentials; otherwise
the request is rejected before authentication. Embedded credentials remain
supported, and trusted server-configured kubeconfigs keep their existing
credential methods.
The same in-cluster restrictions apply to contexts registered through
`POST /cluster`, including after persistence reload. Stored dynamic uploads and
contexts without recorded provenance require a caller-supplied token in-cluster;
they cannot supply another uploader's embedded identity. File-backed CAs remain
restricted even with that token. Trust follows the recorded source, not the
internal routing flag.
Desktop/development uploads retain local exec/OIDC providers, token and
certificate/key files, and file-backed CAs after the backend-token middleware.
Configure a nonempty `HEADLAMP_BACKEND_TOKEN` to protect that local trust boundary.
OIDC contexts without stored credentials return HTTP 401 before provider lookup.
API-proxy settings are resolved before credentials are replaced and retained for
identity verification and forwarding. Gateway CA data and skip-verification
settings replace the API server's TLS trust; unused API-server CA files are not read.
Recreating a context with a different endpoint or TLS/proxy trust configuration
does not grant access to existing sessions even if that endpoint claims the same
username and UID. Restoring the original authority with valid credentials retains
access across context-cache expiry.
File-backed certificate authorities are read into the copied request context
before authentication. The effective CA bytes determine session ownership and
are reused for forward creation, without rereading the filename. Replacing a CA
file at the same path cannot inherit surviving sessions; unreadable or empty
configured CA files fail closed. Embedded CA data takes precedence over a file.

In-cluster service-account credentials are not used in place of a missing user
token unless unsafe service-account mode was explicitly enabled. That unsafe
mode deliberately shares the service-account identity, not individual user
ownership. Desktop backend-token protection remains an additional boundary.

Run the local HTTP end-to-end and ownership regressions without a Kubernetes cluster:

```bash
cd backend
go test -race ./pkg/portforward ./cmd -run 'TestPortForward(AuthenticatedOwnershipEndToEnd|AuthenticationFailsClosed|CreationKeepsOwnerScope|CookieOwnership|RoutesRejectForgedCredentials)$' -count=20
```

Header, Unicode-name, authority-replacement and stateless-cache regressions:

```bash
cd backend
go test -race ./pkg/portforward ./cmd -run '^TestPortForward(ProxyAuthorizationNormalization|RejectsEmptySuppliedCredentials|UnicodeStaticContext|ContextReplacementPinsAuthority|Stateless.*)$' -count=20
```

The fully wrapped refresh-order regression is
`go test -race ./cmd -run '^TestPortForwardValidatesAuthorizationBeforeRefresh$' -count=20`.

These tests use the production request handler and real HTTP/TLS connections to a
local mock of the Kubernetes authentication API. Session-control tests use
synthetic channels and do not establish live Kubernetes port-forwards.

CI also enables the live Minikube lifecycle test. With a running `minikube`
context and a Headlamp pod exposing its backend port in the `headlamp` namespace:

```bash
cd backend
HEADLAMP_RUN_INTEGRATION_TESTS=true go test -race ./pkg/portforward -run '^TestStartPortForward$' -count=1
```

This test creates a real forward and uses the authenticated request handler to
stop, list, inspect, and delete it. Cleanup also deletes the forward if a later
assertion fails; the test does not access owner-scoped cache records through
legacy unscoped keys.

## Telemetry

Headlamp's backend supports OpenTelemetry for distributed tracing and Prometheus metrics. See the [Telemetry guide](./telemetry.md) for configuration, local setup with Jaeger and Prometheus, and in-cluster deployment.

## Logging configuration

Headlamp’s backend supports configurable log levels to control verbosity.

Log level can be configured using either a flag or an environment variable:

- the log level: `--log-level` or env var `HEADLAMP_CONFIG_LOG_LEVEL`

Supported Values:

- `debug`
- `info` (default)
- `warn`
- `error`

> **Note:** Headlamp uses zerolog defaults.  
> Zerolog’s default log level is `info`, and Headlamp follows this behavior.

### Examples

Run with warning level:

```bash
./headlamp-server --log-level warn
```

## Lint

To lint the backend/ code.

```bash
npm run backend:lint
```

This command can fix some lint issues.

```bash
npm run backend:lint:fix
```

## Format

To format the backend code.

```bash
npm run backend:format
```

## Test

```bash
npm run backend:test
```

The development launcher's signal forwarding is tested by the app unit tests
(`app/electron/run-backend.test.ts`):

```bash
npm run app:test:unit
```

Test coverage with a html report in the browser.

```bash
npm run backend:coverage:html
```

To just print a simpler coverage report to the console.

```bash
npm run backend:coverage
```

## Memory profiling

Use representative kubeconfigs, clusters, and requests when comparing profiles. Run each
measurement several times and compare medians.

```bash
# GC activity and heap goals for a running development server.
GODEBUG=gctrace=1 npm run backend:start 2>gc.log

# Heap retained by a test or benchmark.
cd backend
go test -run TestName -memprofile=/tmp/heap.pprof ./pkg/package
go tool pprof -inuse_space /tmp/heap.pprof

# Total allocations, including objects that have already been collected.
go test -run '^$' -bench BenchmarkName -benchmem \
  -memprofile=/tmp/allocs.pprof ./pkg/package
go tool pprof -alloc_space /tmp/allocs.pprof

# Allocation/free events, GC pauses, and goroutine scheduling.
GODEBUG=traceallocfree=1 go test -run TestName -trace=/tmp/trace.out ./pkg/package
go tool trace /tmp/trace.out
```

On Unix, `GOTRACEBACK=all` followed by `kill -QUIT <pid>` prints all goroutine
stacks. This terminates the process, so only use it on a development instance.
Repeated dumps reveal goroutines whose count or blocked stacks keep growing.

In `pprof`, start with `top`, `top -cum`, `list <function>`, and `web`.
`inuse_space` identifies long-lived allocations; `alloc_space` identifies allocation
churn. Compare profiles with `go tool pprof -base before.pprof after.pprof`.
In traces and GC logs, look for a growing live heap after GC, frequent collections
with little heap reduction, and increasing goroutine counts. Map growth appears as
retained `runtime.mapassign` call paths and should be checked for missing bounds or
expiration.

### Ranked optimization opportunities

| Rank | Change                                                                     | Expected memory effect                                                             | Trade-off                                                       |
| ---- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1    | Share cache-invalidation watchers for equivalent cluster connections       | Avoids duplicated informer stores and goroutines for stateless users               | Requires careful authentication and watcher lifecycle isolation |
| 2    | Add byte and entry limits to the Kubernetes response cache                 | Prevents unbounded retained response growth and avoids caching oversized responses | Lower cache hit rate                                            |
| 3    | Cache only the Kubernetes authorization client instead of a full clientset | Removes unused typed clients from each token cache entry                           | Narrows the internal cache API                                  |
| 4    | Initialize proxy transports only when a context is first used              | Saves per-context TLS and transport state for unused contexts                      | Adds synchronization to the first request                       |
| 5    | Lower `GOGC` for the desktop backend                                       | About 2–4.5 MiB in measured idle/request workloads                                 | More frequent GC and modestly higher CPU use                    |

The desktop launcher defaults its bundled backend to `GOGC=25`, while preserving
an explicitly configured `GOGC`. In isolated measurements, `GOGC=50` reduced
median startup RSS from 82,384 KiB to 80,492 KiB. Lowering it to `GOGC=25`
saved another 2.1 MiB of private dirty memory after 20,000 `/config` requests,
with about 11% more backend CPU than `GOGC=50`.

`GOMEMLIMIT` is a soft runtime limit rather than a live-heap target. Set it to
roughly 85–90% of a container's memory limit, leaving room for the executable,
stacks, and non-Go allocations. Limits between 20 MiB and 64 MiB did not
consistently reduce the small desktop startup workload, so the app does not force
a fixed value. Re-profile under production load before setting either variable.

### Evaluated compiler and runtime options

The following medians are from three Linux amd64 runs of 20,000 local `/config`
requests with Go 1.26.5. Private dirty memory is reported instead of total RSS
because demand-paged executable mappings varied substantially with link layout.
These are directional results from a small workload.

| Runtime configuration          | Private dirty after requests | Backend CPU | Result                                                                                              |
| ------------------------------ | ---------------------------: | ----------: | --------------------------------------------------------------------------------------------------- |
| `GOGC=100`                     |                     17.2 MiB |      3.26 s | Go default and comparison baseline                                                                  |
| `GOGC=50`                      |                     14.8 MiB |      3.37 s | Saves 2.4 MiB over the Go default                                                                   |
| `GOGC=25`                      |                     12.7 MiB |      3.73 s | Current desktop default; saves another 2.1 MiB with about 11% more CPU than `GOGC=50`               |
| `GOGC=50 GOMEMLIMIT=64MiB`     |                     14.8 MiB |      3.43 s | No measurable saving in this workload                                                               |
| `GOGC=50 GODEBUG=disablethp=1` |                     11.7 MiB |      3.44 s | Linux-only saving on this host; not used because the compatibility setting is scheduled for removal |
| `GOGC=50 GOMAXPROCS=1`         |                     13.2 MiB |      2.32 s | Not used because serializing execution can hurt concurrent workloads                                |

Compiler experiments used the same workload with `GOGC=50`:

| Build option                 | Binary size | Private dirty | Backend CPU | Result                                                                               |
| ---------------------------- | ----------: | ------------: | ----------: | ------------------------------------------------------------------------------------ |
| Default                      |   114.4 MiB |      14.8 MiB |      3.37 s | Baseline                                                                             |
| `-trimpath -ldflags="-s -w"` |    81.4 MiB |      14.5 MiB |      3.38 s | Current backend build default; saves 28.8% on disk, but no meaningful runtime memory |
| `-gcflags=all=-l`            |   103.5 MiB |      12.8 MiB |      4.21 s | About 2 MiB less memory at roughly 25% more CPU; not selected                        |
| `GOAMD64=v3`                 |   114.4 MiB |      14.9 MiB |      3.41 s | No memory saving and reduces CPU compatibility                                       |
| `-buildmode=pie`             |   120.9 MiB |      19.1 MiB |      3.45 s | Increased private memory                                                             |
| `GOEXPERIMENT=greenteagc`    |   114.4 MiB |      14.7 MiB |      3.47 s | No meaningful saving in this workload                                                |

Go plugins are not a portable memory-saving mechanism for the backend. They are
unsupported on Windows, must match the main binary's toolchain and dependencies,
cannot be unloaded, and therefore retain their memory after first use. Splitting
optional features into helper processes would also add another Go runtime and IPC
complexity.

## Fuzz Testing

Some backend functions include fuzz tests using Go's native fuzzing support. For example, the `SanitizeClusterName` function in `backend/pkg/auth` has a fuzz test.

To run fuzz tests:

```bash
npm run backend:fuzz
```

This will run fuzz tests in the `backend/pkg/auth` package for 30 seconds. The fuzz corpus (interesting test cases discovered during fuzzing) is stored in `testdata/fuzz/` directories and committed to the repository for regression testing.

For more information about Go fuzzing, see the [official Go fuzzing documentation](https://go.dev/security/fuzz/).
