---
title: 'Tutorial 9: Validating Plugin Settings'
sidebar_label: '9. Validating Plugin Settings'
sidebar_position: 9.5
---

# Validating Plugin Settings

> **Experimental / Preview:** Schema settings and the validation API are
> preview features. Verify their behavior before relying on them in production.

Keep `headlamp.settingsSchema` in `package.json` as the single source of truth,
then use Headlamp's exported validator for custom forms and runtime values.

```json
{
  "name": "my-metrics-plugin",
  "headlamp": {
    "settingsSchema": {
      "$schema": "http://json-schema.org/draft-07/schema#",
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "endpoint": { "type": "string", "format": "uri" },
        "retries": { "type": "integer", "minimum": 0, "default": 3 }
      },
      "required": ["endpoint"]
    }
  }
}
```

## Resolve and validate in one call

React consumers do not import `package.json`, compile a schema, or map
diagnostics:

```ts
import { Settings } from '@kinvolk/headlamp-plugin/lib';

interface MetricsSettings {
  endpoint: string;
  retries: number;
}

function Connection({ clusterName }: { clusterName: string }) {
  const settings = Settings.useValidated<MetricsSettings>('my-metrics-plugin', {
    clusterName,
  });
  if (!settings.valid) {
    console.warn(settings.error, settings.errors);
    return <Unavailable />;
  }
  return <Connect endpoint={settings.value.endpoint} retries={settings.value.retries} />;
}
```

Headlamp loads the named plugin's schema, resolves user, cluster, and
administrator precedence, applies the `retries: 3` default to the result, and
fences invalid values before runtime code sees them. It subscribes the hook to
settings and administrator updates. Outside React, use the equivalent
`Settings.getValidated(name, options)`.

## Validate a custom-form draft

Pass staged data once; the hook uses the package schema without importing it:

```ts
const draft = Settings.useValidated<MetricsSettings>('my-metrics-plugin', {
  candidate: formData,
});
```

Before saving from an event handler, use:

```ts
const result = Settings.validateForPlugin<MetricsSettings>('my-metrics-plugin', formData);
if (result.valid) {
  save(result.settings);
} else {
  showError(result.errors[0]?.message);
}
```

The validator clones candidates. It never mutates staged form data, and invalid
results expose Headlamp-owned `PluginSettingsValidationError` objects with
`keyword`, `instancePath`, `schemaPath`, `params`, and `message`.

## Advanced schemas

Tooling or a plugin-owned schema that is not in package metadata can use
`Settings.validate(schema, candidate)` or compile once with
`Settings.createValidator(schema)`. These lower-level APIs use the same
Headlamp validator but are not needed for the normal package-schema path.

## Why use Headlamp's validator?

Headlamp's generated form and plugin consumers share Draft 7 types,
formats, defaults, references, structured errors, and prototype-safe handling.
Plugins should not import or bundle AJV and should not recreate checks for
URLs, numbers, paths, enums, or defaults. That keeps validation consistent with
Headlamp and avoids duplicate dependencies and drifting rules.

See the canonical [plugin settings guide](../../../../development/plugins/settings.md)
and the [change-logo example](https://github.com/kubernetes-sigs/headlamp/tree/main/plugins/examples/change-logo).
