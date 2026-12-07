#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '../../..');
const defaultSourcesPath = path.join(
  repoRoot,
  'charts/headlamp/plugin-settings-schema-sources.json'
);
const defaultSchemaPath = path.join(repoRoot, 'charts/headlamp/values.schema.json');

async function readJson(location) {
  const filename = path.isAbsolute(location) ? location : path.join(repoRoot, location);
  return JSON.parse(await readFile(filename, 'utf8'));
}

async function refreshPackageMetadata(source) {
  if (!source.upstream) {
    return;
  }
  const response = await fetch(source.upstream, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`${source.upstream}: HTTP ${response.status}`);
  }
  const packageJson = await response.json();
  const metadata = {
    name: packageJson.name,
    ...(packageJson.headlamp ? { headlamp: packageJson.headlamp } : {}),
  };
  const filename = path.isAbsolute(source.packageJson)
    ? source.packageJson
    : path.join(repoRoot, source.packageJson);
  await writeFile(filename, `${JSON.stringify(metadata, null, 2)}\n`);
}

export function assertSettingsSchema(schema, source) {
  if (
    typeof schema !== 'boolean' &&
    (!schema || typeof schema !== 'object' || Array.isArray(schema))
  ) {
    throw new Error(`${source}: headlamp.settingsSchema must be a JSON Schema`);
  }

  const visit = value => {
    if (!value || typeof value !== 'object') {
      return;
    }
    if (typeof value.$ref === 'string') {
      const reference = value.$ref;
      if (reference !== '#' && !reference.startsWith('#/')) {
        throw new Error(`${source}: external JSON Schema references are not supported`);
      }
      let target = schema;
      for (const encodedPart of reference.slice(2).split('/')) {
        if (reference === '#') {
          break;
        }
        if (!encodedPart) {
          continue;
        }
        const part = encodedPart.replaceAll('~1', '/').replaceAll('~0', '~');
        if (!target || typeof target !== 'object' || !Object.hasOwn(target, part)) {
          throw new Error(`${source}: JSON Schema reference ${reference} is not local`);
        }
        target = target[part];
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(schema);
}

function rebaseLocalReference(reference, rootReference) {
  if (reference === '#') {
    return rootReference;
  }
  return reference.startsWith('#/') ? `${rootReference}${reference.slice(1)}` : reference;
}

function rebaseLocalReferences(value, rootReference) {
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => rebaseLocalReferences(item, rootReference));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === '$ref' && typeof item === 'string'
        ? rebaseLocalReference(item, rootReference)
        : rebaseLocalReferences(item, rootReference),
    ])
  );
}

function resolveRootReference(schema, document = schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }
  const seen = new Set();
  let resolved = schema;
  while (
    resolved &&
    typeof resolved === 'object' &&
    !Array.isArray(resolved) &&
    typeof resolved.$ref === 'string' &&
    resolved.$ref !== '#' &&
    !seen.has(resolved.$ref)
  ) {
    const reference = resolved.$ref;
    seen.add(reference);
    let target = document;
    for (const encodedPart of reference.slice(2).split('/')) {
      const part = encodedPart.replaceAll('~1', '/').replaceAll('~0', '~');
      target = target[part];
    }
    if (target === undefined) {
      return resolved;
    }
    resolved = target;
  }
  if (resolved === schema) {
    return schema;
  }
  const result = structuredClone(resolved);
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if (document.definitions && !result.definitions) {
      result.definitions = structuredClone(document.definitions);
    }
    if (document.$defs && !result.$defs) {
      result.$defs = structuredClone(document.$defs);
    }
  }
  return result;
}

function administrativeValue(schema) {
  return {
    anyOf: [
      schema,
      {
        type: 'object',
        required: ['$value'],
        additionalProperties: false,
        properties: {
          $value: schema,
          $display: { enum: ['normal', 'disabled', 'hidden'] },
          $clusterDefined: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
    ],
  };
}

function adminSettingsSchema(schema, stripRequired = true, rootReference, document = schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }

  const resolved = resolveRootReference(schema, document);
  const result = rootReference
    ? rebaseLocalReferences(structuredClone(resolved), rootReference)
    : structuredClone(resolved);
  if (stripRequired) {
    delete result.required;
  }
  if (resolved.properties) {
    result.properties = Object.fromEntries(
      Object.entries(resolved.properties).map(([name, property]) => [
        name,
        administrativeValue(result.properties?.[name] ?? property),
      ])
    );
  }
  if (resolved.additionalProperties && typeof resolved.additionalProperties === 'object') {
    result.additionalProperties = administrativeValue(result.additionalProperties);
  }
  if (resolved.patternProperties) {
    result.patternProperties = Object.fromEntries(
      Object.entries(resolved.patternProperties).map(([pattern, property]) => [
        pattern,
        administrativeValue(result.patternProperties?.[pattern] ?? property),
      ])
    );
  }
  for (const keyword of ['allOf']) {
    if (Array.isArray(resolved[keyword])) {
      result[keyword] = resolved[keyword].map(value =>
        adminSettingsSchema(value, true, rootReference, document)
      );
    }
  }
  for (const keyword of ['anyOf', 'oneOf']) {
    if (Array.isArray(resolved[keyword])) {
      result[keyword] = resolved[keyword].map(value =>
        adminSettingsSchema(value, false, rootReference, document)
      );
    }
  }
  for (const keyword of ['not', 'if']) {
    if (resolved[keyword] && typeof resolved[keyword] === 'object') {
      result[keyword] = adminSettingsSchema(resolved[keyword], false, rootReference, document);
    }
  }
  for (const keyword of ['then', 'else']) {
    if (resolved[keyword] && typeof resolved[keyword] === 'object') {
      result[keyword] = adminSettingsSchema(resolved[keyword], true, rootReference, document);
    }
  }
  return result;
}

export function updateValuesSchema(valuesSchema, packages) {
  const pluginItems =
    valuesSchema.properties.pluginsManager.properties.config.properties.plugins.items;
  const schemas = {};
  const conditions = [];
  const explicitSettings = valuesSchema.properties.config.properties.settings;
  explicitSettings.properties ??= {};
  explicitSettings.properties.defaults ??= { type: 'object' };
  explicitSettings.properties.defaults.properties ??= {};
  explicitSettings.properties.defaults.properties.plugins ??= { type: 'object' };
  explicitSettings.properties.defaults.properties.plugins.properties ??= {};

  const explicitPluginSettings = explicitSettings.properties.defaults.properties.plugins.properties;
  for (const [name, settings] of Object.entries(explicitPluginSettings)) {
    if (
      typeof settings?.$ref === 'string' &&
      settings.$ref.startsWith('#/definitions/knownPluginSettings/')
    ) {
      delete explicitPluginSettings[name];
    }
  }

  for (const packageJson of [...packages].sort((a, b) => a.name.localeCompare(b.name))) {
    const pluginName = packageJson.pluginManagerName ?? packageJson.name;
    const hasAlias = pluginName !== packageJson.name;
    const schemaName = `plugin_${createHash('sha256')
      .update(pluginName)
      .digest('hex')
      .slice(0, 12)}`;
    schemas[schemaName] = adminSettingsSchema(
      packageJson.headlamp.settingsSchema,
      true,
      `#/definitions/knownPluginSettings/${schemaName}`
    );
    conditions.push({
      if: {
        anyOf: [
          {
            properties: { name: { const: pluginName } },
            required: ['name'],
            not: { required: ['settingsName'] },
          },
          {
            properties: { settingsName: { const: packageJson.name } },
            required: ['settingsName'],
          },
        ],
      },
      then: {
        properties: {
          ...(hasAlias ? { settingsName: { const: packageJson.name } } : {}),
          settings: { $ref: `#/definitions/knownPluginSettings/${schemaName}` },
        },
        ...(hasAlias ? { dependencies: { settings: ['settingsName'] } } : {}),
      },
    });

    explicitPluginSettings[packageJson.name] = {
      $ref: `#/definitions/knownPluginSettings/${schemaName}`,
    };
  }

  valuesSchema.definitions ??= {};
  valuesSchema.definitions.knownPluginSettings = schemas;
  pluginItems.allOf = conditions;
  return valuesSchema;
}

function replacePropertyValue(source, property, value, fromIndex = 0) {
  const propertyIndex = source.indexOf(`"${property}"`, fromIndex);
  if (propertyIndex === -1) {
    throw new Error(`values.schema.json is missing the generated "${property}" field`);
  }
  const colonIndex = source.indexOf(':', propertyIndex);
  let valueStart = colonIndex + 1;
  while (/\s/.test(source[valueStart])) {
    valueStart += 1;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let valueEnd = valueStart;
  for (; valueEnd < source.length; valueEnd += 1) {
    const character = source[valueEnd];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
    } else if (character === '{' || character === '[') {
      depth += 1;
    } else if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0) {
        valueEnd += 1;
        break;
      }
    }
  }

  const lineStart = source.lastIndexOf('\n', propertyIndex) + 1;
  const indentation = source.slice(lineStart, propertyIndex);
  const replacement = JSON.stringify(value, null, 2).replaceAll('\n', `\n${indentation}`);
  return `${source.slice(0, valueStart)}${replacement}${source.slice(valueEnd)}`;
}

export async function sync({
  sourcesPath = defaultSourcesPath,
  schemaPath = defaultSchemaPath,
  check = false,
  refresh = false,
}) {
  const sourceList = await readJson(sourcesPath);
  const packages = [];

  if (check && refresh) {
    throw new Error('--check and --refresh cannot be used together');
  }

  for (const source of sourceList.sources) {
    if (refresh) {
      await refreshPackageMetadata(source);
    }
    const packageJson = await readJson(source.packageJson);
    if (!packageJson.headlamp?.settingsSchema) {
      console.warn(
        `${source.packageJson}: ${packageJson.name} does not provide headlamp.settingsSchema`
      );
      continue;
    }
    assertSettingsSchema(packageJson.headlamp.settingsSchema, source.packageJson);
    packages.push({
      ...packageJson,
      pluginManagerName: source.pluginName ?? packageJson.name,
    });
  }

  const schemaFilename = path.isAbsolute(schemaPath) ? schemaPath : path.join(repoRoot, schemaPath);
  const originalSchemaSource = await readFile(schemaFilename, 'utf8');
  const valuesSchema = updateValuesSchema(JSON.parse(originalSchemaSource), packages);
  let schemaSource = replacePropertyValue(
    originalSchemaSource,
    'knownPluginSettings',
    valuesSchema.definitions.knownPluginSettings
  );
  schemaSource = replacePropertyValue(
    schemaSource,
    'allOf',
    valuesSchema.properties.pluginsManager.properties.config.properties.plugins.items.allOf,
    schemaSource.indexOf('"pluginsManager"')
  );
  schemaSource = replacePropertyValue(
    schemaSource,
    'settings',
    valuesSchema.properties.config.properties.settings,
    schemaSource.indexOf('"config"')
  );
  if (check) {
    if (schemaSource !== originalSchemaSource) {
      throw new Error(
        `${schemaFilename} is out of date; run npm run plugins:sync-settings-schemas`
      );
    }
    console.log(`Settings schemas for ${packages.length} plugins are up to date`);
    return;
  }
  await writeFile(schemaFilename, schemaSource);
  console.log(`Synced settings schemas for ${packages.length} plugins`);
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const sourcesIndex = process.argv.indexOf('--sources');
  const schemaIndex = process.argv.indexOf('--schema');
  sync({
    sourcesPath: sourcesIndex === -1 ? undefined : path.resolve(process.argv[sourcesIndex + 1]),
    schemaPath: schemaIndex === -1 ? undefined : path.resolve(process.argv[schemaIndex + 1]),
    check: process.argv.includes('--check'),
    refresh: process.argv.includes('--refresh'),
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
