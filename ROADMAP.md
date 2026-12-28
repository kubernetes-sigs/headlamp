# Headlamp Roadmap

This document describes what Headlamp plans to do, and what it does not plan to
do, through mid-2028. It is a statement of intent, not a commitment: priorities
change, and items may slip or be dropped.

Work for upcoming releases is tracked in
[milestones](https://github.com/kubernetes-sigs/headlamp/milestones). To suggest
a change to this roadmap, open a pull request or bring it to the
[monthly community meeting](https://zoom-lfx.platform.linuxfoundation.org/meetings/headlamp).
The maintainers listed in [OWNERS_ALIASES](./OWNERS_ALIASES) approve changes.

## What we plan to do

### First priority: secure, reliable, and up to date

- Fix security issues, keep dependencies current, and keep releases signed and
  verifiable ([verifying releases](./docs/installation/verify-releases.md)).
- Harden the defaults, starting with headers that prevent clickjacking and clear
  permissions for MCP servers.
- Keep the [security requirements](./docs/installation/security.md) and
  [security assurance case](./docs/development/assurance-case.md) accurate as
  Headlamp changes.
- Reach and keep the OpenSSF Best Practices
  [Silver badge](https://www.bestpractices.dev/projects/7551), then work toward
  Gold, including 90% statement coverage.
- Support new Kubernetes releases and their stable APIs.
- Keep sign-in (OIDC, tokens, and custom CAs), the Helm chart, and the desktop
  app working and documented.

### As time and contributions allow

- **Resources:** filter lists by labels and selectors, view resources that have no
  page of their own, and create and edit common resources with guided forms.
- **Many clusters:** better cluster discovery, grouping, projects, and search
  across clusters.
- **In-cluster use:** setup that works without a kubeconfig, plugin management from
  the UI, and [administrator settings](./docs/installation/admin-settings.md) that
  are ready for production (they are a preview today).
- **Plugins:** stable, documented APIs, safer installation and updates, and
  signature checks.
- **Desktop app:** a built-in terminal, sign-in with cloud provider tools such as
  AWS SSO (including in the Flatpak version), support for corporate network
  proxies, and easier installation and updates.
- **Performance and accessibility:** faster loading, lower memory use on large
  clusters, better accessibility, and more translations.

## What we do not plan to do

- **Bypass Kubernetes authorization.** The Kubernetes API server decides what a
  user can see and do in a cluster. Headlamp will not replace Kubernetes RBAC
  with a permission model of its own.
- **Tie Headlamp to one vendor.** Headlamp stays a generic Kubernetes UI.
  Features for one cloud provider or product belong in
  [plugins](https://github.com/headlamp-k8s/plugins), though the core may include
  the support they need.
- **Store cluster state.** The Kubernetes API remains the source of truth.
  Headlamp will not become a database for cluster data.
- **Replace cluster provisioning or CI/CD tools.** Creating or upgrading clusters
  and running deployment pipelines are out of scope, though plugins may integrate
  with tools that do.
