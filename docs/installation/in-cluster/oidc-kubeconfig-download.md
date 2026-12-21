---
title: Downloading a kubeconfig for kubectl
sidebar_label: Kubeconfig download
---

Users who sign in to Headlamp with OIDC can download a kubeconfig for a cluster
and use it with `kubectl` and other Kubernetes tools. The kubeconfig contains no
credentials: `kubectl` signs in with the user's own OIDC account through the
[kubelogin](https://github.com/int128/kubelogin) plugin, so every request is
made as that user, with their RBAC permissions.

## How it works

The downloaded kubeconfig points at Headlamp's cluster proxy,
`<headlamp-url>/clusters/<cluster>`, instead of the cluster's API server. For
each request, `kubectl` runs `kubectl oidc-login get-token`, which signs the
user in with the OIDC provider in a browser and caches the token. Headlamp then
forwards the request to the cluster with that token, in the same way as
requests from the Headlamp UI. Because the requests take the same path, any
token handling that Headlamp applies to its own requests also applies to the
requests from `kubectl`.

The download is offered only for clusters where each user signs in with OIDC.
It is not offered for clusters that use stored credentials, the service
account token (`-unsafe-use-service-account-token`), or for dynamic clusters.

## Requirements

- Every user installs the kubelogin `kubectl` plugin, for example with
  `kubectl krew install oidc-login`. See the
  [kubelogin README](https://github.com/int128/kubelogin) for other
  ways.
- The OIDC client that kubelogin uses allows the redirect URIs
  `http://localhost:8000` and `http://localhost:18000`, which kubelogin listens
  on during sign-in.
- The OIDC issuer URL is reachable from the users' machines, not only from
  inside the cluster.
- Users open Headlamp over HTTPS, with a certificate that their machines
  trust. `kubectl` sends credentials only to `https://` servers, so Headlamp
  returns an error instead of a kubeconfig with an `http://` server URL. The
  kubeconfig doesn't include a CA for Headlamp, so `kubectl` checks Headlamp's
  certificate against the system's trusted certificates.
- Ingresses and authenticating proxies in front of Headlamp let requests with
  an `Authorization: Bearer` header through to `<headlamp-url>/clusters/`.

## Configuration

The download is disabled by default. To enable it, use the following flag:

- `-enable-kubeconfig-download=true` or env var
  `HEADLAMP_CONFIG_ENABLE_KUBECONFIG_DOWNLOAD`

It works with in-cluster deployments, with `-oidc-use-cookie`, and with
cluster discovery. Headlamp refuses to start when it is set in any other
mode.

By default, kubelogin uses the same OIDC client ID as Headlamp. To give it its
own client instead, use the following flag:

- `-oidc-cli-client-id=<client-id>` or env var
  `HEADLAMP_CONFIG_OIDC_CLI_CLIENT_ID`

With the Helm chart, pass the flags in `config.extraArgs`. Write boolean flags
with `=true`:

```yaml
config:
  extraArgs:
    - -enable-kubeconfig-download=true
    - -oidc-cli-client-id=headlamp-cli
```

Also set `-oidc-callback-url` to Headlamp's HTTPS address. Headlamp builds the
server URL in the kubeconfig from the origin of that URL. Without it, Headlamp
uses the address of the request, which can be wrong behind some proxies. For
example, when TLS ends at a proxy that doesn't send `X-Forwarded-Proto`, the
request looks like plain HTTP and the download fails.

## Using the kubeconfig

In the cluster list, open the menu of a cluster and select
**Download kubeconfig**. The same action is in the settings of each cluster,
which you can also open when Headlamp shows only one cluster. Then use the
file with `kubectl`:

```shell
kubectl --kubeconfig ./my-cluster-kubeconfig.yaml get pods
```

The first request opens a browser to sign in with the OIDC provider.

### The OIDC client for kubelogin

kubelogin runs on the user's machine, so it can't keep a client secret. The
downloaded kubeconfig never contains Headlamp's client secret.

- If Headlamp uses a confidential client (with a client secret), set
  `-oidc-cli-client-id` to a separate public client for kubelogin.
- If Headlamp's client is a public client that allows the redirect URIs above,
  kubelogin can use it and `-oidc-cli-client-id` isn't needed.

### Token type

The kubeconfig asks kubelogin for the same kind of token that Headlamp uses.
When Headlamp runs with `-oidc-use-access-token=true`, the kubeconfig passes
`--oidc-use-access-token` to kubelogin, so `kubectl` sends access tokens instead
of ID tokens.

### PKCE

kubelogin uses PKCE when the OIDC provider advertises support for it. When
Headlamp runs with `-oidc-use-pkce=true`, the kubeconfig passes
`--oidc-pkce-method=S256` to kubelogin, so it always uses PKCE.

## Security considerations

- Tokens from the kubelogin client must be accepted wherever Headlamp's tokens
  are accepted. When `-oidc-cli-client-id` is set, the tokens carry that
  client ID as their audience, so the cluster's API server, or the
  [OIDC API proxy](./oidc-api-proxy.md) in front of it, must accept that
  audience too. For example, list both client IDs in the `audiences` of the
  API server's structured authentication configuration.
- When the OIDC provider uses a private CA that Headlamp knows about
  (`-oidc-ca-file`), the kubeconfig includes it for kubelogin.
