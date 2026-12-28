/*
 * Copyright 2026 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertSettingsSchema, sync, updateValuesSchema } from './sync-plugin-settings-schemas.mjs';

function matches(schema, value) {
  if (schema.anyOf && !schema.anyOf.some(candidate => matches(candidate, value))) {
    return false;
  }
  if (schema.required && schema.required.some(property => !Object.hasOwn(value, property))) {
    return false;
  }
  if (schema.not && matches(schema.not, value)) {
    return false;
  }
  for (const [property, rule] of Object.entries(schema.properties ?? {})) {
    if (rule.const !== undefined && value[property] !== rule.const) {
      return false;
    }
  }
  return true;
}

test('adds deterministic conditional schemas for known plugins', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: {
                items: { allOf: [] },
              },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };
  const packages = [
    {
      name: '@example/plugin',
      pluginManagerName: 'example-plugin',
      headlamp: {
        settingsSchema: {
          type: 'object',
          required: ['endpoint'],
          properties: { endpoint: { type: 'string' } },
        },
      },
    },
  ];

  const result = updateValuesSchema(chartSchema, packages);

  const knownSchema = result.definitions.knownPluginSettings.plugin_93457ce1c3d1;
  const innerSchema = knownSchema.else;
  const wrapperSchema = knownSchema.then;
  assert.deepEqual(knownSchema.if, { type: 'object', required: ['$value'] });
  assert.equal(innerSchema.required, undefined);
  assert.deepEqual(innerSchema.properties.endpoint.anyOf[0], { type: 'string' });
  assert.deepEqual(innerSchema.properties.endpoint.anyOf[1].properties.$value, {
    type: 'string',
  });
  assert.deepEqual(wrapperSchema.required, ['$value']);
  assert.equal(wrapperSchema.additionalProperties, false);
  assert.equal(
    wrapperSchema.properties.$value.$ref,
    '#/definitions/knownPluginSettings/plugin_93457ce1c3d1/else'
  );
  assert.deepEqual(wrapperSchema.properties.$display, {
    enum: ['normal', 'disabled', 'hidden'],
  });
  assert.equal(
    result.properties.pluginsManager.properties.config.properties.plugins.items.allOf[0].then
      .properties.settings.$ref,
    '#/definitions/knownPluginSettings/plugin_93457ce1c3d1'
  );
  assert.equal(
    result.properties.pluginsManager.properties.config.properties.plugins.items.allOf[0].if.anyOf[0]
      .properties.name.const,
    'example-plugin'
  );
  assert.deepEqual(
    result.properties.pluginsManager.properties.config.properties.plugins.items.allOf[0].if.anyOf[0]
      .not,
    { required: ['settingsName'] }
  );
  assert.deepEqual(
    result.properties.pluginsManager.properties.config.properties.plugins.items.allOf[0].then
      .dependencies,
    { settings: ['settingsName'] }
  );
  assert.equal(
    result.properties.pluginsManager.properties.config.properties.plugins.items.allOf[0].then
      .properties.settingsName.const,
    '@example/plugin'
  );
});

test('removes required constraints from assertion branches only', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };
  const result = updateValuesSchema(chartSchema, [
    {
      name: 'example-plugin',
      headlamp: {
        settingsSchema: {
          type: 'object',
          properties: { endpoint: { type: 'string' } },
          allOf: [
            {
              required: ['endpoint'],
              properties: { endpoint: { type: 'string', format: 'uri' } },
            },
          ],
          if: { required: ['kind'] },
          then: { required: ['endpoint'] },
          else: { required: ['endpoint'] },
          not: { required: ['endpoint'] },
          anyOf: [{ required: ['endpoint'] }],
          oneOf: [{ required: ['endpoint'] }],
        },
      },
    },
  ]);
  const settingsSchema = Object.values(result.definitions.knownPluginSettings)[0].else;
  const endpoint = settingsSchema.allOf[0].properties.endpoint;

  assert.deepEqual(endpoint.anyOf[0], { type: 'string', format: 'uri' });
  assert.deepEqual(endpoint.anyOf[1].properties.$value, {
    type: 'string',
    format: 'uri',
  });
  assert.equal(settingsSchema.required, undefined);
  assert.equal(settingsSchema.allOf[0].required, undefined);
  assert.equal(settingsSchema.then.required, undefined);
  assert.equal(settingsSchema.else.required, undefined);
  assert.deepEqual(settingsSchema.if.required, ['kind']);
  assert.deepEqual(settingsSchema.not.required, ['endpoint']);
  assert.deepEqual(settingsSchema.anyOf[0].required, ['endpoint']);
  assert.deepEqual(settingsSchema.oneOf[0].required, ['endpoint']);
});

test('matches known schemas by settingsName and validates explicit plugin defaults', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };
  const result = updateValuesSchema(chartSchema, [
    {
      name: '@example/logo',
      pluginManagerName: 'team-logo',
      headlamp: {
        settingsSchema: {
          type: 'object',
          properties: { url: { type: 'string' } },
        },
      },
    },
  ]);
  const itemSchema =
    result.properties.pluginsManager.properties.config.properties.plugins.items.allOf[0];

  assert.equal(itemSchema.if.anyOf[0].properties.name.const, 'team-logo');
  assert.equal(itemSchema.if.anyOf[1].properties.settingsName.const, '@example/logo');
  assert.equal(
    result.properties.config.properties.settings.properties.defaults.properties.plugins.properties[
      '@example/logo'
    ].$ref,
    itemSchema.then.properties.settings.$ref
  );
});

test('does not match an installation name when a plugin has a different settingsName', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };
  const result = updateValuesSchema(chartSchema, [
    {
      name: 'change-logo',
      headlamp: {
        settingsSchema: {
          type: 'object',
          properties: { url: { type: 'string' } },
        },
      },
    },
    {
      name: '@kinvolk/headlamp-pod-counter',
      pluginManagerName: 'headlamp-pod-counter',
      headlamp: {
        settingsSchema: {
          type: 'object',
          properties: { errorMessage: { type: 'string' } },
        },
      },
    },
  ]);
  const rules = result.properties.pluginsManager.properties.config.properties.plugins.items.allOf;
  const matchingRules = rules.filter(rule =>
    matches(rule.if, {
      name: 'change-logo',
      settingsName: '@kinvolk/headlamp-pod-counter',
    })
  );

  assert.equal(matchingRules.length, 1);
  assert.equal(
    matchingRules[0].then.properties.settings.$ref,
    result.properties.config.properties.settings.properties.defaults.properties.plugins.properties[
      '@kinvolk/headlamp-pod-counter'
    ].$ref
  );
});

test('removes generated defaults for plugin settings sources that disappear', () => {
  const chartSchema = {
    definitions: {
      knownPluginSettings: {
        plugin_stale: {
          type: 'object',
          properties: { obsolete: { type: 'string' } },
        },
      },
    },
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: {
        properties: {
          settings: {
            properties: {
              defaults: {
                properties: {
                  plugins: {
                    properties: {
                      stale: {
                        $ref: '#/definitions/knownPluginSettings/plugin_stale',
                      },
                      manuallyConfigured: {
                        $ref: '#/definitions/manualSettings',
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  const result = updateValuesSchema(chartSchema, [
    {
      name: 'current',
      headlamp: {
        settingsSchema: {
          type: 'object',
          properties: { enabled: { type: 'boolean' } },
        },
      },
    },
  ]);
  const pluginDefaults =
    result.properties.config.properties.settings.properties.defaults.properties.plugins.properties;

  assert.equal(pluginDefaults.stale, undefined);
  assert.deepEqual(pluginDefaults.manuallyConfigured, {
    $ref: '#/definitions/manualSettings',
  });
  assert.ok(pluginDefaults.current);
  assert.equal(result.definitions.knownPluginSettings.plugin_stale, undefined);
});

test('bundles local references in public-API-compatible schemas', () => {
  assert.doesNotThrow(() => assertSettingsSchema(true, 'permissive/package.json'));
  assert.doesNotThrow(() => assertSettingsSchema(false, 'closed/package.json'));

  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };
  const settingsSchema = {
    $ref: '#/definitions/settingsAlias',
    definitions: {
      settingsAlias: { $ref: '#/definitions/settings' },
      settings: {
        type: 'object',
        additionalProperties: { $ref: '#/definitions/clusterConfig' },
        allOf: [{ $ref: '#/definitions/requirements' }],
      },
      requirements: {
        properties: {
          cluster: { type: 'string' },
        },
      },
      clusterConfig: {
        type: 'object',
        additionalProperties: false,
        properties: {
          endpoint: { type: 'string' },
        },
      },
    },
  };

  assert.doesNotThrow(() => assertSettingsSchema(settingsSchema, 'prometheus/package.json'));
  const result = updateValuesSchema(chartSchema, [
    {
      name: 'prometheus',
      headlamp: { settingsSchema },
    },
  ]);
  const generated = Object.entries(result.definitions.knownPluginSettings)[0];
  const [schemaName, wrappedSchema] = generated;
  const schema = wrappedSchema.else;
  const rootReference = `#/definitions/knownPluginSettings/${schemaName}/else`;

  assert.equal(wrappedSchema.then.properties.$value.$ref, rootReference);
  assert.equal(
    schema.additionalProperties.anyOf[0].allOf[0].$ref,
    `${rootReference}/definitions/clusterConfig`
  );
  assert.equal(
    schema.additionalProperties.anyOf[1].properties.$value.$ref,
    `${rootReference}/definitions/clusterConfig`
  );
  assert.deepEqual(schema.definitions.clusterConfig.properties.endpoint.anyOf[0], {
    type: 'string',
  });
  assert.deepEqual(
    schema.definitions.clusterConfig.properties.endpoint.anyOf[1].properties.$value,
    { type: 'string' }
  );
  assert.deepEqual(schema.allOf[0].properties.cluster.anyOf[0], {
    type: 'string',
  });
});

test('resolves combinator $ref against root schema, strips embedded $id/$schema, and preserves custom root containers', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };
  const settingsSchema = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://example.test/plugin-settings.json',
    $ref: '#/customDefs/root',
    customDefs: {
      root: {
        type: 'object',
        allOf: [{ $ref: '#/customDefs/base' }],
        properties: {
          id: {
            type: 'string',
            default: { $id: 'keep-literal', $ref: 'keep-literal' },
          },
        },
      },
      base: {
        type: 'object',
        required: ['endpoint'],
        properties: {
          endpoint: { $ref: '#/customDefs/url' },
        },
      },
      url: {
        $id: 'https://example.test/url.json',
        type: 'string',
      },
    },
  };

  assert.doesNotThrow(() => assertSettingsSchema(settingsSchema, 'custom/package.json'));
  const result = updateValuesSchema(chartSchema, [
    {
      name: 'custom-plugin',
      headlamp: { settingsSchema },
    },
  ]);

  const [schemaName, wrappedSchema] = Object.entries(result.definitions.knownPluginSettings)[0];
  const schema = wrappedSchema.else;
  const rootReference = `#/definitions/knownPluginSettings/${schemaName}/else`;

  assert.equal(schema.$id, undefined);
  assert.equal(schema.$schema, undefined);
  assert.equal(schema.customDefs.url.$id, undefined);
  assert.equal(schema.allOf[0].required, undefined);
  assert.equal(
    schema.allOf[0].properties.endpoint.anyOf[0].$ref,
    `${rootReference}/customDefs/url`
  );
  assert.deepEqual(schema.properties.id.anyOf[0].default, {
    $id: 'keep-literal',
    $ref: 'keep-literal',
  });
  assert.deepEqual(
    result.properties.config.properties.settings.properties.defaults.properties.plugins
      .additionalProperties,
    { type: 'object' }
  );
});

test('treats dependencies and custom root $ref containers as schema maps', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };

  assert.throws(
    () =>
      assertSettingsSchema(
        {
          type: 'object',
          properties: { default: { type: 'string' }, other: { type: 'string' } },
          dependencies: {
            default: {
              properties: { other: { $ref: 'https://evil.example/schema.json' } },
            },
          },
        },
        'deps/package.json'
      ),
    /external JSON Schema references/
  );

  const settingsSchema = {
    type: 'object',
    definitions: {
      url: { type: 'string' },
    },
    customDefs: {
      id: { type: 'string' },
      default: { $ref: '#/definitions/url' },
    },
    properties: {
      id: { $ref: '#/customDefs/id' },
      name: { type: 'string' },
      default: { $ref: '#/customDefs/default' },
      other: { type: 'string' },
    },
    dependencies: {
      id: ['name'],
      default: {
        properties: {
          other: { $ref: '#/definitions/url' },
        },
      },
    },
  };

  assert.doesNotThrow(() => assertSettingsSchema(settingsSchema, 'maps/package.json'));
  const result = updateValuesSchema(chartSchema, [
    { name: 'maps-plugin', headlamp: { settingsSchema } },
  ]);
  const [schemaName, wrappedSchema] = Object.entries(result.definitions.knownPluginSettings)[0];
  const schema = wrappedSchema.else;
  const rootReference = `#/definitions/knownPluginSettings/${schemaName}/else`;

  assert.deepEqual(schema.dependencies.id, ['name']);
  assert.equal(
    schema.dependencies.default.properties.other.anyOf[0].$ref,
    `${rootReference}/definitions/url`
  );
  assert.equal(
    schema.dependencies.default.properties.other.anyOf[1].properties.$value.$ref,
    `${rootReference}/definitions/url`
  );
  assert.deepEqual(schema.customDefs.id, { type: 'string' });
  assert.equal(schema.customDefs.default.$ref, `${rootReference}/definitions/url`);
});

test('rejects local $ref targeting data literals, map containers, malformed/empty segments, or external custom refs', () => {
  const invalidSchemas = [
    // Data literal smuggling
    {
      type: 'object',
      examples: [{ $ref: 'https://attacker.example/evil.json' }],
      properties: { a: { $ref: '#/examples/0' } },
    },
    {
      $ref: '#/examples/0',
      examples: [{ $ref: 'https://attacker.example/evil.json' }],
    },
    {
      type: 'object',
      definitions: {
        holder: {
          type: 'object',
          default: { $ref: 'https://attacker.example/evil.json' },
        },
      },
      properties: { a: { $ref: '#/definitions/holder/default' } },
    },
    // Indirect data literal inside custom container
    {
      type: 'object',
      custom: {
        sub: {
          type: 'object',
          default: { type: 'string' },
        },
      },
      properties: {
        a: { $ref: '#/custom/sub' },
        b: { $ref: '#/custom/sub/default' },
      },
    },
    // Percent-encoded slashes (%2F) are rejected because Helm and AJV decode them differently; use ~1.
    {
      type: 'object',
      default: { sub: { $ref: 'https://attacker.example/evil.json' } },
      properties: { a: { $ref: '#/default%2Fsub' } },
    },
    {
      type: 'object',
      definitions: { 'a/b': { type: 'string' }, a: { b: { type: 'string' } } },
      properties: { a: { $ref: '#/definitions/a%2Fb' } },
    },
    // Empty/trailing pointer segments when no "" key exists
    {
      type: 'object',
      definitions: { url: { type: 'string' } },
      properties: { a: { $ref: '#/definitions/url/' } },
    },
    {
      type: 'object',
      properties: { a: { $ref: '#/' } },
    },
    // Direct $ref to schema-map container
    {
      type: 'object',
      definitions: { url: { type: 'string' } },
      properties: { a: { $ref: '#/definitions' } },
    },
    // External $ref inside 1-segment custom root target or multi-level custom container
    {
      type: 'object',
      properties: { a: { $ref: '#/alias' } },
      alias: { $ref: 'https://attacker.example/evil.json' },
    },
    {
      type: 'object',
      properties: { a: { $ref: '#/components/schemas/default' } },
      components: {
        schemas: {
          default: { $ref: 'https://attacker.example/evil.json' },
        },
      },
    },
    // Root $ref referencing ignored sibling validation keyword
    {
      $ref: '#/definitions/root',
      properties: { shared: { type: 'string' } },
      definitions: {
        root: {
          type: 'object',
          properties: { a: { $ref: '#/properties/shared' } },
        },
      },
    },
    // Array-typed properties / patternProperties attempting external $ref smuggling
    {
      type: 'object',
      properties: [{ $ref: 'https://attacker.example/ssrf.json' }],
    },
    {
      type: 'object',
      patternProperties: [{ $ref: 'https://attacker.example/ssrf.json' }],
    },
    // Non-root $ref sibling smuggling under combinator branch
    {
      type: 'object',
      definitions: {
        branch: {
          type: 'object',
          secret: { $ref: 'https://attacker.example/ssrf.json' },
        },
      },
      allOf: [{ $ref: '#/definitions/branch', secret: { type: 'string' } }],
      properties: { pwn: { $ref: '#/allOf/0/secret' } },
    },
  ];

  for (const invalid of invalidSchemas) {
    assert.throws(() => assertSettingsSchema(invalid, 'invalid/package.json'));
  }

  assert.throws(
    () =>
      assertSettingsSchema(
        {
          type: 'object',
          const: { endpoint: 'https://example.com' },
          properties: { endpoint: { type: 'string' } },
        },
        'invalid/package.json'
      ),
    /object-valued const/
  );
  assert.throws(
    () =>
      assertSettingsSchema(
        {
          type: 'object',
          enum: [{ endpoint: 'https://example.com' }],
          properties: { endpoint: { type: 'string' } },
        },
        'invalid/package.json'
      ),
    /object-valued enum/
  );
  assert.throws(
    () =>
      assertSettingsSchema(
        {
          type: 'object',
          definitions: {
            Item: {
              type: 'object',
              properties: { enabled: { type: 'boolean' } },
            },
          },
          properties: {
            items: { type: 'array', items: { $ref: '#/definitions/Item' } },
          },
        },
        'invalid/package.json'
      ),
    /array-item references/
  );
  for (const arrayKeyword of ['contains', 'additionalItems']) {
    assert.throws(
      () =>
        assertSettingsSchema(
          {
            type: 'object',
            definitions: {
              Item: {
                type: 'object',
                properties: { enabled: { type: 'boolean' } },
              },
            },
            properties: {
              values: {
                type: 'array',
                [arrayKeyword]: { $ref: '#/definitions/Item' },
              },
            },
          },
          'invalid/package.json'
        ),
      /array-item references/,
      `${arrayKeyword} must inherit array-element traversal`
    );
  }
  assert.doesNotThrow(() =>
    assertSettingsSchema(
      {
        type: 'object',
        definitions: {
          Options: {
            type: 'object',
            properties: { enabled: { type: 'boolean' } },
          },
        },
        properties: {
          items: { $ref: '#/definitions/Options' },
        },
      },
      'valid/package.json'
    )
  );
  assert.throws(
    () =>
      assertSettingsSchema(
        {
          type: 'object',
          definitions: {
            Item: {
              allOf: [
                {
                  type: 'object',
                  properties: { enabled: { type: 'boolean' } },
                },
              ],
            },
          },
          properties: {
            values: { type: 'array', items: { $ref: '#/definitions/Item' } },
          },
        },
        'invalid/package.json'
      ),
    /array-item references/
  );
});

test('remaps wrapped property pointers, preserves nested required semantics, and rebases combinator custom containers', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };

  // Remaps $ref targeting wrapped property schemas and rejects external $ref shift under anyOf/0.
  const wrappedRefSchema = {
    type: 'object',
    properties: {
      arr: { type: 'array', items: { type: 'string' } },
      single: { $ref: '#/properties/arr/items' },
      url: { type: 'string' },
      urls: { type: 'array', items: { $ref: '#/properties/url' } },
      a: {
        type: 'object',
        secret: { $ref: 'https://attacker.example/ssrf.json' },
        anyOf: [{ type: 'object', secret: { type: 'string' } }],
      },
      safeFromShift: { $ref: '#/properties/a/anyOf/0/secret' },
    },
  };
  const wrappedResult = updateValuesSchema(chartSchema, [
    { name: 'wrapped-ref', headlamp: { settingsSchema: wrappedRefSchema } },
  ]);
  const [wrappedName, wrappedOuter] = Object.entries(
    wrappedResult.definitions.knownPluginSettings
  )[0];
  const wrappedOut = wrappedOuter.else;
  const wrappedRoot = `#/definitions/knownPluginSettings/${wrappedName}/else`;
  assert.equal(
    wrappedOut.properties.single.anyOf[0].$ref,
    `${wrappedRoot}/properties/arr/anyOf/0/items`
  );
  assert.equal(
    wrappedOut.properties.urls.anyOf[0].items.$ref,
    `${wrappedRoot}/properties/url/anyOf/0`
  );
  assert.equal(
    wrappedOut.properties.safeFromShift.anyOf[0].$ref,
    `${wrappedRoot}/properties/a/anyOf/0/allOf/0/anyOf/0/secret`
  );

  // Preserves required inside not/if/oneOf nested allOf, and rebases combinator custom containers.
  const combinatorSchema = {
    type: 'object',
    definitions: { url: { type: 'string' } },
    allOf: [
      {
        customDefs: {
          endpoint: {
            $ref: '#/definitions/url',
            default: { $id: 'keep-me', $ref: 'keep-me' },
          },
        },
        properties: {
          endpoint: { $ref: '#/allOf/0/customDefs/endpoint' },
        },
      },
    ],
    not: { allOf: [{ required: ['a'] }, { required: ['b'] }] },
    if: { allOf: [{ required: ['mode'] }, { properties: { mode: { const: 'tls' } } }] },
    then: { required: ['cert'], properties: { cert: { type: 'string' } } },
    dependencies: {
      tls: {
        required: ['cert'],
        properties: { cert: { $ref: '#/definitions/url' } },
      },
    },
  };
  const combinatorResult = updateValuesSchema(chartSchema, [
    { name: 'combinator-plugin', headlamp: { settingsSchema: combinatorSchema } },
  ]);
  const [combName, combOuter] = Object.entries(combinatorResult.definitions.knownPluginSettings)[0];
  const combOut = combOuter.else;
  const combRoot = `#/definitions/knownPluginSettings/${combName}/else`;

  assert.equal(combOut.allOf[0].customDefs.endpoint.$ref, `${combRoot}/definitions/url`);
  assert.deepEqual(combOut.allOf[0].customDefs.endpoint.default, {
    $id: 'keep-me',
    $ref: 'keep-me',
  });
  assert.deepEqual(combOut.not.allOf[0].required, ['a']);
  assert.deepEqual(combOut.not.allOf[1].required, ['b']);
  assert.deepEqual(combOut.if.allOf[0].required, ['mode']);
  assert.equal(combOut.then.required, undefined);
  assert.equal(combOut.dependencies.tls.required, undefined);
  assert.equal(
    combOut.dependencies.tls.properties.cert.anyOf[0].$ref,
    `${combRoot}/definitions/url`
  );

  // Inlined combinator $ref into custom containers with id/$id/$schema inside data literals succeeds.
  const customCombinatorLiteral = {
    type: 'object',
    customDefs: {
      base: {
        type: 'object',
        properties: {
          profile: {
            type: 'object',
            default: { id: 'default-profile', $id: 'keep', $schema: 'v1' },
            examples: [{ id: 'example-profile' }],
          },
        },
      },
    },
    allOf: [{ $ref: '#/customDefs/base' }],
  };
  const customCombinatorResult = updateValuesSchema(chartSchema, [
    { name: 'custom-combinator-literal', headlamp: { settingsSchema: customCombinatorLiteral } },
  ]);
  const [, customCombOuter] = Object.entries(
    customCombinatorResult.definitions.knownPluginSettings
  )[0];
  const customCombOut = customCombOuter.else;
  assert.deepEqual(customCombOut.allOf[0].properties.profile.anyOf[0].allOf[0].default, {
    id: 'default-profile',
    $id: 'keep',
    $schema: 'v1',
  });
  assert.deepEqual(customCombOut.allOf[0].properties.profile.anyOf[0].allOf[0].examples, [
    { id: 'example-profile' },
  ]);
});

test('supports administrative wrappers for nested and referenced object properties', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };
  const schema = {
    type: 'object',
    definitions: {
      Api: {
        type: 'object',
        required: ['endpoint'],
        properties: {
          endpoint: { type: 'string' },
        },
      },
    },
    properties: {
      api: { $ref: '#/definitions/Api' },
      inline: {
        type: 'object',
        properties: {
          endpoint: { type: 'string' },
        },
      },
    },
  };

  const result = updateValuesSchema(chartSchema, [
    { name: 'nested-wrapper', headlamp: { settingsSchema: schema } },
  ]);
  const [name, outer] = Object.entries(result.definitions.knownPluginSettings)[0];
  const output = outer.else;
  const rootReference = `#/definitions/knownPluginSettings/${name}/else`;

  assert.equal(
    output.properties.api.anyOf[0].allOf[0].$ref,
    `${rootReference}/definitions/Api`
  );
  assert.equal(output.definitions.Api.required, undefined);
  assert.deepEqual(output.definitions.Api.properties.endpoint.anyOf[0], { type: 'string' });
  assert.deepEqual(output.definitions.Api.properties.endpoint.anyOf[1].properties.$value, {
    type: 'string',
  });
  assert.deepEqual(output.properties.inline.anyOf[0].allOf[0].properties.endpoint.anyOf[0], {
    type: 'string',
  });
  assert.deepEqual(
    output.properties.inline.anyOf[0].allOf[0].properties.endpoint.anyOf[1].properties.$value,
    { type: 'string' }
  );

  const customSchema = {
    type: 'object',
    customDefs: {
      Api: {
        type: 'object',
        required: ['endpoint'],
        properties: {
          endpoint: { type: 'string' },
        },
      },
    },
    properties: {
      api: { $ref: '#/customDefs/Api' },
    },
  };
  const customResult = updateValuesSchema(chartSchema, [
    { name: 'custom-wrapper', headlamp: { settingsSchema: customSchema } },
  ]);
  const [customName, customOuter] = Object.entries(
    customResult.definitions.knownPluginSettings
  )[0];
  const customOutput = customOuter.else;
  const customRoot = `#/definitions/knownPluginSettings/${customName}/else`;

  assert.equal(
    customOutput.properties.api.anyOf[0].allOf[0].$ref,
    `${customRoot}/customDefs/Api`
  );
  assert.equal(customOutput.customDefs.Api.required, undefined);
  assert.deepEqual(customOutput.customDefs.Api.properties.endpoint.anyOf[0], {
    type: 'string',
  });
  assert.deepEqual(customOutput.customDefs.Api.properties.endpoint.anyOf[1].properties.$value, {
    type: 'string',
  });

  const standardContainerSchema = {
    type: 'object',
    additionalProperties: { type: 'string' },
    properties: {
      endpoint: { $ref: '#/additionalProperties' },
    },
  };
  const standardResult = updateValuesSchema(chartSchema, [
    { name: 'standard-container-ref', headlamp: { settingsSchema: standardContainerSchema } },
  ]);
  const [standardName, standardOuter] = Object.entries(
    standardResult.definitions.knownPluginSettings
  )[0];
  const standardOutput = standardOuter.else;
  assert.equal(
    standardOutput.properties.endpoint.anyOf[0].$ref,
    `#/definitions/knownPluginSettings/${standardName}/else/additionalProperties/anyOf/0`
  );
  assert.deepEqual(standardOutput.additionalProperties.anyOf[0], { type: 'string' });

  const wrapperSchema = {
    type: 'object',
    properties: {
      options: {
        type: 'object',
        additionalProperties: true,
        properties: {
          endpoint: { type: 'string' },
        },
      },
    },
  };
  const wrapperResult = updateValuesSchema(chartSchema, [
    { name: 'wrapper-discrimination', headlamp: { settingsSchema: wrapperSchema } },
  ]);
  const [, wrapperOuter] = Object.entries(wrapperResult.definitions.knownPluginSettings)[0];
  const wrapperValue = wrapperOuter.else.properties.options;
  assert.equal(wrapperValue.anyOf[0].allOf[1].not.required[0], '$value');
  assert.equal(wrapperValue.anyOf[0].allOf[1].not.type, 'object');
  assert.deepEqual(wrapperValue.anyOf[1].properties.$value, wrapperValue.anyOf[0].allOf[0]);

  const unrestrictedSchema = {
    type: 'object',
    properties: {
      typeless: {},
      booleanSchema: true,
    },
  };
  const unrestrictedResult = updateValuesSchema(chartSchema, [
    { name: 'unrestricted-wrapper', headlamp: { settingsSchema: unrestrictedSchema } },
  ]);
  const [, unrestrictedOuter] = Object.entries(
    unrestrictedResult.definitions.knownPluginSettings
  )[0];
  assert.equal(
    unrestrictedOuter.else.properties.typeless.anyOf[0].allOf[1].not.type,
    'object'
  );
  assert.equal(
    unrestrictedOuter.else.properties.booleanSchema.anyOf[0].allOf[1].not.type,
    'object'
  );

  const partialDefaultsSchema = {
    type: 'object',
    minProperties: 2,
    properties: {
      first: { type: 'string', default: 'one' },
      second: { type: 'string', default: 'two' },
    },
  };
  const partialDefaultsResult = updateValuesSchema(chartSchema, [
    { name: 'partial-defaults', headlamp: { settingsSchema: partialDefaultsSchema } },
  ]);
  const [, partialDefaultsOuter] = Object.entries(
    partialDefaultsResult.definitions.knownPluginSettings
  )[0];
  assert.equal(partialDefaultsOuter.else.minProperties, undefined);

  const nullableObjectSchema = {
    type: 'object',
    properties: {
      options: {
        type: ['object', 'null'],
        properties: {
          endpoint: { type: 'string' },
        },
      },
    },
  };
  const nullableObjectResult = updateValuesSchema(chartSchema, [
    { name: 'nullable-object', headlamp: { settingsSchema: nullableObjectSchema } },
  ]);
  const [, nullableObjectOuter] = Object.entries(
    nullableObjectResult.definitions.knownPluginSettings
  )[0];
  const nullablePlain = nullableObjectOuter.else.properties.options.anyOf[0];
  assert.equal(nullablePlain.allOf[1].not.type, 'object');
});

test('handles 1-segment custom targets, multi-level containers, embedded $id stripping, empty-key pointers, and root definitions precedence', () => {
  const chartSchema = {
    properties: {
      pluginsManager: {
        properties: {
          config: {
            properties: {
              plugins: { items: { allOf: [] } },
            },
          },
        },
      },
      config: { properties: { settings: {} } },
    },
  };

  const complexSchema = {
    type: 'object',
    definitions: {
      real: { type: 'string' },
      '': { type: 'number' },
    },
    alias: {
      $id: 'https://attacker.example/alias.json',
      type: 'object',
      properties: {
        id: { type: 'string' },
        default: { $ref: '#/definitions/real' },
      },
    },
    components: {
      $id: 'https://attacker.example/base.json',
      schemas: {
        id: { type: 'string' },
        nested: { $ref: '#/definitions/real' },
      },
    },
    properties: {
      a: { $ref: '#/alias' },
      b: { $ref: '#/components/schemas/nested' },
      c: { $ref: '#/definitions/' },
    },
  };

  assert.doesNotThrow(() => assertSettingsSchema(complexSchema, 'complex/package.json'));
  const complexResult = updateValuesSchema(chartSchema, [
    { name: 'complex-plugin', headlamp: { settingsSchema: complexSchema } },
  ]);
  const [complexName, complexOuter] = Object.entries(
    complexResult.definitions.knownPluginSettings
  )[0];
  const complexOut = complexOuter.else;
  const complexRootRef = `#/definitions/knownPluginSettings/${complexName}/else`;

  assert.equal(complexOut.alias.$id, undefined);
  assert.deepEqual(complexOut.alias.properties.id.anyOf[0], { type: 'string' });
  assert.equal(
    complexOut.alias.properties.default.anyOf[0].$ref,
    `${complexRootRef}/definitions/real`
  );
  assert.equal(complexOut.components.$id, undefined);
  assert.deepEqual(complexOut.components.schemas.id, { type: 'string' });
  assert.equal(complexOut.components.schemas.nested.$ref, `${complexRootRef}/definitions/real`);
  assert.equal(complexOut.properties.c.anyOf[0].$ref, `${complexRootRef}/definitions/`);

  // Root $ref target that defines its own nested definitions must still keep document-root definitions.
  const nestedDefsRoot = {
    $ref: '#/definitions/root',
    definitions: {
      root: {
        type: 'object',
        properties: {
          a: { $ref: '#/definitions/shared' },
          b: { $ref: '#/definitions/root/definitions/local' },
        },
        definitions: {
          local: { type: 'number' },
        },
      },
      shared: { type: 'string' },
    },
  };
  assert.doesNotThrow(() => assertSettingsSchema(nestedDefsRoot, 'nested-defs/package.json'));
  const nestedResult = updateValuesSchema(chartSchema, [
    { name: 'nested-defs-plugin', headlamp: { settingsSchema: nestedDefsRoot } },
  ]);
  const [nestedName, nestedOuter] = Object.entries(nestedResult.definitions.knownPluginSettings)[0];
  const nestedOut = nestedOuter.else;
  const nestedRootRef = `#/definitions/knownPluginSettings/${nestedName}/else`;

  assert.deepEqual(nestedOut.definitions.shared, { type: 'string' });
  assert.deepEqual(nestedOut.definitions.root.definitions.local, { type: 'number' });
  assert.equal(nestedOut.properties.a.anyOf[0].$ref, `${nestedRootRef}/definitions/shared`);
  assert.equal(
    nestedOut.properties.b.anyOf[0].$ref,
    `${nestedRootRef}/definitions/root/definitions/local`
  );
});

test('rejects references that resolve outside an imported schema', () => {
  assert.throws(
    () =>
      assertSettingsSchema(
        {
          type: 'object',
          properties: {
            endpoint: { $ref: 'https://example.test/schema.json' },
          },
        },
        'plugin/package.json'
      ),
    /external JSON Schema references/
  );
  assert.throws(
    () =>
      assertSettingsSchema(
        {
          type: 'object',
          properties: {
            endpoint: { $ref: '#/definitions/missing' },
          },
        },
        'plugin/package.json'
      ),
    /not local/
  );
});

test('check mode uses committed schema metadata without network access', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network must not be used by --check');
  };
  try {
    await sync({ check: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sync includes boolean false schemas and rejects null settingsSchema', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'headlamp-sync-schema-'));
  try {
    const baseChartSchema = {
      definitions: { knownPluginSettings: {} },
      properties: {
        pluginsManager: {
          properties: {
            config: {
              properties: {
                plugins: { items: { allOf: [] } },
              },
            },
          },
        },
        config: { properties: { settings: {} } },
      },
    };
    const schemaPath = path.join(tempDir, 'values.schema.json');
    const closedPkgPath = path.join(tempDir, 'closed-package.json');
    const nullPkgPath = path.join(tempDir, 'null-package.json');
    const sourcesPath = path.join(tempDir, 'sources.json');

    await writeFile(schemaPath, `${JSON.stringify(baseChartSchema, null, 2)}\n`);
    await writeFile(
      closedPkgPath,
      JSON.stringify({ name: 'closed-plugin', headlamp: { settingsSchema: false } })
    );
    await writeFile(sourcesPath, JSON.stringify({ sources: [{ packageJson: closedPkgPath }] }));

    await sync({ sourcesPath, schemaPath });
    const updated = JSON.parse(await readFile(schemaPath, 'utf8'));
    assert.deepEqual(Object.values(updated.definitions.knownPluginSettings), [false]);

    await writeFile(
      nullPkgPath,
      JSON.stringify({ name: 'null-plugin', headlamp: { settingsSchema: null } })
    );
    await writeFile(sourcesPath, JSON.stringify({ sources: [{ packageJson: nullPkgPath }] }));
    await assert.rejects(() => sync({ sourcesPath, schemaPath }), /must be a JSON Schema/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('chart plugin names use the same single-character-safe grammar as pluginctl', async () => {
  const schema = JSON.parse(
    await readFile(new URL('../values.schema.json', import.meta.url), 'utf8')
  );
  const pluginItem = schema.properties.pluginsManager.properties.config.properties.plugins.items;
  const namePattern = pluginItem.properties.name.pattern;
  const dependencyPattern = pluginItem.properties.dependencies.items.pattern;

  for (const pattern of [namePattern, dependencyPattern]) {
    assert.ok(new RegExp(pattern).test('x'));
    assert.ok(new RegExp(pattern).test('valid_plugin-9'));
    assert.ok(!new RegExp(pattern).test('plugin-'));
    assert.ok(!new RegExp(pattern).test('-plugin'));
    assert.ok(!new RegExp(pattern).test(''));
  }
});

test('chart plugin versions use complete canonical SemVer', async () => {
  const schema = JSON.parse(
    await readFile(new URL('../values.schema.json', import.meta.url), 'utf8')
  );
  const versionPattern =
    schema.properties.pluginsManager.properties.config.properties.plugins.items.properties.version
      .pattern;
  const version = new RegExp(versionPattern);

  for (const valid of [
    '0.0.0',
    '1.2.3',
    '12.34.56',
    '1.2.3-alpha',
    '1.2.3-alpha.1',
    '1.2.3-0',
    '1.2.3+build.001',
    '1.2.3-rc.1+build.42',
  ]) {
    assert.ok(version.test(valid), valid);
  }

  for (const invalid of [
    '1.2.3junk',
    '1.2.3.4',
    '1.2',
    '1',
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '1.2.3-01',
    '1.2.3-',
    '1.2.3+',
    '1.2.3-alpha..1',
    '1.2.3+build..1',
    'v1.2.3',
    '=1.2.3',
    '^1.2.3',
    '1.2.3 ',
    ' 1.2.3',
  ]) {
    assert.ok(!version.test(invalid), invalid);
  }
});
