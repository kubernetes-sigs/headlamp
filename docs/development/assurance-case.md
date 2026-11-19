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
reviewed against the code in December 2026.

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
  (plugins, Helm, port forwarding, OIDC, cluster management and discovery, and
  an allowlisted external proxy).
- **Desktop app**: an Electron shell that starts the backend on `127.0.0.1`,
  manages plugins on disk, runs local commands for plugins, starts MCP servers
  that the user configures, and loads the frontend in a sandboxed window.

Headlamp runs **in-cluster**, as a web service shared by many users; as a
**desktop app** for a single local user; or as a **standalone
`headlamp-server`** with a local kubeconfig. Standalone servers do not set
`HEADLAMP_BACKEND_TOKEN` or bind to loopback automatically, so configure
`-listen-addr=127.0.0.1` and `HEADLAMP_BACKEND_TOKEN` when local isolation is
needed
([security requirements](../installation/security.md#deployment-modes-and-network-exposure)).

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
  or logs crafted to attack the UI (for example, with XSS).
- **Writers of cluster discovery resources**, such as ClusterProfiles and
  Cluster API kubeconfig Secrets, who choose where users' OIDC tokens are sent.
- **Supply-chain attackers** who try to tamper with dependencies, the build,
  release artifacts, or content fetched at run time, such as Helm repositories,
  Artifact Hub metadata, and plugin archives.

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
- Other applications on the same site as Headlamp, which browsers do not treat
  as cross-site.

## Trust boundaries

| #   | Boundary                                                          | Requirement source    | Untrusted side                                                     | Controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ----------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Browser ↔ in-cluster or standalone backend                        | Headlamp, Kubernetes  | Network, cross-site pages, other users                             | HTTPS, required for in-cluster deployments ([TLS](../installation/in-cluster/tls.md)). Per-cluster `HttpOnly`, `SameSite=Strict` auth cookies, `Secure` over HTTPS (including `X-Forwarded-Proto: https`), which the browser drops after `-session-ttl`; the token itself stays valid until its issuer expires or revokes it. The API server validates each user's own token. `/wsMultiplexer` validates `Origin` on WebSocket upgrades. No CORS outside development mode                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2   | Desktop renderer ↔ local backend                                  | Headlamp              | Other users and processes on the machine, websites                 | The desktop app starts the backend on `127.0.0.1` with a per-launch random `HEADLAMP_BACKEND_TOKEN`, compared in constant time, protecting cluster, Helm, and proxy routes and plugin deletion, plus a `Host` header check on loopback addresses against DNS rebinding ([backend token protection](./backend.md#backend-token-protection)). Forwarded ports listen on loopback, as with `kubectl port-forward`. Standalone deployments that omit `HEADLAMP_BACKEND_TOKEN` or bind outside loopback do not get these desktop protections                                                                                                                                                                                                                                                                                                                                                                                             |
| 3   | Backend ↔ Kubernetes API servers, API proxies, and OIDC providers | Kubernetes, Headlamp  | Network, and endpoints named in kubeconfigs or discovered clusters | TLS with certificate verification unless a connection turns it off. The API server authenticates the forwarded credential and enforces RBAC and admission. Headlamp also checks the caller with a `SelfSubjectAccessReview` before serving cached responses, and with a `SelfSubjectReview` for port-forwards, shared dynamic-cluster ownership, and Helm on shared backends. OIDC logins verify the provider's ID token                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 4   | Backend ↔ kubeconfig contents                                     | Headlamp, OWASP / CWE | Kubeconfig files and browser-supplied stateless kubeconfigs        | Operator-loaded and desktop kubeconfigs are trusted backend configuration; load them only from trusted sources. In shared in-cluster deployments with `-enable-dynamic-clusters`, global cluster mutations (`POST`/`DELETE`/`PUT /cluster`) return `403`, and browser-supplied stateless kubeconfigs must use inline credentials only (rejecting host file paths, `exec` plugins, and OIDC providers), require a trusted-cluster `SelfSubjectReview` login and HMAC-signed owner session, are constrained by the destination network policy (public unicast ports 443 and 6443 by default, blocking loopback, private, link-local, metadata, and IPv4-embedded IPv6 addresses), and return `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`, and stripped `Set-Cookie`/`Clear-Site-Data` headers ([security requirements](../installation/security.md#authentication-and-rbac))                                |
| 5   | Backend ↔ cluster discovery sources                               | Kubernetes, Headlamp  | Writers of ClusterProfiles and Cluster API kubeconfig Secrets      | Off by default. Discovery uses only HTTPS endpoints and drops any stored credentials, so each user signs in with their own OIDC token. Writers choose where those tokens go, so restrict who can write them ([Cluster Inventory](./cluster-inventory.md), [Cluster API discovery](./cluster-api-discovery.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 6   | Backend ↔ remote content                                          | Headlamp, OWASP / CWE | Helm repositories and charts, `-proxy-urls` targets                | `headlamp-server` turns Helm off and leaves `-proxy-urls` unset by default; the desktop app enables Helm and allows `https://artifacthub.io/*`. Helm verifies the caller on in-cluster, OIDC, and request-supplied connections, keeps per-user repository stores, rejects dynamic clusters in-cluster, rate-limits and backs off failed repository index fetches, and bounds concurrent chart preparations and background release operations ([Helm](../installation/security.md#helm-repositories-and-authentication), [limits](../installation/security.md#limits)). Register only trusted HTTPS repositories. The external proxy only reaches URLs that match `-proxy-urls`                                                                                                                                                                                                                                                      |
| 7   | Plugin code ↔ Headlamp                                            | Headlamp              | Plugin code                                                        | None at run time: plugins run in the UI's JavaScript context with the user's session and the same access to the backend and desktop APIs (including configured desktop MCP tools) as the UI. Install or mount only trusted plugins; in-cluster, administrators install plugins and they run for every user ([security requirements](../installation/security.md#plugins-and-release-verification))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 8   | Plugin sources ↔ desktop installer and capabilities               | Headlamp, OpenSSF     | Artifact Hub metadata, archive hosts, plugin requests              | The user confirms each plugin installation. Archive downloads are checked against the SHA-256 checksum in their Artifact Hub metadata. Plugin commands requested through the [capability API](./plugins/command-capabilities.md) need a product-manifest grant and run without a shell; a legacy route for a fixed set of first-party plugin commands relies on user consent instead. Optional desktop [GitHub browser OAuth](./plugins/command-capabilities.md#private-github-oauth) uses the same product-manifest grant for shipped/development plugins only, with single-use `state` and S256 PKCE, and exposes a scoped facade rather than a global API. Cluster registration needs a granted [provider](./plugins/cluster-registration-providers.md). Configured desktop MCP servers share the renderer's trust boundary without per-call approval prompts. These controls grant capabilities; they don't sandbox plugin code |
| 9   | Frontend UI ↔ cluster data                                        | OWASP / CWE           | Resource content created by other users                            | In the frontend UI, React escapes rendered output, and the YAML editor and log viewer render text, not HTML                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 10  | Desktop main process ↔ renderer                                   | Headlamp, OWASP / CWE | Web content in the renderer                                        | `sandbox`, `contextIsolation`, no `nodeIntegration`, and a restricted preload API, with sender checks on privileged IPC handlers. Only `http(s)` links leave the app, in the system browser, and `headlamp://` links only open app routes or registered sign-in callbacks. Plugins share the renderer, so these controls don't separate plugin code from the UI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 11  | Project ↔ users (supply chain)                                    | OpenSSF, OWASP / CWE  | Distribution channels                                              | Lock files pin dependencies for built Headlamp artifacts (optional runtime features such as the Helm chart's opt-in plugin manager fetch packages at runtime); GitHub Actions and Dockerfile base images pinned by digest; Sigstore-signed release checksums, container images, and Helm charts; SLSA provenance; Apple code signing and notarization ([Verifying Releases](../installation/verify-releases.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Features document their own security behavior in more detail: the
[security requirements](../installation/security.md), the
[backend](./backend.md),
[desktop app configuration](./app.md#github-browser-authentication), the
[desktop command and OAuth policy](./plugins/command-capabilities.md#security-considerations),
[cluster registration providers](./plugins/cluster-registration-providers.md#security-requirements),
[Cluster Inventory](./cluster-inventory.md) and
[Cluster API discovery](./cluster-api-discovery.md), the
[OIDC API proxy](../installation/in-cluster/oidc-api-proxy.md#security-considerations),
and the [identity-aware proxy](../installation/in-cluster/identity-aware-proxy.md).
When a change adds or moves a trust boundary, update this page and link the
feature's own threat model.

## Secure design principles

These are the [Saltzer and Schroeder](https://web.mit.edu/Saltzer/www/publications/protection/)
principles, plus the limited attack surface and input validation principles
that the OpenSSF `implement_secure_design` criterion adds, and how Headlamp
applies them:

- **Economy of mechanism.** Headlamp leaves authorization of Kubernetes
  resources to the API server. The backend is mostly a thin proxy that forwards
  the user's credentials, and its own checks focus on ownership and limits for
  backend helper state, such as port-forwards, WebSocket subscriptions,
  stateless dynamic connections, and Helm repository stores. This keeps the
  security-critical code Headlamp maintains small.
- **Fail-safe defaults.** Risky options are off by default in `headlamp-server`
  and in-cluster deployments: Helm operations, dynamic clusters, kubeconfig
  changes, use of the pod's service account token, and skipping TLS
  verification. The desktop app enables Helm, dynamic clusters, and kubeconfig
  changes on its local backend, which is protected by `HEADLAMP_BACKEND_TOKEN`.
  In the UI, actions gated by a permission check are hidden when the check is
  denied or fails.
- **Complete mediation.** Every request for cluster resources is authorized by
  the Kubernetes API server: Headlamp forwards it with the user's credentials
  (or the configured connection's credentials in local/service-account setups)
  or, with `-cache-enabled`, answers it from the cache only after a
  SelfSubjectAccessReview for the caller. UI permission checks are only for
  convenience and are never relied on for enforcement.
- **Open design.** Headlamp is fully open source, and its security relies on
  standard, published mechanisms (Kubernetes RBAC, OIDC, TLS), not on
  secrecy of the design.
- **Separation of privilege.** By project policy, merges are performed by
  maintainers listed in
  [OWNERS](https://github.com/kubernetes-sigs/headlamp/blob/main/OWNERS). On the
  desktop, a plugin that uses the
  [command or GitHub OAuth capability API](./plugins/command-capabilities.md)
  must be installed from an eligible inventory and granted the capability in the
  product manifest; a legacy route for a fixed set of first-party plugin
  commands relies on user consent instead. These grants control those APIs only:
  plugin code itself runs with the UI's privileges.
- **Least privilege.** In-cluster users act with their own Kubernetes
  credentials. Fresh installs of the Helm chart do not create a
  `ClusterRoleBinding` by default; upgrades preserve an existing chart-managed
  binding until the administrator explicitly migrates or disables it
  ([security requirements](../installation/security.md#authentication-and-rbac)).
  The container runs as a non-root user, the Helm chart's default security
  context is non-root and unprivileged, and the Electron renderer runs
  sandboxed without Node.js access.
- **Least common mechanism.** In-cluster sessions are per user and per cluster
  (separate cookies per cluster), Helm repository stores, port-forwards, and
  in-cluster stateless dynamic connections are scoped per verified user, and
  each multiplexed WebSocket client owns its own upstream subscriptions. The
  backend shares one identity between users only if the administrator configures
  one, with `-unsafe-use-service-account-token` or a mounted kubeconfig that
  contains credentials.
- **Psychological acceptability.** The UI hides most actions that a permission
  check denies. Risky backend features are off by default and insecure options
  are clearly named (for example `-insecure-ssl` and
  `-unsafe-use-service-account-token`). Production in-cluster deployments still
  need HTTPS and a least-privilege service account, as the
  [security requirements](../installation/security.md) describe.
- **Limited attack surface.** Optional backend features stay off unless they
  are enabled, and the desktop app's backend listens only on `127.0.0.1`.
- **Input validation with allowlists.** Headlamp checks the inputs it handles
  itself against allowlists, as the improper input validation row below
  describes, and leaves validation of Kubernetes objects to the API server.

## Countering common implementation weaknesses

The table below maps the [OWASP Top 10](https://owasp.org/www-project-top-ten/)
and [CWE Top 25](https://cwe.mitre.org/top25/) weaknesses that are relevant to
Headlamp to how they are countered.

| Weakness                                                            | How it is countered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Memory safety errors (CWE-787, CWE-125, CWE-416)                    | The backend is written in Go and the frontend and desktop app in TypeScript, all memory-safe languages. Headlamp's own code contains no C or C++                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Cross-site scripting (CWE-79)                                       | In the frontend, React escapes rendered text, and production frontend code does not use `dangerouslySetInnerHTML`. The frontend renders raw HTML only for Headlamp's own release notes, filtered by `rehype-sanitize`. Cluster data in UI views, including the YAML editor and the log viewer, is shown as text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Cross-site request forgery (CWE-352)                                | In-cluster auth cookies are `SameSite=Strict`, and `/wsMultiplexer` verifies the `Origin` header on WebSocket upgrades. The desktop app rewrites its local backend's cookies to `SameSite=None; Secure` for its `file://` frontend, so it relies on the secret backend token header, which cross-site pages cannot send, and on the `Host` check. CORS is only enabled in development mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Injection, OS command injection (CWE-77, CWE-78, CWE-89)            | There is no SQL database, and container exec uses the Kubernetes exec API, not a local shell. Desktop plugin commands are spawned from argument arrays with `shell: false` and need a product-manifest grant or, for a legacy set of first-party plugin commands, user consent. In shared in-cluster deployments, browser-supplied stateless kubeconfigs cannot use `exec` plugins or host credential files; operator and desktop kubeconfigs are trusted configuration, so use only kubeconfigs from trusted sources                                                                                                                                                                                                                                                                                                                                                                             |
| Path traversal (CWE-22)                                             | Static file paths are normalized and checked so that they stay inside their base directory (`backend/pkg/spa/pathSafety.go`). Plugin deletions check `filepath.IsLocal` component containment and Windows dot/space aliases (`backend/pkg/plugins/plugins.go`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Missing authentication or authorization (CWE-306, CWE-862, CWE-863) | The Kubernetes API server authorizes every Kubernetes API request made with the user's credentials. Unless `-unsafe-use-service-account-token` is set, Helm routes for in-cluster, OIDC, and request-supplied connections verify the caller's bearer token with a `SelfSubjectReview` before any repository or release operation ([details](../installation/security.md#helm-repositories-and-authentication)). In shared in-cluster deployments with `-enable-dynamic-clusters`, global cluster mutations return `403`, stateless kubeconfigs require a trusted-cluster `SelfSubjectReview` login, and Helm rejects dynamic clusters ([security requirements](../installation/security.md#deployment-modes-and-network-exposure)). Outside in-cluster mode, `HEADLAMP_BACKEND_TOKEN` protects local cluster, Helm, proxy, and plugin-deletion routes when configured                             |
| Improper input validation (CWE-20)                                  | The cluster add and rename, node drain, set-token, kubeconfig-parsing, and port-forward JSON endpoints limit body size and reject malformed or extra JSON values; unknown fields are accepted for compatibility ([details](./backend.md#json-request-body-limits)). Port-forward requests must use DNS-1123 names and valid ports, Helm accepts only `http`/`https` repository URLs and `<repository>/<chart>` from registered repositories (with failure-rate backoff and bounded background operations), and Backstage `postMessage` is accepted only from configured HTTP(S) origins. The API server validates Kubernetes objects against their schemas and admission policies                                                                                                                                                                                                                 |
| Server-side request forgery (CWE-918)                               | The backend proxies only to configured clusters and to URLs that match `-proxy-urls`, so configure only trusted cluster connections and proxy targets. In shared in-cluster deployments, stateless dynamic clusters may dial only public unicast addresses on ports 443 and 6443 by default (blocking loopback, private, link-local, metadata, and IPv4-embedded IPv6 targets after DNS resolution and on redirects), unless narrowed with `-dynamic-cluster-allowed-networks` and `-dynamic-cluster-allowed-ports` ([details](../installation/security.md#external-proxies-helm-and-iframe-embedding)). `headlamp-server` leaves `-proxy-urls` unset, while the desktop app allows `https://artifacthub.io/*`. With `-enable-helm`, any HTTP(S) repository host can be registered and its index fetched, so register only trusted HTTPS repositories and restrict egress at the deployment level |
| Exposure of sensitive information (CWE-200, CWE-532)                | Login tokens are kept in `HttpOnly` cookies that page scripts cannot read. Same-origin scripts, including plugins, can read client-held credentials: kubeconfigs of stateless clusters (IndexedDB), the Backstage token (`localStorage`), and the desktop backend token. `/me` responses are sent with `Cache-Control: no-store`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Improper certificate validation (CWE-295)                           | TLS verification is on by default. Turning it off requires an explicit option                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Timing side channels on secrets (CWE-208)                           | When a backend token is configured (outside in-cluster mode), it is compared with `crypto/subtle.ConstantTimeCompare`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Software supply chain failures (OWASP A03:2025)                     | Dependencies for built Headlamp artifacts are pinned with lock files, and GitHub Actions and Dockerfile base images by digest; optional runtime features such as the Helm chart's opt-in plugin manager fetch packages at runtime. Dependabot alerts and security updates cover Go, npm, and Python dependencies, and Dependabot proposes weekly updates for Go modules, GitHub Actions, and base images. Maintainers also run `npm audit fix` periodically and can run `govulncheck` through `releaser security-check`. OpenSSF Scorecard monitors the repository                                                                                                                                                                                                                                                                                                                                |
| Software or data integrity failures (OWASP A08:2025)                | Release checksums, container images, and Helm charts are signed with Sigstore, and desktop apps and charts have SLSA provenance ([Verifying Releases](../installation/verify-releases.md)). The macOS app is signed and notarized; Windows installers are not code-signed, so verify them with the signed checksums. Plugin archives from Artifact Hub are checked against the SHA-256 checksum in their Artifact Hub metadata, which detects a modified download but not a malicious publisher                                                                                                                                                                                                                                                                                                                                                                                                   |

## Verification activities

- **Code review.** By project policy, changes land through pull requests merged
  by maintainers listed in
  [OWNERS](https://github.com/kubernetes-sigs/headlamp/blob/main/OWNERS), and
  external contributions are reviewed by a maintainer before merging.
- **Static analysis.** Pull requests that change the backend run
  `golangci-lint`, including `gosec`. Pull requests that change the frontend or
  desktop app run ESLint on the frontend, the desktop app, and the plugin SDK,
  and the desktop workflow type-checks `app/electron` with `tsc`; frontend type
  checking (`npm run frontend:tsc`) is a local check. Semgrep's high-confidence
  security rules run on pull requests to `main`, on pushes to `main`, and
  weekly, and CodeQL scans Go, JavaScript and TypeScript, and the workflows on
  `main`.
- **Testing.** CI workflows are path-filtered, so a pull request runs the unit,
  Storybook snapshot, integration, and end-to-end tests of the components it
  changes. These include tests for authentication, cookie handling, path safety,
  backend token checks, and OIDC flows. See the
  [testing guidance](../contributing.md#testing).
- **Fuzzing.** Backend CI runs the backend fuzz targets briefly with
  `npm run backend:fuzz` (see [fuzz testing](./backend.md#fuzz-testing)).
- **Supply-chain checks.** [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/kubernetes-sigs/headlamp)
  runs daily and on pushes to `main`, and Dependabot opens security updates for
  vulnerable dependencies. Maintainers can also run `releaser security-check`
  to check the Go backend with `govulncheck` and lint Dockerfiles with
  `hadolint` (unavailable tools are skipped with a warning).
- **Vulnerability response.** Reports are handled privately through the
  Kubernetes Security Response Committee process described in
  [SECURITY.md](https://github.com/kubernetes-sigs/headlamp/blob/main/SECURITY.md).
