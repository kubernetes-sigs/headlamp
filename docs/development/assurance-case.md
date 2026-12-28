---
title: Security Assurance Case
sidebar_label: Assurance Case
---

This document is Headlamp's security assurance case, written for the OpenSSF
Best Practices
[`assurance_case`](https://www.bestpractices.dev/en/criteria/1#1.assurance_case)
criterion. It explains why we believe Headlamp meets its
[security requirements](../installation/security.md): it describes the threat
model and trust boundaries, and argues that secure design principles are
applied and common implementation weaknesses are countered.

It complements the [architecture](./architecture.md) document. Please keep it
up to date when making changes that affect authentication, authorization,
plugin loading, or how Headlamp communicates with clusters. It was last
reviewed against the code in December 2026, just after v0.47.0 (commit
`fe28ef0da`).

## Where the requirements come from

- **OpenSSF Best Practices:** the structure of this document
  ([`assurance_case`](https://www.bestpractices.dev/en/criteria/1#1.assurance_case)),
  the secure design principles
  ([`implement_secure_design`](https://www.bestpractices.dev/en/criteria/1#1.implement_secure_design)),
  and the static analysis, dependency monitoring, and release signing practices
  under [Verification activities](#verification-activities).
- **OWASP and MITRE:** the common weaknesses, from the
  [OWASP Top 10](https://owasp.org/www-project-top-ten/) and the
  [CWE Top 25](https://cwe.mitre.org/top25/).
- **Kubernetes:** authentication, RBAC, and admission control, which the API
  server enforces for every request Headlamp sends to it, and the processes
  that kubernetes-sigs projects follow, such as OWNERS-based code review and
  vulnerability handling by the Security Response Committee.
- **Headlamp:** the deployment requirements in the
  [security requirements](../installation/security.md), such as HTTPS for
  in-cluster deployments, a least-privilege service account, and installing
  only trusted plugins.

## System overview

Headlamp has three main parts (see [architecture](./architecture.md)):

- **Frontend**: a React single-page application that renders the UI and runs
  plugins.
- **Backend** (`headlamp-server`): a Go HTTP server that serves the frontend,
  proxies requests to Kubernetes API servers, and provides helper services
  (plugins, Helm, port forwarding, node drain, OIDC, cluster management and
  discovery, a Kubernetes service proxy, and an allowlisted external proxy).
- **Desktop app**: an Electron shell that starts the backend on `127.0.0.1`,
  reads machine-wide settings, manages plugins on disk, runs local commands for
  plugins, starts MCP servers that the user configures, and loads the frontend
  in a sandboxed window (or, with `--headless`, in the default browser).

Headlamp runs **in-cluster**, as a web service shared by many users; as a
**desktop app** for a single local user; or as a **standalone
`headlamp-server`** with a local kubeconfig. A standalone server listens on all
addresses by default, so set `-listen-addr=127.0.0.1` unless other machines need
to reach it. `HEADLAMP_BACKEND_TOKEN` also protects its API routes, but suits
only clients that send the token themselves: outside the desktop app, the
browser UI does not send it and is refused
([security requirements](../installation/security.md#deployment-modes-and-network-exposure)).

This document covers those three modes. The Docker Desktop extension is a
separate way to run the server and is not assessed here.

## Threat model

### Assets

1. Kubernetes credentials: kubeconfig files, bearer tokens, client
   certificates, OIDC ID, access, and refresh tokens and the OIDC client
   secret, and the in-cluster service account token.
2. Other secrets that Headlamp handles: Helm repository credentials, the
   desktop backend token, and secrets that plugins keep in secure storage.
3. Integrity and confidentiality of cluster resources and data (including
   Secrets) that the user can access.
4. Separation between users of a shared backend: sessions, cached responses,
   port-forwards, stateless dynamic clusters, and Helm repository stores.
5. Integrity of the code Headlamp runs: release artifacts, container images,
   and plugins.
6. The machine or pod that runs the backend, and the machine that runs the
   desktop app.
7. Availability of a shared backend for its users.

### Threat actors

- **Unauthenticated network attackers** who can reach a Headlamp server,
  in-cluster or standalone, or who try to intercept its traffic.
- **Authenticated users** who try to exceed their RBAC permissions, or to read
  or change other users' sessions and state on a shared backend.
- **Other users of the same machine**, who can connect to the desktop app's
  loopback ports.
- **Malicious websites** visited by a Headlamp user, which try to send
  requests to Headlamp from the browser (CSRF, DNS rebinding, cross-site
  WebSocket requests), especially to the desktop app's local backend, or which
  open `headlamp://` links.
- **Compromised plugin sources or downloads**, and plugins that try to get
  desktop capabilities they were not granted.
- **Malicious cluster content**, such as resource names, labels, annotations,
  or logs crafted to attack the UI (for example, with XSS), and web pages that
  workloads return through Headlamp's proxies.
- **Writers of cluster resources that configure Headlamp**: ClusterProfiles and
  Cluster API kubeconfig Secrets, which decide where users' OIDC tokens are
  sent, and cluster-defined settings.
- **Supply-chain attackers** who try to tamper with dependencies, the build,
  release artifacts, or content fetched at run time, such as Helm repositories,
  Artifact Hub metadata, and plugin archives.

### Main risks

These are the problems we consider most likely or most damaging, and what
remains once the controls below are in place:

- **Stolen or misused credentials.** Login tokens stay in `HttpOnly` cookies,
  and the API server authorizes every Kubernetes API request. A stolen token
  still works until its issuer expires or revokes it, and a server whose
  connections hold stored credentials lets anyone who can reach it use them,
  unless a backend token protects it.
- **Hostile cluster content.** Headlamp's views show cluster data as text, and
  pages from workloads are sandboxed. That content can still mislead the people
  who read it.
- **Malicious or compromised plugins.** Checksums and desktop approvals limit
  how plugins arrive and what they can start, but a running plugin has the same
  access to Headlamp as the user. Installing only trusted plugins is the main
  defense.
- **Crossing between users of a shared backend.** Per-user state is tied to a
  verified identity. Options that make users share an identity remove that
  separation.
- **Using the backend to reach internal networks.** The backend connects to
  places that users and administrators choose, such as clusters, Helm
  repositories, and proxy targets, so restrict its outbound network access to
  what it needs.
- **Tampered releases or dependencies.** Releases are signed, which protects
  only users who verify them.

### Out of scope

- An attacker who already controls the user's operating-system account, or the
  node or pod running Headlamp.
- A compromised Kubernetes API server, API proxy, or OIDC provider that the
  operator or user chose to trust. The frontend still renders their API
  responses as untrusted data.
- Administrators or users who knowingly install malicious plugins or load
  kubeconfigs from untrusted sources, who turn off protections that the
  [security requirements](../installation/security.md) ask to keep (for
  example TLS verification, or `-proxy-auth` without a proxy that strips
  identity headers), or who use `-unsafe-use-service-account-token` or
  development options such as `-dev` in shared deployments.
- Other applications deployed on the same site as Headlamp, which browsers do
  not treat as cross-site. Content that Headlamp itself proxies from a cluster
  is in scope.

## Trust boundaries

| #   | Boundary                                                          | Requirement source    | Untrusted side                                                        | Controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ----------------------------------------------------------------- | --------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Browser ↔ in-cluster or standalone backend                        | Headlamp, Kubernetes  | Network, cross-site pages, other users                                | HTTPS, which administrators must set up for in-cluster deployments because the backend does not enforce it ([TLS](../installation/in-cluster/tls.md)). Per-cluster `HttpOnly`, `SameSite=Strict` auth cookies, `Secure` over HTTPS (including `X-Forwarded-Proto: https`), which the browser drops `-session-ttl` after they were last set; the token itself stays valid until its issuer expires or revokes it. The API server validates the user's token. Connections with their own stored credentials, such as a standalone server's local kubeconfig, need no user token, so restrict who can reach that server. `/wsMultiplexer` validates `Origin` on WebSocket upgrades. No CORS outside development mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2   | Desktop renderer ↔ local backend                                  | Headlamp              | Other users and processes on the machine, websites                    | The desktop app starts the backend on `127.0.0.1` with a per-launch random `HEADLAMP_BACKEND_TOKEN`, compared in constant time, protecting cluster, Helm, and proxy routes and plugin deletion, plus a `Host` header check on loopback addresses against DNS rebinding ([backend token protection](./backend.md#backend-token-protection)). Forwarded ports listen on loopback, as with `kubectl port-forward`. A standalone server gets the `Host` check only when it listens on a loopback address, and the token check only when `HEADLAMP_BACKEND_TOKEN` is set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 3   | Backend ↔ Kubernetes API servers, API proxies, and OIDC providers | Kubernetes, Headlamp  | Network, and endpoints named in kubeconfigs or discovered clusters    | TLS with certificate verification for `https://` endpoints, unless a connection or server flag turns it off; `http://` endpoints have no TLS. The API server authenticates the forwarded credential and enforces RBAC and admission. Headlamp removes its own cookies and internal headers before forwarding. It also checks the caller with a `SelfSubjectAccessReview` before serving cached responses, and with a `SelfSubjectReview` for port-forwards, shared dynamic-cluster ownership, and Helm on shared backends. OIDC logins verify the provider's ID token (with `-oidc-use-access-token`, the access token instead if it is a JWT)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 4   | Backend ↔ kubeconfig contents                                     | Headlamp, OWASP / CWE | Kubeconfig files and browser-supplied stateless kubeconfigs           | Operator-supplied and desktop kubeconfigs are trusted configuration; load them only from trusted sources. Headlamp keeps the kubeconfig file it manages separate from operator files: it rejects an operator path that is, or links to, the managed file, and it replaces files atomically under a lock, keeping their owner and permissions ([persistence paths](../installation/security.md#authentication-and-rbac)). In shared in-cluster deployments with `-enable-dynamic-clusters`, requests that change the cluster list for everyone return `403`, and kubeconfigs that the browser supplies may contain only inline credentials (no host file paths, `exec` plugins, or OIDC providers), need a login that a trusted cluster validates with a `SelfSubjectReview`, and may reach only public addresses on ports 443 and 6443 unless an administrator allows more. A user's Headlamp login is sent to such a cluster only if it is the same API server that validated the login ([security requirements](../installation/security.md#authentication-and-rbac))                                                                                                                          |
| 5   | Backend ↔ cluster discovery sources                               | Kubernetes, Headlamp  | Writers of ClusterProfiles and Cluster API kubeconfig Secrets         | Off by default. Discovered clusters must have an HTTPS API server address, and Headlamp drops the user credentials stored with them, so each user signs in with their own OIDC token. A Cluster API kubeconfig Secret must match the current Cluster before its connection appears, and a ClusterProfile or Cluster that is deleted and created again gets a new connection that users sign in to again. Writers still choose where those tokens go, including the proxy and TLS settings, so restrict who can write these resources ([Cluster Inventory](./cluster-inventory.md), [Cluster API discovery](./cluster-api-discovery.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 6   | Backend ↔ remote content                                          | Headlamp, OWASP / CWE | Helm repositories and charts, `-proxy-urls` targets, cluster Services | `headlamp-server` turns Helm and the Kubernetes service proxy off and leaves `-proxy-urls` unset by default; the desktop app enables Helm, and with it the service proxy, and allows `https://artifacthub.io/*`. Helm verifies callers as described in [caller verification](../installation/security.md#caller-verification), keeps a separate repository store for each verified user and connection, rejects dynamic clusters in-cluster, and limits failed index fetches and concurrent chart downloads ([limits](../installation/security.md#limits)). Register only trusted HTTPS repositories, keep their TLS verification on, and review charts before installing them. The external proxy reaches only URLs that match `-proxy-urls`, including after redirects, and does not forward the user's Kubernetes token or cookies. The service proxy sends only `GET` requests, without the user's credentials, to Services that the request's credentials can read                                                                                                                                                                                                                          |
| 7   | Headlamp's browser origin ↔ proxied cluster content               | OWASP / CWE           | Pages and headers returned by workloads and API servers               | Every response that the cluster proxy forwards, including from service, pod, and node proxies, gets `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff` and loses any upstream `Set-Cookie` and `Clear-Site-Data`, so a workload's page cannot run scripts as Headlamp or set its cookies. The Kubernetes service proxy applies the same sandbox ([details](./backend.md#service-proxy-content-isolation))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 8   | Frontend UI ↔ cluster data                                        | OWASP / CWE           | Resource content created by other users                               | Headlamp's own views show cluster data as text: React escapes rendered output, and the YAML editor and log viewer render text, not HTML. Links built from resource values, such as Ingress hosts and `a8r.io/*` annotations, use only `http` or `https`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 9   | Plugin code ↔ Headlamp                                            | Headlamp              | Plugin code                                                           | None at run time: plugins, including bundled ones, run in the UI's JavaScript context with the user's session and the same access to the backend and desktop APIs (including configured desktop MCP tools) as the UI. A plugin can also register a [hook](./plugins/functionality/index.md#cluster-pre-open-hooks) that delays or stops the opening of a cluster. Install or mount only trusted plugins; in-cluster, administrators install plugins and they run for every user, and plugin reloading (`-watch-plugins-changes`) is off by default ([security requirements](../installation/security.md#plugins-and-release-verification))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 10  | Plugin sources ↔ desktop installer and capabilities               | Headlamp, OpenSSF     | Artifact Hub metadata, archive hosts, plugin requests                 | Installing a plugin from Artifact Hub needs the user's confirmation in a native dialog; updating an installed plugin does not ask again. Archives are checked against the SHA-256 checksum in their Artifact Hub metadata. Commands requested through the [capability API](./plugins/command-capabilities.md) need a product-manifest grant and the user's consent, unless the manifest pre-approves them for a shipped or development plugin. An older route for a few first-party plugin commands, such as minikube's, needs the user's consent but no grant. Optional [GitHub browser OAuth](./plugins/command-capabilities.md#private-github-oauth) needs a grant, is limited to shipped and development plugins, and uses a single-use `state` and S256 PKCE. Cluster registration needs a granted [provider](./plugins/cluster-registration-providers.md). Plugin [secure storage](./plugins/functionality/index.md#secure-storage) is encrypted with the operating system's key store and fails if there is none. Configured desktop MCP servers share the renderer's trust boundary without per-call approval prompts. These controls grant capabilities; they don't sandbox plugin code |
| 11  | Plugin requests ↔ managed cluster proxy                           | Headlamp              | Proxy targets requested by the renderer                               | Used only by builds that bundle the AKS Desktop plugin; standard Headlamp builds do not include it. Headlamp passes the start function only to that plugin, and the main process checks the calling page and a random secret before it runs one fixed command, `az connectedk8s proxy`, with validated arguments. It needs no manifest grant or user consent and, like the other desktop controls, does not sandbox plugin code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 12  | Administrator settings ↔ users                                    | Headlamp              | User preferences, and writers of cluster-defined settings             | Not a security boundary. [Administrator settings](../installation/admin-settings.md) (preview) set UI, plugin, and some backend defaults, and can lock or hide settings in the UI. They don't restrict what a user can do; the API server decides that. The backend refuses to start if the configured settings file is missing or isn't a JSON object. Settings reach the browser, so they must not contain secrets. Settings read from cluster ConfigMaps and Secrets are off by default; if you turn them on, restrict who can write those objects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 13  | Desktop main process ↔ renderer                                   | Headlamp, OWASP / CWE | Web content in the renderer                                           | `sandbox`, `contextIsolation`, no `nodeIntegration`, and a restricted preload API. Privileged IPC handlers check the sender or a random secret. Headlamp passes only `http(s)` links to the system browser, and `headlamp://` links only open app routes or registered sign-in callbacks. Plugins share the renderer, so these controls don't separate plugin code from the UI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 14  | Project ↔ users (supply chain)                                    | OpenSSF, OWASP / CWE  | Distribution channels                                                 | Lock files pin the Go and npm dependencies of built Headlamp artifacts (optional runtime features such as the Helm chart's opt-in plugin manager fetch packages at runtime), and GitHub Actions and Dockerfile base images are pinned by commit SHA or digest. Release checksums, container images, and Helm charts are signed with Sigstore, desktop apps and Helm charts have SLSA provenance, and the macOS app is signed and notarized ([Verifying Releases](../installation/verify-releases.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Features document their own security behavior in more detail: the
[security requirements](../installation/security.md), the
[backend](./backend.md),
[desktop app configuration](./app.md#github-browser-authentication), the
[desktop command and OAuth policy](./plugins/command-capabilities.md#security-considerations),
[cluster registration providers](./plugins/cluster-registration-providers.md#security-requirements),
[Cluster Inventory](./cluster-inventory.md) and
[Cluster API discovery](./cluster-api-discovery.md), the
[OIDC API proxy](../installation/in-cluster/oidc-api-proxy.md#security-considerations),
the [identity-aware proxy](../installation/in-cluster/identity-aware-proxy.md),
and [administrator settings](../installation/admin-settings.md).
When a change adds or moves a trust boundary, update this page and link the
feature's own threat model.

## Secure design principles

These are the [Saltzer and Schroeder](https://web.mit.edu/Saltzer/www/publications/protection/)
principles, plus the limited attack surface and input validation principles
that the OpenSSF `implement_secure_design` criterion adds, and how Headlamp
applies them:

- **Economy of mechanism.** For Kubernetes API requests, the backend is a proxy
  that forwards the user's credentials and leaves authorization to the API
  server. Its own checks focus on which hosts it may connect to, and on
  ownership and limits for helper state, such as port-forwards, WebSocket
  subscriptions, stateless dynamic connections, and Helm repository stores. This
  keeps Kubernetes authorization decisions out of Headlamp's own code.
- **Fail-safe defaults.** Risky options are off by default in `headlamp-server`
  and in-cluster deployments: Helm operations, the Kubernetes service proxy
  (which follows the Helm setting), dynamic clusters, kubeconfig changes,
  signing users in with the pod's service account token, and skipping TLS
  verification. A standalone server's listen address is the exception, as the
  [system overview](#system-overview) explains. The desktop app enables Helm,
  the service proxy, dynamic clusters, and kubeconfig changes on its local
  backend, which is protected by `HEADLAMP_BACKEND_TOKEN`. In the UI, actions
  gated by a permission check are hidden when the check is denied or fails.
- **Complete mediation.** The API server authorizes every Kubernetes API
  request: Headlamp forwards it with the user's credentials, or with the
  connection's own stored credentials if it has any. With `-cache-enabled`,
  Headlamp answers from its cache only after a SelfSubjectAccessReview for the
  caller, and reuses that result for up to 30 seconds. UI permission checks are
  only for convenience and are never relied on for enforcement.
- **Open design.** Headlamp is fully open source, and its security relies on
  standard, published mechanisms (Kubernetes RBAC, OIDC, TLS), not on
  secrecy of the design.
- **Separation of privilege.** External contributors cannot merge their own
  changes; a maintainer or reviewer listed in
  [OWNERS_ALIASES](https://github.com/kubernetes-sigs/headlamp/blob/main/OWNERS_ALIASES)
  does. Publishing an app release needs both a maintainer's signed tag that
  GitHub verifies and artifacts whose signature and provenance come from the
  project's workflows. On the desktop, a plugin that uses the
  [command or GitHub OAuth capability API](./plugins/command-capabilities.md)
  must be installed from an eligible inventory and granted the capability in the
  product manifest, and commands also need the user's consent unless the
  manifest pre-approves them. These grants control those APIs only: plugin code
  itself runs with the UI's privileges.
- **Least privilege.** In-cluster users act with their own Kubernetes
  credentials. Fresh installs of the Helm chart do not create a
  `ClusterRoleBinding` by default; upgrades preserve an existing chart-managed
  binding until the administrator explicitly migrates or disables it
  ([security requirements](../installation/security.md#authentication-and-rbac)).
  The container runs as a non-root user. The Helm chart's defaults and the
  sample `kubernetes-headlamp.yaml` manifest also use a read-only root
  filesystem with a writable `/tmp`, drop all Linux capabilities, block
  privilege escalation, and use the `RuntimeDefault` seccomp profile. The
  Electron renderer runs sandboxed without Node.js access.
- **Least common mechanism.** In-cluster sessions are per user and per cluster
  (separate cookies per cluster), Helm repository stores, port-forwards, and
  in-cluster stateless dynamic connections are scoped per verified user, and
  each multiplexed WebSocket client owns its own upstream subscriptions. With
  `-cache-enabled`, users of a connection share cached responses, each read
  behind the caller's own access check. Users share one identity for cluster
  requests only if the administrator configures one, with
  `-unsafe-use-service-account-token` or a mounted kubeconfig that contains
  credentials. With `-enable-namespace-discovery`, the pod's service account
  lists namespace names, and each user sees only those that their own token can
  access.
- **Psychological acceptability.** The UI checks permissions before showing most
  actions and hides those that the user is not allowed to take. Risky backend
  features are off by default in `headlamp-server` and in-cluster deployments,
  and insecure options are clearly named (for example `-insecure-ssl` and
  `-unsafe-use-service-account-token`). Production in-cluster deployments still
  need HTTPS and a least-privilege service account, as the
  [security requirements](../installation/security.md) describe.
- **Limited attack surface.** Optional backend features stay off unless they
  are enabled, and the desktop app's backend serves its API only on `127.0.0.1`.
  Port forwards and, in builds with the AKS Desktop plugin, the managed cluster
  proxy open further local ports while they run.
- **Input validation with allowlists.** Headlamp checks the inputs it handles
  itself against allowlists, as the improper input validation row below
  describes, and leaves validation of Kubernetes objects to the API server.

## Countering common implementation weaknesses

The table below maps the [OWASP Top 10](https://owasp.org/www-project-top-ten/)
and [CWE Top 25](https://cwe.mitre.org/top25/) weaknesses that are relevant to
Headlamp to how they are countered.

| Weakness                                                            | How it is countered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Memory safety errors (CWE-787, CWE-125, CWE-416)                    | The backend is written in Go and the frontend and desktop app in TypeScript, all memory-safe languages. The only C in Headlamp's own code is two short functions in the macOS backend that read and restore a kubeconfig's access control list (`backend/pkg/kubeconfig/file_acl_darwin.go`). Go's `unsafe` package is used only there and in the Windows code that replaces kubeconfig files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Cross-site scripting (CWE-79)                                       | In the frontend, React escapes rendered text, and production frontend code does not use `dangerouslySetInnerHTML`. Headlamp's own frontend code renders raw HTML only for Headlamp's release notes, filtered by `rehype-sanitize`, and shows cluster data as text. Pages that workloads return through Headlamp's proxies are sandboxed. Plugins, including bundled ones, are separate, trusted code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Cross-site request forgery (CWE-352)                                | Auth cookies are `SameSite=Strict`, so cross-site requests do not carry a user's login, and `/wsMultiplexer` verifies the `Origin` header on WebSocket upgrades. The desktop app rewrites its local backend's cookies to `SameSite=None; Secure` for its `file://` frontend, so it relies on the secret backend token, which cross-site pages do not know, and on the `Host` check. A standalone server gets the backend token check only when `HEADLAMP_BACKEND_TOKEN` is set. CORS is only enabled in development mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Injection, OS command injection (CWE-77, CWE-78, CWE-89)            | There is no SQL database, and container exec uses the Kubernetes exec API, not a local shell. Desktop plugin commands start from argument arrays with `shell: false` and need the approvals described under trust boundaries; the managed cluster proxy runs one fixed command with validated arguments. On Windows, `.cmd` launchers run through `cmd.exe` with escaped or validated arguments. In shared in-cluster deployments, browser-supplied stateless kubeconfigs cannot use `exec` plugins or host credential files; operator and desktop kubeconfigs are trusted configuration, so use only kubeconfigs from trusted sources                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Path traversal (CWE-22)                                             | Paths to frontend files are checked and then opened through Go's `os.Root`, so neither `..` nor a symlink can leave the static directory (`backend/pkg/spa/pathSafety.go`). Plugin deletions check `filepath.IsLocal` component containment and Windows dot/space aliases (`backend/pkg/plugins/plugins.go`). Helm repository names cannot contain path separators or `..`, and chart references cannot be paths or URLs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Missing authentication or authorization (CWE-306, CWE-862, CWE-863) | The Kubernetes API server authorizes every Kubernetes API request. When a connection has stored credentials, requests without a user token use them, so restrict who can reach the server. Unless `-unsafe-use-service-account-token` is set, Helm verifies the caller's bearer token with a `SelfSubjectReview` in-cluster, on OIDC connections that store no credentials, and on request-supplied connections. The desktop app can instead use the credentials in an imported kubeconfig when the request carries its backend token ([details](../installation/security.md#caller-verification)). In shared in-cluster deployments with `-enable-dynamic-clusters`, requests that change the cluster list return `403`, stateless kubeconfigs require a login that a trusted cluster validates, and Helm rejects dynamic clusters ([security requirements](../installation/security.md#deployment-modes-and-network-exposure)). Outside in-cluster mode, `HEADLAMP_BACKEND_TOKEN` protects local cluster, Helm, proxy, and plugin-deletion routes when configured                                                                                                              |
| Improper input validation (CWE-20)                                  | The cluster add and rename, node drain, set-token, kubeconfig-parsing, and port-forward JSON endpoints limit body size and reject malformed or extra JSON values; unknown fields are accepted for compatibility ([details](./backend.md#json-request-body-limits)). Port-forward requests must use DNS-1123 names and valid ports, Helm accepts only `http`/`https` repository URLs and `<repository>/<chart>` from registered repositories, and Backstage `postMessage` is accepted only from configured HTTP(S) origins. The API server validates Kubernetes objects against their schemas and admission policies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Uncontrolled resource consumption (CWE-400, CWE-770)                | Headlamp limits request bodies on the JSON endpoints named above, the number of stateless connections per user, and, for Helm, repository index sizes, failed index fetches, and concurrent chart downloads ([limits](../installation/security.md#limits)). Set CPU and memory limits and ingress rate limits in the deployment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Server-side request forgery (CWE-918)                               | Besides the endpoints that administrators configure (clusters, API proxies, OIDC providers, and a trace collector), the backend connects to URLs that match `-proxy-urls` (redirects are checked too), to Helm repositories that users register and the chart URLs they list, and, when the Kubernetes service proxy is on, to Services that the request's credentials can read. Use only trusted clusters, proxy targets, and HTTPS repositories, and restrict the backend's outbound traffic at the deployment level. In shared in-cluster deployments, stateless dynamic clusters may use only public unicast addresses on ports 443 and 6443, unless an administrator allows more with `-dynamic-cluster-allowed-networks` and `-dynamic-cluster-allowed-ports`. For these clusters, loopback, private, and link-local addresses are blocked by default and cloud metadata addresses always, including when embedded in an IPv6 address; the check covers the resolved address and redirects, and Headlamp connects to the address it checked, so DNS rebinding cannot change the target ([details](../installation/security.md#external-proxies-helm-and-iframe-embedding)) |
| Exposure of sensitive information (CWE-200)                         | By default, login tokens are kept in `HttpOnly` cookies that page scripts cannot read. Same-origin scripts, including plugins, can read client-held credentials: kubeconfigs of stateless clusters (IndexedDB), the Backstage token (`localStorage`), the desktop backend token, and the desktop app's MCP server settings. `/me` responses are sent with `Cache-Control: no-store`. Metrics and traces are off by default in `headlamp-server`, but the sample `kubernetes-headlamp.yaml` manifest turns them on, so restrict who can read `/metrics` and where traces are sent ([telemetry](./telemetry.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Improper certificate validation (CWE-295)                           | For `https://` connections to API servers, API proxies, OIDC providers, and proxied URLs, certificate verification is on by default, and turning it off requires an explicit option                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Timing side channels on secrets (CWE-208)                           | When a backend token is configured (outside in-cluster mode), it is compared with `crypto/subtle.ConstantTimeCompare`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Software supply chain failures (OWASP A03:2025)                     | Lock files pin the Go and npm dependencies of built Headlamp artifacts, and GitHub Actions and Dockerfile base images are pinned by commit SHA or digest; optional runtime features such as the Helm chart's opt-in plugin manager fetch packages at runtime. Dependabot alerts cover Go and npm dependencies, and Dependabot proposes weekly updates for Go modules, GitHub Actions, and the base images in the root Dockerfiles. Maintainers also run `npm audit fix` periodically and can run `govulncheck` through `releaser security-check`. OpenSSF Scorecard monitors the repository                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Software or data integrity failures (OWASP A08:2025)                | Release checksums, container images, and Helm charts are signed with Sigstore, and desktop apps and charts have SLSA provenance ([Verifying Releases](../installation/verify-releases.md)). The release workflow for the plugin SDK and `pluginctl` does both for the packages it prepares; older package releases have neither. The macOS app is signed and notarized; Windows installers are not code-signed, so verify them with the signed checksums. Plugin archives from Artifact Hub are checked against the SHA-256 checksum in their Artifact Hub metadata, which detects a modified download but not a malicious publisher                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Verification activities

- **Code review.** Changes land through pull requests, which maintainers and
  reviewers listed in
  [OWNERS_ALIASES](https://github.com/kubernetes-sigs/headlamp/blob/main/OWNERS_ALIASES)
  merge. By project policy, they review external contributions first.
- **Static analysis.** Pull requests that change the backend run
  `golangci-lint`, including `gosec`. Pull requests that change the frontend,
  the desktop app, or plugins run ESLint on the frontend, the desktop app, and
  the plugin SDK. The desktop workflow type-checks `app/electron` with `tsc`,
  and the docs build type-checks the frontend source. Semgrep's high-confidence
  security rules run on pull requests to `main`, on pushes to `main`, and
  weekly, and CodeQL scans Go, JavaScript and TypeScript, and the workflows on
  `main`.
- **Testing.** CI workflows are path-filtered, so a pull request runs the unit,
  Storybook snapshot, and integration tests, and selected end-to-end tests, of
  the components it changes. They include negative tests, which check that
  Headlamp refuses missing or invalid credentials, access to another user's
  port-forwards and Helm repositories, disallowed network destinations, unsafe
  kubeconfigs, and path traversal. See the
  [testing guidance](../contributing.md#testing).
- **Fuzzing.** Backend CI runs the backend fuzz targets briefly with
  `npm run backend:fuzz` (see [fuzz testing](./backend.md#fuzz-testing)).
- **Release verification.** The release workflow publishes an app release only
  if GitHub verifies its tag's signature, its checksum signature verifies, and
  its SLSA provenance matches the tagged commit. The container's `latest` tag
  moves only after the image signature verifies, and charts are published to the
  Helm repository only after their signature and provenance verify.
- **Supply-chain checks.** [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/kubernetes-sigs/headlamp)
  runs daily and on pushes to `main`. Dependabot alerts on vulnerable Go and npm
  dependencies and opens security updates when it can resolve them. Maintainers
  can also run `releaser security-check` to check the Go backend with
  `govulncheck` and lint Dockerfiles with `hadolint` (unavailable tools are
  skipped with a warning).
- **Vulnerability response.** Reports are handled privately through the
  Kubernetes Security Response Committee process described in
  [SECURITY.md](https://github.com/kubernetes-sigs/headlamp/blob/main/SECURITY.md).
