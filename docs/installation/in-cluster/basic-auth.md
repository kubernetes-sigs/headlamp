---
title: Basic authentication with username and password
sidebar_label: Basic Auth
---

Headlamp does not provide a built-in username/password authentication mechanism.
When running Headlamp in-cluster and exposing it via a public or internal URL,
it is recommended to protect access using **ingress-level basic authentication**.

This approach adds a simple username/password gate **before the Headlamp UI
loads**, while Headlamp itself continues to rely on Kubernetes authentication
(tokens, certificates) and RBAC for authorization.

---

## When should this be used?

Ingress-level basic authentication is useful when:

- Headlamp is exposed via an Ingress, LoadBalancer, or NodePort
- You want to prevent unauthenticated users from accessing the UI
- You do not want to configure OIDC or an external identity provider
- The dashboard is intended for internal, demo, or small-team use

This is commonly used for:

- In-cluster deployments
- Helm-based installations
- Local or internal Kubernetes dashboards

---

## How it works

With basic authentication enabled at the ingress level, the request flow looks
like this:

1. A user accesses the Headlamp URL
2. The ingress controller prompts for a username and password
3. If authentication succeeds, the request is forwarded to Headlamp
4. Headlamp then performs its usual Kubernetes authentication and authorization

The username/password check is handled entirely by the ingress controller.
Headlamp never sees or manages these credentials.

---

## Example: NGINX Ingress basic authentication

The following example shows how to protect an in-cluster Headlamp deployment
using NGINX Ingress basic authentication.

> **Helm and the `Authorization: Basic` header:** After the ingress asks for
> a password, the browser sends `Authorization: Basic ...` with every request.
> Headlamp's Helm routes accept only Kubernetes Bearer tokens in that header,
> so with `-enable-helm` they reject these requests with `401` unless the
> ingress removes the header after authenticating the user. Other routes use
> the Headlamp login cookie instead. If you don't use Helm, leave the
> `configuration-snippet` annotation out of the example below.
>
> `configuration-snippet` is a
> [Critical-risk annotation](https://kubernetes.github.io/ingress-nginx/user-guide/nginx-configuration/annotations-risk/)
> that ingress-nginx disables by default. It requires enabling both settings in
> the ingress-nginx controller ConfigMap:
>
> ```yaml
> allow-snippet-annotations: "true"
> annotations-risk-level: "Critical"
> ```
>
> That permits Critical-risk annotations on every Ingress the controller
> handles, so review tenant isolation and RBAC for the cluster first. Ingress
> NGINX was also
> [retired in March 2026](https://kubernetes.io/blog/2026/01/29/ingress-nginx-statement/)
> and no longer receives security fixes. Where you can, use a controller or
> authentication proxy that removes the header itself, such as Traefik's
> `removeHeader` option shown below. Don't remove the header for API clients
> that send their own Bearer token.

### 1. Create a password file

Use `htpasswd` to create a username and password:
```bash
htpasswd -c auth admin
```

This creates a file named `auth` containing a hashed password.

> **ℹ️ Note:** Multiple users can be added by running `htpasswd auth <username>` again (without the `-c` flag).

### 2. Store credentials in a Kubernetes Secret

Create a secret from the password file:
```bash
kubectl create secret generic headlamp-basic-auth \
  --from-file=auth \
  -n <headlamp-namespace>
```

### 3. Configure Ingress with basic authentication

Add the following annotations to the ingress resource that exposes Headlamp:
```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: headlamp-ingress
  namespace: <headlamp-namespace>
  annotations:
    nginx.ingress.kubernetes.io/auth-type: basic
    nginx.ingress.kubernetes.io/auth-secret: headlamp-basic-auth
    nginx.ingress.kubernetes.io/auth-realm: "Authentication Required"
    nginx.ingress.kubernetes.io/configuration-snippet: |
      proxy_set_header Authorization "";
spec:
  ingressClassName: nginx
  rules:
  - host: headlamp.example.com
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: headlamp
            port:
              number: 80
```

After applying this configuration, users accessing the Headlamp URL will be
prompted by their browser to enter a username and password.

---

## Password management

- Passwords are managed by cluster administrators, not by Headlamp
- Credentials are stored securely in Kubernetes Secrets
- Passwords can be rotated by updating the secret without restarting Headlamp
- Multiple users can be supported by adding entries to the password file

To update a password:
```bash
# Update the password file
htpasswd auth admin

# Update the secret
kubectl create secret generic headlamp-basic-auth \
  --from-file=auth \
  -n <headlamp-namespace> \
  --dry-run=client -o yaml | kubectl apply -f -
```

---

## Important notes

- **Basic authentication only controls access to the UI**. Headlamp will still require Kubernetes authentication (token or kubeconfig) after the UI loads.
- With Helm enabled (`-enable-helm`), remove the ingress `Authorization: Basic ...` header after ingress authentication, as shown in the examples. Headlamp's Helm routes accept only Kubernetes Bearer tokens in that header; the login cookie is still forwarded normally. Don't remove the header if API clients authenticate directly with a Bearer token.
- **Authorization within the UI is controlled entirely by Kubernetes RBAC**. The username/password does not determine what resources users can view or modify.
- This approach is intended for simple access control and is **not a replacement for full identity management solutions**.
- For environments requiring per-user identity, auditing, or single sign-on, [OIDC-based authentication](./oidc.md) is recommended instead.

---

## Other ingress controllers

A similar setup can be achieved using other ingress controllers such as **Traefik**
by configuring their respective basic authentication middleware.

### Example: Traefik basic authentication

For Traefik, you can use a similar approach with middleware:
```yaml
apiVersion: traefik.io/v1alpha1
kind: Middleware
metadata:
  name: headlamp-basic-auth
  namespace: <headlamp-namespace>
spec:
  basicAuth:
    secret: headlamp-basic-auth
    removeHeader: true
```

`removeHeader: true` stops Traefik from forwarding the Basic credentials to
Headlamp, whose Helm routes would otherwise reject them.

Then reference the middleware in your Ingress:
```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: headlamp-ingress
  namespace: <headlamp-namespace>
  annotations:
    traefik.ingress.kubernetes.io/router.middlewares: <headlamp-namespace>-headlamp-basic-auth@kubernetescrd
spec:
  rules:
  - host: headlamp.example.com
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: headlamp
            port:
              number: 80
```
