import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
  assert.equal(knownSchema.required, undefined);
  assert.deepEqual(knownSchema.properties.endpoint.anyOf[0], { type: 'string' });
  assert.deepEqual(knownSchema.properties.endpoint.anyOf[1].properties.$value, {
    type: 'string',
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
  const settingsSchema = Object.values(result.definitions.knownPluginSettings)[0];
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
  const [schemaName, schema] = generated;
  const rootReference = `#/definitions/knownPluginSettings/${schemaName}`;

  assert.equal(
    schema.additionalProperties.anyOf[0].$ref,
    `${rootReference}/definitions/clusterConfig`
  );
  assert.equal(
    schema.additionalProperties.anyOf[1].properties.$value.$ref,
    `${rootReference}/definitions/clusterConfig`
  );
  assert.deepEqual(schema.definitions.clusterConfig.properties.endpoint, { type: 'string' });
  assert.deepEqual(schema.allOf[0].properties.cluster.anyOf[0], {
    type: 'string',
  });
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
