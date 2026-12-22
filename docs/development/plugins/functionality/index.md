---
title: Plugins Functionality
sidebar_label: Functionality
sidebar_position: 3
---

Headlamp's plugins exist to change or add functionality related to
the user interface and experience.

## Plugins Lib

The `@kinvolk/headlamp-plugin` module provides a library
(`@kinvolk/headlamp-plugin/lib`) with Headlamp development modules.

The main ones are:

- K8s: Kubernetes functionality.
- Headlamp: To register plugins.
- CommonComponents: Commonly used React components in the Headlamp UI.
- Notification: This module exports two members: `Notification` and `setNotificationsInStore`.
  The `Notification` class creates notifications. The `setNotificationsInStore`
  function sends the notification to Headlamp to be displayed.
- Router: To get or generate routes.

### Shared Modules

Headlamp shares many npm modules with plugins. It includes VSCode configuration
files to find them.

The canonical list lives in
[`frontend/src/plugin/index.ts`](https://github.com/kubernetes-sigs/headlamp/blob/main/frontend/src/plugin/index.ts),
where `window.pluginLib` is assembled. At the time of writing, the shared
third-party modules are:

- react
- react-dom
- @iconify/react
- react-redux
- react-router-dom
- @mui/material (also exposed as `MuiCore` for backwards compatibility)
- @mui/lab
- @mui/styles (only `makeStyles` is exposed, as an alias of `@mui/system`'s
  `styled`; this is not API-compatible with the original JSS `makeStyles` hook)
- @monaco-editor/react
- monaco-editor
- lodash
- notistack
- recharts

This means that plugins only need to install dependencies not already in Headlamp. If a plugin
installs a dependency that Headlamp already has, make sure the versions are the
same. The build process will not bundle these shared modules. Instead, they are
replaced by the version in the `pluginLib` global object.

Older guides suggested using `const React: window.pluginLib.React` to access
React. This is no longer needed.

## Functionality

The plugin registry makes functionality available to plugins.

The goal is to make more functionality available to plugins. Here is what we
have so far:

### Translations outside React

Use `getPluginTranslation` from `@kinvolk/headlamp-plugin/lib` when commands,
notifications or callbacks need translated text but cannot call the
`useTranslation` hook. Pass the plugin's package name. The promise resolves after
Headlamp's current language is loaded, and the returned translation function keeps
following later language changes.

```ts
import { getPluginTranslation } from '@kinvolk/headlamp-plugin/lib';

async function failedMessage(clusterName: string) {
  const t = await getPluginTranslation('my-plugin');
  return t('Could not connect to {{name}}', { name: clusterName });
}
```

Call the function when the text is needed rather than while the plugin is loading;
Headlamp registers plugin translations after plugins have run. Configure the
plugin's supported locales as described in the [i18n guide](../i18n.md).

- Example plugin: [How to translate Headlamp event notifications](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/headlamp-events)

### App Bar Action

Show a component in the top right of the app bar with
[registerAppBarAction](../../api/plugin/registry/functions/registerappbaraction).

![screenshot of the header showing two actions](../images/podcounter_screenshot.png)

- Example plugin: [How To Register an App Bar Action](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/pod-counter)
- API reference: [registerAppBarAction](../../api/plugin/registry/functions/registerappbaraction)

### App Logo

Change the logo in the top left with
[registerAppLogo](../../api/plugin/registry/functions/registerapplogo).

![screenshot of the logo being changed](../images/change-logo.png)

- Example plugin: [How To Change The Logo](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/change-logo)
- API reference: [registerAppLogo](../../api/plugin/registry/functions/registerapplogo)

### App Menus

Add menus when Headlamp runs as an app with
[Headlamp.setAppMenu](../../api/plugin/lib/classes/Headlamp#setappmenu).

![screenshot of the logo being changed](../images/app-menus.png)

- Example plugin: [How To Add App Menus](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/app-menus)
- API reference: [Headlamp.setAppMenu](../../api/plugin/lib/classes/Headlamp#setappmenu)

### Cluster Chooser

Change the Cluster Chooser button in the top right of the app bar with
[registerClusterChooser](../../api/plugin/registry/functions/registerclusterchooser).

![screenshot of the cluster chooser button](../images/cluster-chooser.png)

- Example plugin: [How To Register Cluster Chooser button](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/cluster-chooser)
- API reference: [registerClusterChooser](../../api/plugin/registry/functions/registerclusterchooser)

### Cluster Delete Handlers

A plugin that manages a cluster's lifecycle can take over Delete in the Home
page's cluster action menu with
[registerClusterProviderDeleteHandler](../../api/plugin/registry/functions/registerclusterproviderdeletehandler).
For each cluster the handler's `owns` function accepts, Delete opens the
plugin's dialog named by `dialog`, registered with `registerClusterProviderDialog`,
instead of removing the cluster from the kubeconfig. The first registered
handler that owns a cluster is used; Delete for other clusters behaves as it
does without a handler. A handler is ignored unless `owns` is a function and
the dialog name is neither empty nor `deleteDynamic`, the name of Headlamp's own
confirmation.

- API reference: [registerClusterProviderDeleteHandler](../../api/plugin/registry/functions/registerclusterproviderdeletehandler)

### Cluster Empty State

Customize the Home page shown when no clusters are configured with
[registerClusterEmptyState](../../api/plugin/registry/functions/registerclusteremptystate).
The registered component receives Headlamp's standard empty state as
`defaultContent`. Render it to extend the default onboarding, or omit it to
replace the empty state completely.

- Example plugin: [How To Customize The Cluster Empty State](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/cluster-chooser)
- API reference: [registerClusterEmptyState](../../api/plugin/registry/functions/registerclusteremptystate)

### Details View Header Action

Show a component in the top right of a detail view with
[registerDetailsViewHeaderAction](../../api/plugin/registry/functions/registerdetailsviewheaderaction).

![screenshot of the header showing two actions](../images/header_actions_screenshot.png)

- Example plugin: [How To set a Details View Header Action](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/details-view)
- API reference: [registerDetailsViewHeaderAction](../../api/plugin/registry/functions/registerdetailsviewheaderaction)

### Resource Actions

Use `registerResourceActionProvider` to add an operation to a resource's detail
header and list row menu. The provider receives the current Kubernetes resource
and returns actions for that resource. Return an empty array for resources the
plugin does not handle.

```tsx
import { registerResourceActionProvider } from '@kinvolk/headlamp-plugin/lib';

registerResourceActionProvider(resource =>
  resource.kind === 'Deployment'
    ? [
        {
          id: 'example-reconcile',
          label: 'Reconcile',
          icon: 'mdi:refresh',
          visible: deployment => !!deployment.metadata?.name,
          action: async deployment => {
            // Perform the operation with the plugin's Kubernetes API helper.
          },
        },
      ]
    : []
);
```

Actions appear in the detail header's **Actions** menu and the list row menu.
Set `type: 'primary'` to show a labeled button in the detail header; primary
actions also appear in row menus. `visible` accepts a boolean or a function
that receives the resource. Headlamp disables a button while its operation is
pending and shows an error notification if it fails.

### Details View Section

Change sections in a Kubernetes resource's details view with
[registerDetailsViewSectionsProcessor](../../api/plugin/registry/functions/registerdetailsviewsectionsprocessor).
This lets you add, remove, update, or move sections.

Or, add a component to the bottom of a details view with
[registerDetailsViewSection](../../api/plugin/registry/functions/registerdetailsviewsection).

![screenshot of the appended Details View Section](../images/details-view.jpeg)

- Example plugin: [How To set a Details View Section](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/details-view)
- API reference: [registerDetailsViewSection](../../api/plugin/registry/functions/registerdetailsviewsection)

### Discovered Clusters

Use [`K8s.useClustersConf()`](../../api/modules/lib_k8s.md#useclustersconf)
to find the clusters that Headlamp has configured. Clusters discovered from
Kubernetes resources include `meta_data.discoveryOrigin`. For example, an
inventory plugin can find ClusterProfile-derived clusters by looking for
`clusterprofiles` in the `multicluster.x-k8s.io` API group. Pass their
`Cluster.name` values to resource hooks such as
`K8s.ResourceClasses.Pod.useList({ clusters })`.

To read the ClusterProfile itself, use a resource hook on the management cluster
named in `discoveryOrigin.cluster`, in the recorded resource namespace. If the
name is empty, skip the read. Headlamp could not identify a connection to the
management cluster, for example because a browser kubeconfig uses its name. Match
the resource by UID so that a replacement with the same name is distinguished
from the original. The read uses the management cluster's normal authentication.

### Dynamic Clusters

Set a cluster dynamically, instead of from a configuration file, with
[Headlamp.setCluster](../../api/plugin/lib/classes/Headlamp.md#setcluster).

- Example plugin: [How To Dynamically Set a Cluster](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/dynamic-clusters)
- API reference: [Headlamp.setCluster](../../api/plugin/lib/classes/Headlamp.md#setcluster)

### Secure Storage

Desktop plugins can save small local credentials with the `pluginSecureStorage`
argument that Headlamp injects when it runs the plugin. Values are encrypted by
Electron `safeStorage` and scoped to the plugin's trusted installation identity.
The plugin chooses only a key within its own storage area; it cannot choose or
name another plugin's namespace.

Declare the injected argument in TypeScript and check every operation result:

```ts
interface PluginSecureStorage {
  save(key: string, value: string): Promise<{ success: boolean; error?: string }>;
  load(key: string): Promise<{ success: boolean; value?: string | null; error?: string }>;
  delete(key: string): Promise<{ success: boolean; error?: string }>;
}

declare const pluginSecureStorage: PluginSecureStorage;

const saved = await pluginSecureStorage.save('oauth-token', token);
if (!saved.success) {
  throw new Error(saved.error);
}

const loaded = await pluginSecureStorage.load('oauth-token');
if (!loaded.success) {
  throw new Error(loaded.error);
}
const tokenOrNull = loaded.value ?? null;

const deleted = await pluginSecureStorage.delete('oauth-token');
if (!deleted.success) {
  throw new Error(deleted.error);
}
```

`load` returns `value: null` when the key does not exist. A failed operation
returns `success: false` and an `error`; plugins should not treat a failure as a
missing value. Headlamp may reject an operation when the operating-system key
store is unavailable, when persisted data cannot be read safely, or when an
input or storage limit is exceeded.

This API is available only in the Headlamp desktop app. Check
`Headlamp.isRunningAsApp()` before registering UI that uses it. It stores data
on the computer running Headlamp and does not synchronize across computers or
create a Kubernetes Secret. Use the Kubernetes API when a credential needs to
be shared with workloads or other cluster users.

- Example plugin: [How To Use Plugin Secure Storage](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/secure-storage)

### Cluster Pre-Open Hooks

Prepare a cluster before Headlamp renders its views with
[registerClusterProviderPreOpen](../../api/modules/plugin_registry#registerclusterproviderpreopen).
Pre-open hooks can start a proxy or tunnel, refresh credentials, warm a cache, or
perform another asynchronous prerequisite. While hooks run, Headlamp displays a
connecting dialog. Rejecting a hook shows its error with a retry action.
Both states include **Back to clusters**, which returns to Home and aborts
pending preparation.

In-app links and programmatic router navigation prepare the destination before
committing the selected cluster. Existing panels and activity sessions remain
mounted while preparation is pending or failed. On browser back/forward the
address bar may change immediately, but the router and the default
`getCluster()`/`getSelectedClusters()` helpers continue to report the previous
prepared selection until the destination is ready. This also keeps existing
polling callbacks on that selection. Preparation hooks should use the supplied
`context.cluster` and `context.clusterConf`, not the current selection, to address
their destination. Direct links and reloads still gate the initial cluster views.

Hooks run sequentially whenever a single cluster is opened, after plugin
initialization completes. Configuration discovery does not wait for plugins.
If plugin discovery, execution, or initialization fails, opening a cluster stays
gated even if no hook registered. The error's retry action reloads Headlamp
instead of executing partially initialized modules again.
Combined multi-cluster views currently skip pre-open hooks. Hooks that apply only to some
clusters should inspect the supplied context and resolve immediately for other
clusters. Long-running work should use the supplied `AbortSignal`, and hooks can
report status text through `reportProgress`.

Preparation is reused while navigating within the opened cluster. Changed cluster
configuration or a switch between backend and stored-kubeconfig provenance runs
preparation again, including when a hook initially received `clusterConf: null`.
Equivalent configuration refreshes do not re-run hooks.

If an already opened cluster needs preparation again, progress or failure is
shown over its existing layout without resetting panel or activity state. The
replacement gate is reserved for a cluster whose views have not yet opened.

Initial stored-kubeconfig loading waits even for known clusters, because a stored
override may arrive. Failed stored loads keep even known backend targets gated:
requests independently select same-name stored kubeconfigs, so preparing only the
backend configuration would not authorize the actual connection. Retry reloads
`/config` or stored kubeconfigs as needed before running hooks; a failed
stored-kubeconfig parse is not treated as an empty
store. Partial imports do not clear a full-load failure; only a successful full
reload does, and superseded loads cannot replace newer results. Periodic loads
join in-flight work, allowing slow success or failure to settle; explicit
replacement loads and Retry still supersede older results. Progress must be a
string; invalid runtime values show generic progress and are not stored or logged.

Cluster-defined ConfigMap and Secret settings wait for plugin registration and
prepare each source's target cluster independently before reading it. Reads
also wait for stored-kubeconfig failures to recover and for plugin initialization
to succeed. They share preparation with an open cluster, without retaining it
after the read finishes. A successful preparation retry refetches that cluster's settings
immediately rather than waiting for the next settings poll.
Successful settings for configured targets are retained while replacement
preparation or source reads are pending or fail; deleted targets lose their
settings. Optional missing sources (404) are skipped. Successful source data is
merged in order only when all sources succeed or are missing. A non-404 source
failure aborts the cluster's settings update and retains prior settings; it does
not publish partial data from other successful sources. A successful read with
no settings data clears that target's settings.

A hook that publishes a kubeconfig with `Headlamp.setCluster({ kubeconfig })` can
pass its context's `preparationRunId` as `Headlamp.setCluster({ kubeconfig,
preparationRunId })` to bind the write to that exact run, including after an
await. Unrelated imports are not adopted as preparation-owned writes.

- API reference: [registerClusterProviderPreOpen](../../api/modules/plugin_registry#registerclusterproviderpreopen)

### Route

Show a component in the main area at a given URL with
[registerRoute](../../api/plugin/registry/functions/registerroute).

- Example plugin: [How To Register a Route](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/sidebar)
- API reference: [registerRoute](../../api/plugin/registry/functions/registerroute)
- API reference: [registerRouteFilter](../../api/plugin/registry/functions/registerroutefilter)

#### Cluster route URLs

`Router.createRouteURL()` generates URLs for route names. For a raw cluster name,
pass `cluster`. For an explicitly preformatted selection, use `clusterPathParam`:

```ts
import { Router } from '@kinvolk/headlamp-plugin/lib';
import { formatClusterPathParam } from '@kinvolk/headlamp-plugin/lib/lib/cluster';

Router.createRouteURL('pods', { cluster: 'east' });
Router.createRouteURL('pods', { clusterPathParam: formatClusterPathParam(['east', 'west']) });
Router.createRouteURL('pods', { clusterPathParam: formatClusterPathParam(['east+west']) });
```

The legacy `cluster` argument still interprets literal `+` characters as selection
separators, so `cluster: formatClusterPathParam(['east', 'west'])` continues to
select both clusters. When a single raw name itself contains `+` (or a name could
contain literal percent escapes together with `+`), use `clusterPathParam:
formatClusterPathParam([name])` to disambiguate it. The explicit `clusterPathParam`
value is already encoded and takes precedence over `cluster`; do not encode it
again. `getClusterPathParam()` can supply the current preformatted selection.

### Sidebar Item

Add items to the left sidebar with
[registerSidebarEntry](../../api/plugin/registry/functions/registersidebarentry).
Filter items with
[registerSidebarEntryFilter](../../api/plugin/registry/functions/registersidebarentryfilter).
Filter items from the home (non-cluster) sidebar with
[registerHomeSidebarEntryFilter](../../api/plugin/registry/functions/registerhomesidebarentryfilter).
Use `entryType: 'subheader'` with `registerSidebarEntry` to add a
non-clickable section header that groups sidebar entries. Subheaders render as
dividers when the sidebar is collapsed. Use `sx` to override the default
subheader styles.

![screenshot of the sidebar being changed](../images/sidebar.png)

- Example plugin: [How To add items to the sidebar](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/sidebar)
- API reference: [registerSidebarEntry](../../api/plugin/registry/functions/registersidebarentry)
- API reference: [registerSidebarEntryFilter](../../api/plugin/registry/functions/registersidebarentryfilter)
- API reference: [registerHomeSidebarEntryFilter](../../api/plugin/registry/functions/registerhomesidebarentryfilter)

### Tables

Change tables in Headlamp with
[registerResourceTableColumnsProcessor](../../api/plugin/registry/functions/registersidebarentry).
This lets you add, remove, update, or move table columns.

![screenshot of the pods list with a context menu added by a plugin](../images/table-context-menu.png)

- Example plugin: [How to add a context menu to each row in the pods list table](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/tables)
- API reference: [registerResourceTableColumnsProcessor](../../api/plugin/registry/functions/registerresourcetablecolumnsprocessor)

### Project Creation

Add a project creation choice with
[registerCustomCreateProject](../../api/plugin/registry/functions/registercustomcreateproject).
To replace one of Headlamp's built-in choices in the same position, use its ID
from `DefaultCreateProject`:

```tsx
import { DefaultCreateProject, registerCustomCreateProject } from '@kinvolk/headlamp-plugin/lib';

registerCustomCreateProject({
  id: DefaultCreateProject.NEW_PROJECT,
  name: 'Create Managed Project',
  description: 'Create a project managed by the platform',
  icon: 'mdi:folder-plus',
  component: ManagedProjectForm,
});
```

Use `DefaultCreateProject.NEW_PROJECT` to replace the namespace-based project
form, or `DefaultCreateProject.FROM_YAML` to replace the YAML creation flow.
Use a unique ID to append another choice without replacing either built-in
choice. The custom component receives an `onBack` callback for returning to the
project creation menu.

**Mobile (375 x 812)**

| Default choices                                                                                                 | Plugin replacements                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| ![Default project creation choices on a mobile viewport](../images/project-creation/default-choices-mobile.png) | ![Project creation choices replaced by a plugin on a mobile viewport](../images/project-creation/replaced-choices-mobile.png) |

- API reference: [registerCustomCreateProject](../../api/plugin/registry/functions/registercustomcreateproject)

### Headlamp Events

Headlamp fires events when something important happens.

React to Headlamp events with
[registerHeadlampEventCallback](../../api/plugin/registry/functions/registerheadlampeventcallback).

![screenshot of a snackbar notification when an event occurred](../images/event-snackbar.png)

- Example plugin: [How to show snackbars for Headlamp events](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/headlamp-events)
- API reference: [registerHeadlampEventCallback](../../api/plugin/registry/functions/registerheadlampeventcallback)

### Plugin Settings

Plugins can have user settings. Create them with
[registerPluginSettings](../../api/plugin/registry/functions/registerpluginsettings).
Declare the accepted values in a
[plugin settings schema](../settings.md) so Headlamp and deployment tools can
validate and document them.
Schema metadata and generated settings forms are **Experimental / Preview**;
validate them before production use.

Use the exported `Settings.useValidated(pluginName)` hook for the common
runtime path. It loads the plugin's package schema, resolves user, cluster, and
administrator precedence, applies defaults, and returns a typed value with one
compact error:

```ts
import { Settings } from '@kinvolk/headlamp-plugin/lib';

function Connect({ clusterName }: { clusterName: string }) {
  const settings = Settings.useValidated<{ endpoint: string; retries: number }>('my-plugin', {
    clusterName,
  });

  if (!settings.valid) {
    return <Error message={settings.error} />;
  }
  return <Client endpoint={settings.value.endpoint} retries={settings.value.retries} />;
}
```

Outside React, use `Settings.getValidated(pluginName, options)`. Custom
settings forms can pass a draft as `{ candidate }` to the hook or call
`Settings.validateForPlugin(pluginName, candidate)` before saving. The
lower-level `Settings.validate(schema, candidate)` and
`Settings.createValidator(schema)` remain available for tooling or schemas
not loaded from a package, together with Headlamp-owned result and error types.
Plugins should use these stable Headlamp surfaces instead of importing or
bundling AJV or duplicating schema rules. See the
[settings validation tutorial](../../../tutorials/plugin-development/getting-started/validating-plugin-settings/)
for defaults, invalid-value fencing, and advanced use.

- Example plugin: [How to create plugin settings and use them](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/change-logo)

![screenshot of the plugin settings](../images/plugin-settings.png)

### App Theme

Add a custom Headlamp theme with
[registerAppTheme](../../api/plugin/registry/functions/registerapptheme).
The theme name must be unique. You can specify 'light' or 'dark' as a base.
The default is 'light'.

Check the [AppTheme](../../api/lib/AppTheme/interfaces/AppTheme.md)
definition for all customizable properties.

After you register your theme, it will be in the 'Theme' selection in General
Settings.

![screenshot of the theme dropdown](./images/settings-theme-dropdown.png)

To select a registered theme on first use, pass `{ default: true }` as the
second argument:

```ts
registerAppTheme(
  {
    name: 'My Product Theme',
    base: 'light',
    primary: '#ff0000',
    secondary: '#333333',
  },
  { default: true }
);
```

Headlamp selects this theme only when the user has no saved theme preference.
An explicit selection in General Settings or an administrator-forced theme
always takes precedence. A plugin default takes precedence over backend light
and dark defaults regardless of whether plugins or backend configuration finish
loading first. See
[AppThemeRegistrationOptions](../../api/interfaces/plugin_registry.AppThemeRegistrationOptions.md)
for the registration options.

The terminal/log surfaces (pod logs, exec, node shell) follow the active
theme automatically. To override their colors, set the optional `terminal`
field on `AppTheme` — `background`, `foreground`, `cursor`, and a 16-color
`ansi` palette. Anything you leave out is auto-derived from the surrounding
MUI palette and contrast-clamped to stay readable on the chosen background.
See the [custom-theme example](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/custom-theme)
for a working `registerAppTheme({ ..., terminal: { ... } })` call.

![pod log viewer in light theme](./images/themed-xterm/themed-xterm-light.png)

### UI Panels

Register a side panel with
[registerUIPanel](../../api/plugin/registry/functions/registerUIPanel).
A side panel is a UI element on one side of the application. You can define
more than one panel per side. Each panel needs a unique ID, a side (top, left,
right, bottom), and a React component.

![screenshot of the side panels](./images/side-panels-example.png)

Check the
[example plugin](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/ui-panels)
for the full code.

### Resource Map Relations

Register a custom relation provider for the Resource Map graph with
`registerResourceRelationProvider`. This enables plugins to define custom edges
and surface implicit dependencies between resources. Each relation needs a
globally unique `id`, a `fromSource` graph source ID, and a `predicate` that
returns whether two graph nodes should be connected. Use a plugin-prefixed
relation ID to avoid colliding with Headlamp's built-in relations.

```tsx
import { registerResourceRelationProvider } from '@kinvolk/headlamp-plugin/lib';

registerResourceRelationProvider({
  id: 'my-plugin.deployment-secret',
  fromSource: 'apps/Deployment',
  toSource: 'Secret',
  label: 'Uses Secret',
  predicate: (from, to) => {
    // predicate receives GraphNode objects; access K8s data via kubeObject.
    return (
      from.kubeObject?.jsonData.metadata.name === 'my-deployment' &&
      to.kubeObject?.jsonData.metadata.name === 'my-secret'
    );
  },
});

registerResourceRelationProvider({
  id: 'my-plugin.custom-source-deployment',
  fromSource: 'my-source',
  toSource: 'apps/Deployment',
  label: 'Depends On',
  predicate: (from, to) => {
    // `my-source` is the ID passed to registerMapSource.
    return (
      from.kubeObject?.jsonData.metadata.name === 'my-test-resource' &&
      to.kubeObject?.jsonData.metadata.name === 'my-deployment'
    );
  },
});
```

See the
[customizing-map example](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/examples/customizing-map/src/index.tsx)
for a complete relation provider registration.

![Custom resource relation in the Resource Map](./images/resource-relation-provider.png)

### Projects customization

Customize Headlamp's Projects feature with several registration functions:

Group namespaces into separate project entries with
[registerProjectGrouping](../../api/plugin/registry/functions/registerProjectGrouping).
By default, Headlamp combines namespaces with the same project ID across clusters,
which is useful when they form one logical application. Use custom grouping when
clusters represent distinct environments, tenants, or ownership boundaries and
users need separate resource counts, health, and actions for each entry.
The callback receives each namespace and its labelled project ID, and returns an
opaque key. Namespaces with the same project ID and key are shown as one project
entry. Return the project ID to preserve Headlamp's default cross-cluster grouping.

Add custom tabs to the project details view with
[registerProjectDetailsTab](../../api/plugin/registry/functions/registerProjectDetailsTab).
Each tab needs a unique ID, a label, and a React component that receives the project as a prop.

Add custom sections to the project overview page with
[registerProjectOverviewSection](../../api/plugin/registry/functions/registerProjectOverviewSection).
Each section needs a unique `id` and a component. The component receives the current
`project` and its loaded `projectResources`.

Use the optional asynchronous `isEnabled` callback to display a section only for
matching projects. The callback receives `{ project }` and returns a `Promise<boolean>`.
Sections without the callback are displayed by default. A section is hidden when the
callback resolves to `false`, rejects, or throws, and eligibility is checked again when
the project changes.

```tsx
registerProjectOverviewSection({
  id: 'multi-cluster-summary',
  component: ({ project, projectResources }) => (
    <MultiClusterSummary project={project} resources={projectResources} />
  ),
  isEnabled: async ({ project }) => project.clusters.length > 1,
});
```

Add action buttons to the project details header with
[registerProjectHeaderAction](../../api/plugin/registry/functions/registerProjectHeaderAction).
The action component receives the current project and an optional
`setSelectedTab?: (tabId: string) => void` callback. Call it with the ID of a
registered, enabled tab to select that tab. Unknown tabs and tabs without a
component are ignored.

```tsx
registerProjectHeaderAction({
  id: 'view-metrics',
  component: ({ setSelectedTab }) => (
    <Button onClick={() => setSelectedTab?.('my-plugin.metrics')}>View metrics</Button>
  ),
});
```

Register custom API resources (e.g. CRDs) for project resource tracking with
[registerProjectApiResource](../../api/plugin/registry/functions/registerProjectApiResource).
Once registered, the CRD resources will appear in the project's resource count,
health status, and Resources tab. Only namespaced resources can be registered,
since Projects are scoped to namespaces.

Example plugin: [How to customize projects](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/projects),
including conditionally displayed overview sections.

### Activities

Activity is a Headlamp feature that allows you to create resizable popup windows.
For example when you click on a resource (like a Pod or ReplicaSet), the details will open in Activity.

![screenshot of an activity example](./images/activity-example.png)

You can create and update Actitivities from plugins using [Activity API](../../api/components/activity/Activity/variables/Activity.md)

Check the [example plugin](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/activity) for the full code.
