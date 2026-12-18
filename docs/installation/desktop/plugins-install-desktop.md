---
title: Plugins Desktop Installation
sidebar_label: Plugins Installation
sidebar_position: 4
---

Headlamp Desktop app supports installing plugins via the Plugin Catalog.

There is also [documentation for using plugins with Headlamp running in-cluster](../in-cluster/index.md#plugin-management).


## Plugin Catalog

When you start the Headlamp app, you should see a "Plugin Catalog" link in the sidebar.

You can use the interface to search through plugins and find the ones you want to install, update or remove.


### Plugin List view

On this view, you can see a list of plugins.

![Plugin Catalog - List view](./images/plugin-catalog-list.png)

Note: the badges are a quick way to see where the plugins come from.

### Plugin view

From here, you can see more details about the plugin. Often, there are install instructions for any dependencies that might need to be installed in the cluster to use the plugin. For example, if it's a Flux plugin, you'd need to install Flux in the cluster first.

The plugin install button is shown here.

![Plugin Catalog - Install button in plugin view](./images/plugin-catalog-view-install-button.png)

### Managing installed plugins

To manage installed plugins, open **Settings → Plugins** from the sidebar (or select the **Plugin Settings** gear icon in the Plugin Catalog header).

From **Settings → Plugins**, you can:

- View all installed plugins along with their version, type, origin, and status.
- Enable or disable plugins with the **Enable** switch, then select **Save & Apply** to reload Headlamp.
- Uninstall user-installed plugins using the **Delete** button (trash icon).
- Select a plugin's name to configure its settings.

To update a catalog plugin to a newer version, open its page in the **Plugin Catalog** and select **Update**.

![Plugin Settings - Installed Plugins](./images/settings-plugins.png)

### Official, Verified, and CNCF labels

Plugins in the Headlamp Plugin Catalog may display Official, Verified, or CNCF labels supplied by Artifact Hub to indicate publisher provenance, affiliation, or CNCF stewardship. These badges can help you assess a plugin's source and decide if you trust them or not. They are not a substitute, however, for reviewing the plugin's code, permissions, and maintenance history.

#### Official plugins

Official plugins are plugins released by the creators of that project. For example, if there is a Kubescape plugin released by the Kubescape project, it will be marked Official.

#### CNCF plugins

CNCF plugins are plugins stewarded or endorsed by the Cloud Native Computing Foundation, indicating they adhere to CNCF governance and community standards.

#### Verified plugins

Verified plugins are packages on Artifact Hub whose publisher identity has been validated. They show a "Verified" badge in the Plugin Catalog inside Headlamp, making it easier to confirm the plugin's source. Verification attests to publisher identity, not to a security audit. Always review a plugin's source, permissions, and maintainership before installing.

## Plugin downloads behind a corporate proxy

If your network requires a proxy for plugin downloads, launch Headlamp Desktop
with `NODE_USE_ENV_PROXY=1` and the proxy settings supplied by your network
administrator. Set `HTTPS_PROXY` for HTTPS downloads, `HTTP_PROXY` for HTTP
requests, and `NO_PROXY` for hosts that should be reached directly. Include
`localhost,127.0.0.1` in `NO_PROXY` so Headlamp can reach its local backend.
Quit Headlamp completely before relaunching it with the new environment.

See the [Node.js proxy environment variable reference](https://nodejs.org/api/cli.html#node_use_env_proxy1)
for how the download client handles these variables.

## Headlamp developers, Manual Plugin Catalog Installation

This is a note for those developing Headlamp, not people using the Headlamp Desktop app.

The Plugin Catalog is not installed by default when you are developing Headlamp. You will need to [manually install the Plugin Catalog](https://github.com/headlamp-k8s/plugins/tree/main/plugin-catalog#plugin-catalog).
