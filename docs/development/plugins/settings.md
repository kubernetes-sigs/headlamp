---
title: Plugin Settings
sidebar_position: 7
---

# Plugin settings

> **Experimental / Preview:** Schema-generated forms, schema metadata, the
> settings API, administrator sources, and rollout integrations are preview
> features. Their APIs, schemas, and behavior may change; validate them before
> relying on them in production.

This is the main guide to plugin settings for plugin authors, users, and
administrators. It covers package identity, forms and schemas, value precedence,
organization policy, and Kubernetes-native configuration.

Plugin settings use the exact `name` from the plugin's `package.json`, including
an npm scope. They never use the plugin directory name. For example,
`@example/metrics` is stored below `plugins["@example/metrics"]`. When the
plugin-manager installation name differs, administrators set `settingsName` to
the package name.

## For plugin users

Users change editable values on the plugin's page under **Settings → Plugins**.
A value may instead be supplied by an administrator or the current Kubernetes
cluster. Disabled values are visible but read-only; hidden values are omitted.
Neither mode makes a value secret because settings are delivered to the browser.

For an editable setting the precedence is:

1. the user's saved value;
2. the current cluster's value;
3. the administrator's default;
4. the plugin's own fallback.

For hidden or disabled settings, the user value is ignored and a cluster value
has precedence over the administrator default.

## For plugin authors

Declare plugin settings as JSON Schema in the plugin's `package.json`. Headlamp
uses the schema to generate a settings form when the plugin does not register a
custom one, validate values, and document settings in deployment tooling.

```json
{
  "name": "example-plugin",
  "headlamp": {
    "settingsSchema": {
      "$schema": "http://json-schema.org/draft-07/schema#",
      "type": "object",
      "additionalProperties": false,
      "required": ["endpoint"],
      "properties": {
        "endpoint": {
          "type": "string",
          "format": "uri",
          "title": "API endpoint",
          "description": "URL used to contact the service."
        },
        "refreshInterval": {
          "type": "integer",
          "minimum": 5,
          "default": 30,
          "title": "Refresh interval"
        }
      }
    }
  }
}
```

Headlamp's generated form supports string, number, integer, boolean, and
string or number enum properties. Use standard JSON Schema keywords such as `required`,
`default`, `minimum`, `maximum`, `minLength`, `maxLength`, `pattern`, and
`format`. Keep `additionalProperties: false` unless the plugin intentionally
accepts undeclared keys.

Read and validate the effective values in one call. Headlamp loads the named
plugin's package schema, resolves user/cluster/administrator precedence, and
applies defaults:

```ts
import { Settings } from '@kinvolk/headlamp-plugin/lib';

function MetricsClient({ clusterName }: { clusterName: string }) {
  const settings = Settings.useValidated<{ endpoint: string; retries: number }>(
    '@example/metrics',
    { clusterName }
  );

  if (!settings.valid) {
    return <ConfigurationError message={settings.error} errors={settings.errors} />;
  }
  return <Client endpoint={settings.value.endpoint} retries={settings.value.retries} />;
}
```

Outside React, use `Settings.getValidated(pluginName, options)`. Both APIs
return `PluginSettingsValueResult<T>`:

```ts
{
  valid: true,
  value: { endpoint: 'https://example.com', retries: 3 },
  errors: []
}
```

or, for invalid input:

```ts
{
  valid: false,
  error: 'must be string',
  errors: [{
    keyword: 'type',
    instancePath: '/endpoint',
    schemaPath: '#/properties/endpoint/type',
    params: { type: 'string' },
    message: 'must be string'
  }]
}
```

Narrow on `valid` before reading `value`. Invalid managed or persisted values
have no value, so they cannot reach runtime consumers accidentally. For custom
form drafts, pass `{ candidate }` to `useValidated`, or call
`Settings.validateForPlugin(pluginName, candidate)` in an event handler.

The lower-level `Settings.validate(schema, candidate)` and
`Settings.createValidator(schema)` APIs remain available to tooling and
advanced schemas that are not loaded from a plugin package. All APIs are
Headlamp-owned Draft 7 validators with formats, defaults, nullable primitive
type arrays, chained local references, boolean schemas, and structured errors.
They omit JavaScript `undefined` object properties from cloned JSON. Headlamp
does not expose AJV types, so plugins do not need an AJV dependency.

Use `Settings.getSource(...)` when the UI needs to explain whether a value came
from the user, cluster, administrator, or plugin default. The
[settings tutorial](../../tutorials/plugin-development/getting-started/adding-plugin-settings/index.md)
shows the complete development flow, while the [functionality reference](./functionality/index.md#plugin-settings)
covers custom component registration.

Schema defaults initialize generated forms and participate in validation, but
an untouched default is not written to the user's saved settings object.
Saving another field therefore does not turn the schema default into a user
override; a later cluster or administrator value can still take precedence.
`Settings.useValidated()` and `Settings.getValidated()` keep the package schema
as the single authority for defaults and accepted values. Their normalized
value includes declared defaults, which can replace duplicated plugin fallback
constants.

## Custom settings components

Existing plugins can continue to use
[`registerPluginSettings`](./functionality/index.md#plugin-settings). A custom
component takes precedence over the generated form. Still provide a schema so
administrators and packaging tools can discover and validate the settings.
Headlamp prints a developer warning when a loaded plugin registers settings
without one. A custom component should use `Settings.useValidated()` for its
displayed draft/effective value and call `Settings.validateForPlugin()` before
saving; generated forms use the same implementation for interactive
validation.

The package name passed to `registerPluginSettings` must match `package.json`
`name`. Settings are stored as an object whose keys match the schema's
`properties`.

### Migrating existing validators

1. Add the existing accepted shape to `headlamp.settingsSchema` and keep
   `package.json` as the authoritative schema.
2. Remove plugin-local AJV imports and duplicated type, URL, path, or range
   validation.
3. Read runtime values with `Settings.useValidated(...)` or
   `Settings.getValidated(...)`. For custom forms, validate staged values
   before `onDataChange` or save with `Settings.validateForPlugin(...)`.
4. Keep an older-host fallback only where that package still supports Headlamp
   versions predating the schema settings API.
5. Test valid values, schema defaults, invalid types, undeclared keys, and any
   nullable or boundary values.

## Localization

Schema `title`, `description`, `enumNames`, and `errorMessage` strings are
translated through the plugin's i18n namespace. Put those source strings in the
plugin locale files just as you would other plugin UI text. Standard validator
messages remain available as a fallback.

## Compatibility

Schemas are additive. Plugins without one keep their existing custom settings
UI and stored values. Add a schema that describes the settings already accepted
by the plugin; do not rename existing keys solely to introduce a schema.

The canonical reference implementations are the
[change-logo example](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/change-logo)
and
[pod-counter example](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/pod-counter)
whose custom forms use `Settings.validateForPlugin()` and runtime consumers use
`Settings.useValidated()` without importing package metadata into runtime code,
importing AJV, or maintaining parallel validators.

## For administrators

The [admin settings guide](../../installation/admin-settings.md) covers
organization defaults, Helm, the plugin manager, desktop policy, and backend
configuration. Use the package name under `defaults.plugins`.

## Kubernetes-native settings

> **Experimental / Preview:** ConfigMap and Secret-backed cluster settings are
> preview behavior. Validate refresh, RBAC, fallback, and source precedence for
> each deployment.

Settings do not require a new Headlamp deployment. Administrators can enable
values read from standard Kubernetes ConfigMaps or Secrets. Headlamp fetches
`settings.json` from those resources with the signed-in user's Kubernetes
credentials and refreshes it every minute.

This admin settings document enables the default
`headlamp-tools/headlamp-settings` ConfigMap for every cluster. Enabling a
cluster source allows its data to participate in resolution for all settings by
default:

```json
{
  "clusterDefinedSettings": ["*"],
  "defaults": {
    "plugins": {
      "@example/metrics": {
        "endpoint": {
          "$value": "https://fallback.example.com"
        }
      }
    }
  }
}
```

The cluster resource contains the same nested settings shape:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: headlamp-settings
  namespace: headlamp-tools
data:
  settings.json: |
    {
      "plugins": {
        "@example/metrics": {
          "endpoint": "http://prometheus.monitoring:9090"
        }
      }
    }
```

Custom sources use the long form:

```json
{
  "clusterDefinedSettings": {
    "*": [
      {
        "name": "headlamp-plugin-settings",
        "namespace": "platform-system",
        "type": "ConfigMap"
      }
    ]
  }
}
```

Later sources override earlier sources. A cluster-specific source is applied
after wildcard sources. Add `$clusterDefined` to a wrapped default to restrict
that setting to named clusters, or use an empty array to prevent that setting
from using cluster values.

`Secret` is also supported, but it is fetched in the browser with the user's
credentials. Kubernetes RBAC must therefore protect it, and plugins should use a
server-side integration rather than browser settings for credentials that users
must not read. Invalid or inaccessible resources are ignored and the normal
fallback precedence applies only when no last complete cluster snapshot exists.

Source failures do not partially apply a new merge: resolution stops at the
first failed source for that cluster. An initial parse, network, or RBAC
failure leaves cluster values unavailable and cluster-dependent node-shell
launches disabled until a later fetch succeeds. After a successful refresh, the
last complete cluster snapshot is retained if a later refresh fails; Headlamp
does not replace it with administrator defaults. By contrast, a missing
resource (`404`) or a source without `settings.json` is an authoritative empty
result, so a successful poll can remove previously fetched values and resume
normal fallback. Plan monitoring and RBAC so administrators do not mistake
retained values for a successful update.
