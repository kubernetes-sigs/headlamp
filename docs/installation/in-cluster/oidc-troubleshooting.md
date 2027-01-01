---
title: OIDC Troubleshooting
sidebar_label: OIDC Troubleshooting
---

## OIDC sign-in succeeds but the cluster rejects your token

If you return to the "Sign in" screen after signing in and cannot load cluster resources, check the Headlamp logs for `API server rejected the forwarded bearer token (401)`.

The Kubernetes API server must trust the issuer and accept the audience of the token Headlamp forwards. For the default ID token flow, compare these settings in the [API server's OIDC configuration](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#configuring-the-api-server) with the [Headlamp client settings](./oidc.md#client-settings).

- `--oidc-issuer-url` should match Headlamp's `-oidc-idp-issuer-url`.
- `--oidc-client-id` should match Headlamp's `-oidc-client-id`.

If you use structured authentication configuration, check the issuer URL and accepted audiences there. If Headlamp forwards an [access token](./oidc.md#use-access-tokens-instead-of-id-tokens), its audience may differ from the client ID.

On managed control planes such as AKS, EKS, or GKE, use the provider's identity integration if you cannot set API server flags directly.

## Real-time updates stop working behind Ingress NGINX

If ordinary HTTP requests work after sign-in but real-time updates stop, check the Ingress NGINX logs for oversized request headers. A large JSON Web Token (JWT) can cause the WebSocket handshake to exceed the header size limit.

If the controller allows [server snippets](https://kubernetes.github.io/ingress-nginx/user-guide/nginx-configuration/annotations/#server-snippet), you can increase the [request header buffers](https://nginx.org/en/docs/http/ngx_http_core_module.html#large_client_header_buffers) on the Headlamp Ingress. For example, add this annotation under `metadata.annotations`.

```yaml
nginx.ingress.kubernetes.io/server-snippet: |-
  large_client_header_buffers 4 64k;
```
