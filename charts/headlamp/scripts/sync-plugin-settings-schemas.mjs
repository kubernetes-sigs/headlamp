#!/usr/bin/env node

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

const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  'definitions',
  '$defs',
  'dependentSchemas',
]);
const DEPENDENCIES_KEYWORD = 'dependencies';
const SCHEMA_CHILD_KEYWORDS = new Set([
  'additionalProperties',
  'additionalItems',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
]);
const SCHEMA_ARRAY_KEYWORDS = new Set(['allOf', 'anyOf', 'oneOf']);
const EMBEDDED_SCHEMA_METADATA_KEYWORDS = new Set(['$id', 'id', '$schema']);
const DATA_LITERAL_KEYWORDS = new Set(['const', 'default', 'enum', 'examples']);
const ROOT_VALIDATION_KEYWORDS = new Set([
  ...SCHEMA_CHILD_KEYWORDS,
  ...SCHEMA_ARRAY_KEYWORDS,
  ...DATA_LITERAL_KEYWORDS,
  'properties',
  'patternProperties',
  'dependencies',
  'dependentSchemas',
  'dependentRequired',
  'items',
  'required',
  'type',
  'format',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
]);

/**
 * Checks for a non-null, non-array object.
 * @param {unknown} value Value to inspect.
 * @returns {value is Record<string, unknown>} Whether value is a plain object.
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Checks the accepted JSON Schema Draft 7 root shapes.
 * @param {unknown} value Candidate schema.
 * @returns {boolean} True for boolean or object schemas.
 */
function isJsonSchema(value) {
  return typeof value === 'boolean' || isPlainObject(value);
}

/**
 * Encodes RFC 6901 tokens.
 * @param {string[]} tokens Decoded pointer tokens.
 * @returns {string} Encoded pointer fragment.
 */
function encodePointerTokens(tokens) {
  if (tokens.length === 0) {
    return '#';
  }
  return `#/${tokens.map(token => token.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`;
}

/**
 * Parses one supported local reference.
 * @param {unknown} reference Reference string to parse.
 * @returns {string[] | undefined} Decoded tokens or undefined when invalid.
 */
function parseLocalPointer(reference) {
  if (reference === '#') {
    return [];
  }
  if (typeof reference !== 'string' || !reference.startsWith('#/')) {
    return undefined;
  }
  // Reject percent-encoded slashes because RFC 6901 Section 6 (Helm) decodes
  // fragments before splitting while AJV decodes per segment; require ~1.
  if (/%2f/i.test(reference)) {
    return undefined;
  }
  let decodedFragment;
  try {
    decodedFragment = decodeURIComponent(reference.slice(1));
  } catch {
    return undefined;
  }
  if (!decodedFragment.startsWith('/')) {
    return undefined;
  }
  return decodedFragment
    .slice(1)
    .split('/')
    .map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/**
 * Looks up a pointer in one schema document.
 * @param {string[]} tokens Decoded pointer tokens.
 * @param {object | boolean} rootSchema Document root.
 * @returns {unknown} Located value, or undefined.
 */
function lookupPointerTokens(tokens, rootSchema) {
  let target = rootSchema;
  for (const part of tokens) {
    if (!target || typeof target !== 'object' || !Object.hasOwn(target, part)) {
      return undefined;
    }
    target = target[part];
  }
  return target;
}

/**
 * Classifies a pointer target as schema, map, data, or container.
 * @param {string[]} tokens Pointer tokens.
 * @param {object | boolean} rootSchema Schema document.
 * @returns {{exists: boolean, kind?: string}} Target classification.
 */
function classifyPointerTarget(tokens, rootSchema) {
  let current = rootSchema;
  let kind = 'schema';

  for (let index = 0; index < tokens.length; index += 1) {
    const part = tokens[index];
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) {
      return { exists: false };
    }
    if (
      kind === 'schema' &&
      index > 0 &&
      isPlainObject(current) &&
      typeof current.$ref === 'string'
    ) {
      return { exists: true, entersRefSibling: true, keyword: part };
    }
    const next = current[part];

    if (kind === 'schema') {
      if (DATA_LITERAL_KEYWORDS.has(part)) {
        return { exists: true, entersDataLiteral: true, keyword: part };
      }
      if (SCHEMA_MAP_KEYWORDS.has(part)) {
        kind = 'schemaMap';
      } else if (part === DEPENDENCIES_KEYWORD) {
        kind = 'dependenciesMap';
      } else if (SCHEMA_ARRAY_KEYWORDS.has(part)) {
        kind = 'schemaArray';
      } else if (SCHEMA_CHILD_KEYWORDS.has(part)) {
        kind = 'schema';
      } else if (part === 'items') {
        kind = Array.isArray(next) ? 'schemaArray' : 'schema';
      } else if (part === 'dependentRequired' || part === 'required') {
        return { exists: true, entersDataLiteral: true, keyword: part };
      } else {
        kind = 'custom';
      }
    } else if (kind === 'schemaMap') {
      kind = 'schema';
    } else if (kind === 'dependenciesMap') {
      if (Array.isArray(next)) {
        return { exists: true, entersDataLiteral: true, keyword: DEPENDENCIES_KEYWORD };
      }
      kind = 'schema';
    } else if (kind === 'schemaArray') {
      kind = 'schema';
    } else {
      kind = 'custom';
    }
    current = next;
  }

  return {
    exists: true,
    entersDataLiteral: false,
    entersRefSibling: false,
    targetsContainerMap:
      kind === 'schemaMap' || kind === 'dependenciesMap' || kind === 'schemaArray',
    target: current,
  };
}

/**
 * Collects and validates schema nodes reachable from the root.
 * @param {object | boolean} rootSchema Public plugin schema.
 * @param {string} source Source label used in errors.
 * @param {string | undefined} allowedRootReference Root wrapper reference.
 * @returns {void}
 */
function collectReachableSchemaGraph(rootSchema, source, allowedRootReference) {
  const schemaPaths = new Set();
  const dataLiteralPaths = new Set();
  const referencedRootContainers = new Set();
  const visitedStates = new Set();
  const queue = [];

  const enqueueSchema = (node, tokens, arrayItem = false) => {
    const pointer = encodePointerTokens(tokens);
    const state = `${pointer}\0${arrayItem ? 'array' : 'schema'}`;
    if (visitedStates.has(state)) {
      return;
    }
    if (!isJsonSchema(node)) {
      if (source) {
        throw new Error(`${source}: JSON Schema at ${pointer} must be an object or boolean`);
      }
      return;
    }
    if (isPlainObject(node)) {
      if (Object.hasOwn(node, 'const') && node.const && typeof node.const === 'object') {
        if (source) {
          throw new Error(
            `${source}: object-valued const constraints cannot be synchronized with admin wrappers`
          );
        }
      }
      if (
        Array.isArray(node.enum) &&
        node.enum.some(value => Boolean(value) && typeof value === 'object')
      ) {
        if (source) {
          throw new Error(
            `${source}: object-valued enum constraints cannot be synchronized with admin wrappers`
          );
        }
      }
    }
    schemaPaths.add(pointer);
    visitedStates.add(state);
    queue.push({ node, tokens, arrayItem });
  };

  enqueueSchema(rootSchema, []);

  while (queue.length > 0) {
    const { node, tokens, arrayItem } = queue.shift();
    if (!isPlainObject(node)) {
      continue;
    }

    if (typeof node.$ref === 'string') {
      const reference = node.$ref;
      let localReference = reference;
      if (allowedRootReference) {
        if (reference === allowedRootReference) {
          localReference = '#';
        } else if (reference.startsWith(`${allowedRootReference}/`)) {
          localReference = `#${reference.slice(allowedRootReference.length)}`;
        } else {
          throw new Error(
            `${source}: generated JSON Schema reference ${reference} escapes ${allowedRootReference}`
          );
        }
      }

      if (localReference !== '#' && !localReference.startsWith('#/')) {
        if (source) {
          throw new Error(`${source}: external JSON Schema references are not supported`);
        }
      } else {
        const refTokens = parseLocalPointer(localReference);
        if (!refTokens) {
          if (source) {
            throw new Error(`${source}: JSON Schema reference ${reference} is not local`);
          }
        } else {
          const classified = classifyPointerTarget(refTokens, rootSchema);
          if (!classified.exists) {
            if (source) {
              throw new Error(`${source}: JSON Schema reference ${reference} is not local`);
            }
          } else if (classified.entersDataLiteral) {
            if (source) {
              throw new Error(
                `${source}: JSON Schema reference ${reference} cannot target data keyword "${classified.keyword}"`
              );
            }
          } else if (classified.entersRefSibling) {
            if (source) {
              throw new Error(
                `${source}: JSON Schema reference ${reference} cannot target ignored sibling "${classified.keyword}" of a $ref schema`
              );
            }
          } else if (classified.targetsContainerMap || !isJsonSchema(classified.target)) {
            if (source) {
              throw new Error(
                `${source}: JSON Schema reference ${reference} must target a JSON Schema`
              );
            }
          } else {
            const resolvedTarget = resolveRootReference(
              classified.target,
              rootSchema,
              refTokens
            ).resolved;
            if (arrayItem && schemaCanAcceptObject(resolvedTarget, rootSchema)) {
              if (source) {
                throw new Error(
                  `${source}: array-item references to object schemas are not supported with admin wrappers`
                );
              }
            }
            if (refTokens.length > 0) {
              referencedRootContainers.add(refTokens[0]);
              if (
                !allowedRootReference &&
                typeof rootSchema.$ref === 'string' &&
                ROOT_VALIDATION_KEYWORDS.has(refTokens[0]) &&
                source
              ) {
                throw new Error(
                  `${source}: root $ref schema cannot reference ignored sibling keyword "${refTokens[0]}"`
                );
              }
            }
            enqueueSchema(classified.target, refTokens, arrayItem);
          }
        }
      }
    }

    for (const [key, item] of Object.entries(node)) {
      if (DATA_LITERAL_KEYWORDS.has(key)) {
        dataLiteralPaths.add(encodePointerTokens([...tokens, key]));
        continue;
      }
      if (SCHEMA_CHILD_KEYWORDS.has(key)) {
        const childArrayItem = arrayItem || key === 'contains' || key === 'additionalItems';
        enqueueSchema(item, [...tokens, key], childArrayItem);
      } else if (key === 'items') {
        if (Array.isArray(item)) {
          item.forEach((child, index) =>
            enqueueSchema(child, [...tokens, key, String(index)], true)
          );
        } else {
          enqueueSchema(item, [...tokens, key], true);
        }
      } else if (SCHEMA_ARRAY_KEYWORDS.has(key)) {
        if (!Array.isArray(item)) {
          if (source) {
            throw new Error(`${source}: JSON Schema keyword "${key}" must be an array`);
          }
          continue;
        }
        item.forEach((child, index) =>
          enqueueSchema(child, [...tokens, key, String(index)], arrayItem)
        );
      } else if (SCHEMA_MAP_KEYWORDS.has(key)) {
        if (!isPlainObject(item)) {
          if (source) {
            throw new Error(`${source}: JSON Schema keyword "${key}" must be an object`);
          }
          continue;
        }
        for (const [childKey, childSchema] of Object.entries(item)) {
          enqueueSchema(childSchema, [...tokens, key, childKey], arrayItem);
        }
      } else if (key === DEPENDENCIES_KEYWORD) {
        if (!isPlainObject(item)) {
          if (source) {
            throw new Error(`${source}: JSON Schema keyword "${key}" must be an object`);
          }
          continue;
        }
        for (const [childKey, dep] of Object.entries(item)) {
          if (!Array.isArray(dep)) {
            enqueueSchema(dep, [...tokens, key, childKey], arrayItem);
          }
        }
      }
    }
  }

  if (source) {
    for (const schemaPath of schemaPaths) {
      for (const dataPath of dataLiteralPaths) {
        if (schemaPath === dataPath || schemaPath.startsWith(`${dataPath}/`)) {
          throw new Error(
            `${source}: JSON Schema reference ${schemaPath} cannot target data literal at ${dataPath}`
          );
        }
      }
    }
  }

  return { schemaPaths, dataLiteralPaths, referencedRootContainers };
}

/**
 * Checks a generated administrative wrapper schema.
 * @param {object} generatedSchema Generated schema root.
 * @param {string} rootReference Reference to the wrapped plugin schema.
 * @param {string} source Source label used in errors.
 * @returns {void}
 */
function assertGeneratedAdminSchema(generatedSchema, rootReference, source) {
  if (!isJsonSchema(generatedSchema)) {
    throw new Error(`${source}: generated settings schema must be a JSON Schema`);
  }
  const { dataLiteralPaths } = collectReachableSchemaGraph(generatedSchema, source, rootReference);
  const checkNoMetadata = (value, tokens = []) => {
    if (!value || typeof value !== 'object') {
      return;
    }
    const pointer = encodePointerTokens(tokens);
    if (dataLiteralPaths.has(pointer)) {
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => checkNoMetadata(item, [...tokens, String(index)]));
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (EMBEDDED_SCHEMA_METADATA_KEYWORDS.has(key) && typeof item === 'string') {
        throw new Error(
          `${source}: generated schema at ${pointer} must not contain embedded "${key}"`
        );
      }
      checkNoMetadata(item, [...tokens, key]);
    }
  };
  checkNoMetadata(generatedSchema);
}

/**
 * Validates one plugin schema before chart synchronization.
 * @param {unknown} schema Candidate plugin schema.
 * @param {string} source Source label used in errors.
 * @returns {void}
 */
export function assertSettingsSchema(schema, source) {
  if (!isJsonSchema(schema)) {
    throw new Error(`${source}: headlamp.settingsSchema must be a JSON Schema`);
  }
  collectReachableSchemaGraph(schema, source);
}

/**
 * Remaps pointers into an administrative wrapper.
 * @param {string[]} tokens Original pointer tokens.
 * @param {Set<string>} wrappedPaths Paths moved below the wrapper.
 * @returns {string[]} Remapped pointer tokens.
 */
function remapWrappedPointerTokens(tokens, wrappedPaths) {
  if (!wrappedPaths || wrappedPaths.size === 0 || tokens.length === 0) {
    return tokens;
  }
  const remapped = [];
  for (let index = 0; index < tokens.length; index += 1) {
    remapped.push(tokens[index]);
    const prefix = encodePointerTokens(tokens.slice(0, index + 1));
    if (wrappedPaths.has(prefix)) {
      remapped.push('anyOf', '0');
      if (wrappedPaths.has(`${prefix}\0object`)) {
        remapped.push('allOf', '0');
      }
    }
  }
  return remapped;
}

/**
 * Rebases one local reference for a wrapper root.
 * @param {string} reference Local reference to rewrite.
 * @param {string} rootReference Root reference in the wrapper.
 * @param {Set<string>} wrappedPaths Paths moved by wrapping.
 * @returns {string} Rebased reference.
 */
function rebaseLocalReference(reference, rootReference, wrappedPaths) {
  if (reference === '#') {
    return rootReference;
  }
  const tokens = parseLocalPointer(reference);
  if (!tokens) {
    return reference;
  }
  const targetTokens = remapWrappedPointerTokens(tokens, wrappedPaths);
  const canonicalSuffix = targetTokens
    .map(token =>
      encodeURIComponent(token.replaceAll('~', '~0').replaceAll('/', '~1')).replaceAll('%7E', '~')
    )
    .join('/');
  return `${rootReference}/${canonicalSuffix}`;
}

/**
 * Rewrites every supported local reference below one schema node.
 * @param {unknown} value Schema or data value to inspect.
 * @param {string} rootReference Wrapper root reference.
 * @param {Set<string>} wrappedPaths Paths moved by wrapping.
 * @param {string[]} tokens Current path tokens.
 * @returns {void}
 */
function rebaseLocalReferences(
  value,
  rootReference,
  schemaPaths,
  dataLiteralPaths,
  wrappedPaths,
  tokens = []
) {
  if (!value || typeof value !== 'object') {
    return value;
  }
  const pointer = encodePointerTokens(tokens);
  if (dataLiteralPaths.has(pointer)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      rebaseLocalReferences(item, rootReference, schemaPaths, dataLiteralPaths, wrappedPaths, [
        ...tokens,
        String(index),
      ])
    );
  }
  const isSchemaNode = schemaPaths.has(pointer);
  const entries = [];
  for (const [key, item] of Object.entries(value)) {
    if (EMBEDDED_SCHEMA_METADATA_KEYWORDS.has(key) && typeof item === 'string') {
      continue;
    }
    if (isSchemaNode && key === '$ref' && typeof item === 'string') {
      entries.push([key, rebaseLocalReference(item, rootReference, wrappedPaths)]);
      continue;
    }
    entries.push([
      key,
      rebaseLocalReferences(item, rootReference, schemaPaths, dataLiteralPaths, wrappedPaths, [
        ...tokens,
        key,
      ]),
    ]);
  }
  return Object.fromEntries(entries);
}

/**
 * Resolves chained local root references.
 * @param {unknown} node Starting schema node.
 * @param {object | boolean} rootSchema Complete document.
 * @param {string[]} originTokens Tokens used for the cycle diagnostic.
 * @param {Set<string>} seen References already visited.
 * @returns {unknown} Resolved root node.
 */
function resolveRootReference(node, rootSchema, originTokens = [], seen = new Set()) {
  if (!isPlainObject(node)) {
    return { resolved: node, resolvedTokens: originTokens, seen };
  }
  const visited = new Set(seen);
  let resolved = node;
  let resolvedTokens = originTokens;
  while (
    isPlainObject(resolved) &&
    typeof resolved.$ref === 'string' &&
    resolved.$ref !== '#' &&
    !visited.has(resolved.$ref)
  ) {
    const reference = resolved.$ref;
    visited.add(reference);
    const tokens = parseLocalPointer(reference);
    if (!tokens) {
      return { resolved, resolvedTokens, seen: visited };
    }
    const target = lookupPointerTokens(tokens, rootSchema);
    if (target === undefined) {
      return { resolved, resolvedTokens, seen: visited };
    }
    resolved = target;
    resolvedTokens = tokens;
  }
  if (resolved === node) {
    return { resolved: node, resolvedTokens, seen: visited };
  }
  const result = structuredClone(resolved);
  if (node === rootSchema && isPlainObject(result)) {
    const { referencedRootContainers } = collectReachableSchemaGraph(rootSchema);
    referencedRootContainers.add('definitions');
    referencedRootContainers.add('$defs');
    for (const container of referencedRootContainers) {
      if (ROOT_VALIDATION_KEYWORDS.has(container)) {
        continue;
      }
      if (Object.hasOwn(rootSchema, container)) {
        result[container] = structuredClone(rootSchema[container]);
      }
    }
  }
  return { resolved: result, resolvedTokens, seen: visited };
}

/**
 * Collects paths whose references need wrapper remapping.
 * @param {unknown} node Starting schema node.
 * @param {object | boolean} rootSchema Complete document.
 * @param {string[]} currentTokens Current pointer path.
 * @param {Set<string>} wrappedPaths Accumulated paths.
 * @param {Set<string>} seen Visited schema references.
 * @returns {Set<string>} Paths requiring remapping.
 */
function collectWrappedPaths(
  node,
  rootSchema,
  currentTokens = [],
  wrappedPaths = new Set(),
  seen = new Set()
) {
  if (!isPlainObject(node)) {
    return wrappedPaths;
  }
  if (currentTokens.length === 0) {
    const { schemaPaths, dataLiteralPaths, referencedRootContainers } =
      collectReachableSchemaGraph(node);
    const visitCustomContainer = (value, tokens) => {
      const pointer = encodePointerTokens(tokens);
      if (schemaPaths.has(pointer)) {
        collectWrappedPaths(value, rootSchema, tokens, wrappedPaths, seen);
        return;
      }
      if (dataLiteralPaths.has(pointer) || !value || typeof value !== 'object') {
        return;
      }
      if (Array.isArray(value)) {
        value.forEach((child, index) =>
          visitCustomContainer(child, [...tokens, String(index)])
        );
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        visitCustomContainer(child, [...tokens, key]);
      }
    };
    for (const container of referencedRootContainers) {
      if (
        !SCHEMA_MAP_KEYWORDS.has(container) &&
        !ROOT_VALIDATION_KEYWORDS.has(container) &&
        Object.hasOwn(node, container)
      ) {
        visitCustomContainer(node[container], [container]);
      }
    }
  }
  const { resolved, seen: nextSeen } = resolveRootReference(node, rootSchema, currentTokens, seen);
  if (!isPlainObject(resolved)) {
    return wrappedPaths;
  }
  if (isPlainObject(resolved.properties)) {
    for (const [name, property] of Object.entries(resolved.properties)) {
      const propertyTokens = [...currentTokens, 'properties', name];
      const propertyPath = encodePointerTokens(propertyTokens);
      wrappedPaths.add(propertyPath);
      if (schemaCanAcceptObject(property, rootSchema)) {
        wrappedPaths.add(`${propertyPath}\0object`);
      }
      if (!isPlainObject(property) || typeof property.$ref !== 'string') {
        collectWrappedPaths(property, rootSchema, propertyTokens, wrappedPaths, nextSeen);
      }
    }
  }
  if (isPlainObject(resolved.additionalProperties)) {
    const propertyTokens = [...currentTokens, 'additionalProperties'];
    const propertyPath = encodePointerTokens(propertyTokens);
    wrappedPaths.add(propertyPath);
    if (schemaCanAcceptObject(resolved.additionalProperties, rootSchema)) {
      wrappedPaths.add(`${propertyPath}\0object`);
    }
    if (typeof resolved.additionalProperties.$ref !== 'string') {
      collectWrappedPaths(
        resolved.additionalProperties,
        rootSchema,
        propertyTokens,
        wrappedPaths,
        nextSeen
      );
    }
  }
  if (isPlainObject(resolved.patternProperties)) {
    for (const [pattern, property] of Object.entries(resolved.patternProperties)) {
      const propertyTokens = [...currentTokens, 'patternProperties', pattern];
      const propertyPath = encodePointerTokens(propertyTokens);
      wrappedPaths.add(propertyPath);
      if (schemaCanAcceptObject(property, rootSchema)) {
        wrappedPaths.add(`${propertyPath}\0object`);
      }
      if (!isPlainObject(property) || typeof property.$ref !== 'string') {
        collectWrappedPaths(property, rootSchema, propertyTokens, wrappedPaths, nextSeen);
      }
    }
  }
  for (const keyword of ['definitions', '$defs']) {
    if (isPlainObject(resolved[keyword])) {
      for (const [name, definition] of Object.entries(resolved[keyword])) {
        if (!isPlainObject(definition) || typeof definition.$ref !== 'string') {
          collectWrappedPaths(
            definition,
            rootSchema,
            [...currentTokens, keyword, name],
            wrappedPaths,
            nextSeen
          );
        }
      }
    }
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    if (Array.isArray(resolved[keyword])) {
      resolved[keyword].forEach((child, index) =>
        collectWrappedPaths(
          child,
          rootSchema,
          [...currentTokens, keyword, String(index)],
          wrappedPaths,
          nextSeen
        )
      );
    }
  }
  for (const keyword of ['not', 'if', 'then', 'else']) {
    if (isPlainObject(resolved[keyword])) {
      collectWrappedPaths(
        resolved[keyword],
        rootSchema,
        [...currentTokens, keyword],
        wrappedPaths,
        nextSeen
      );
    }
  }
  if (isPlainObject(resolved.dependencies)) {
    for (const [name, dep] of Object.entries(resolved.dependencies)) {
      if (isPlainObject(dep)) {
        collectWrappedPaths(
          dep,
          rootSchema,
          [...currentTokens, 'dependencies', name],
          wrappedPaths,
          nextSeen
        );
      }
    }
  }
  if (isPlainObject(resolved.dependentSchemas)) {
    for (const [name, dep] of Object.entries(resolved.dependentSchemas)) {
      if (isPlainObject(dep)) {
        collectWrappedPaths(
          dep,
          rootSchema,
          [...currentTokens, 'dependentSchemas', name],
          wrappedPaths,
          nextSeen
        );
      }
    }
  }
  return wrappedPaths;
}

/**
 * Tests whether a schema can accept an object directly or through references/combinators.
 * @param {unknown} schema Candidate schema.
 * @param {object | boolean} rootSchema Complete schema document.
 * @param {Set<string>} seen References already inspected.
 * @returns {boolean} Whether an object value can satisfy this schema.
 */
function schemaCanAcceptObject(schema, rootSchema, seen = new Set()) {
  if (schema === true) {
    return true;
  }
  if (!isPlainObject(schema)) {
    return false;
  }
  if (typeof schema.$ref === 'string') {
    const tokens = parseLocalPointer(schema.$ref);
    const key = tokens ? schema.$ref : '';
    if (tokens && !seen.has(key)) {
      const nextSeen = new Set(seen);
      nextSeen.add(key);
      const target = lookupPointerTokens(tokens, rootSchema);
      if (schemaCanAcceptObject(target, rootSchema, nextSeen)) {
        return true;
      }
    }
  }
  if (
    schema.type === 'object' ||
    (Array.isArray(schema.type) && schema.type.includes('object')) ||
    isPlainObject(schema.properties) ||
    isPlainObject(schema.patternProperties) ||
    isPlainObject(schema.additionalProperties)
  ) {
    return true;
  }
  if (schema.type !== undefined) {
    return false;
  }
  if (Object.hasOwn(schema, 'const')) {
    return isPlainObject(schema.const);
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.some(value => isPlainObject(value));
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.every(branch => schemaCanAcceptObject(branch, rootSchema, seen));
  }
  for (const keyword of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[keyword])) {
      return schema[keyword].some(branch => schemaCanAcceptObject(branch, rootSchema, seen));
    }
  }
  return typeof schema.$ref !== 'string';
}

/**
 * Adds the direct-value and `$value` alternatives for one administrator-controlled field.
 * @param {unknown} schema Validated direct-value schema.
 * @param {boolean} acceptsObject Whether direct object values require wrapper discrimination.
 * @returns {object} Administrative field schema.
 */
function administrativeValue(schema, acceptsObject = false) {
  const plainValue = acceptsObject
    ? { allOf: [schema, { not: { type: 'object', required: ['$value'] } }] }
    : schema;
  return {
    anyOf: [
      plainValue,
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

/**
 * Removes schema identity metadata outside literal data values.
 * @param {unknown} value Value to sanitize in place.
 * @param {Set<string>} dataLiteralPaths Pointer paths containing data.
 * @param {string[]} tokens Current pointer tokens.
 * @returns {void}
 */
function stripEmbeddedMetadata(value, dataLiteralPaths, tokens = []) {
  if (!value || typeof value !== 'object') {
    return value;
  }
  const pointer = encodePointerTokens(tokens);
  if (dataLiteralPaths.has(pointer)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      stripEmbeddedMetadata(item, dataLiteralPaths, [...tokens, String(index)])
    );
  }
  const entries = [];
  for (const [key, item] of Object.entries(value)) {
    if (EMBEDDED_SCHEMA_METADATA_KEYWORDS.has(key) && typeof item === 'string') {
      continue;
    }
    entries.push([key, stripEmbeddedMetadata(item, dataLiteralPaths, [...tokens, key])]);
  }
  return Object.fromEntries(entries);
}

/**
 * Builds one administrative-value schema for a plugin schema.
 * @param {object | boolean} schema Plugin schema.
 * @param {string} source Source label used in validation errors.
 * @returns {object} Administrative wrapper schema.
 */
function adminSettingsSchema(
  schema,
  stripRequired = true,
  rootReference,
  context,
  originTokens = [],
  seen = new Set()
) {
  if (!isPlainObject(schema)) {
    return schema;
  }

  let effectiveContext = context;
  let effectiveOrigin = originTokens;
  let resolved;
  let nextSeen;

  if (!effectiveContext) {
    const resolvedRoot = resolveRootReference(schema, schema, [], seen);
    resolved = resolvedRoot.resolved;
    nextSeen = resolvedRoot.seen;
    if (!isPlainObject(resolved)) {
      return resolved;
    }
    const graph = collectReachableSchemaGraph(resolved);
    const wrappedPaths = collectWrappedPaths(resolved, resolved);
    effectiveContext = {
      rootSchema: resolved,
      schemaPaths: graph.schemaPaths,
      dataLiteralPaths: graph.dataLiteralPaths,
      referencedRootContainers: graph.referencedRootContainers,
      wrappedPaths,
    };
    effectiveOrigin = [];
  } else {
    const resolvedNode = resolveRootReference(
      schema,
      effectiveContext.rootSchema,
      originTokens,
      seen
    );
    resolved = resolvedNode.resolved;
    effectiveOrigin = resolvedNode.resolvedTokens;
    nextSeen = resolvedNode.seen;
    if (!isPlainObject(resolved)) {
      return resolved;
    }
  }

  const result = rebaseLocalReferences(
    structuredClone(resolved),
    rootReference ?? '#',
    effectiveContext.schemaPaths,
    effectiveContext.dataLiteralPaths,
    effectiveContext.wrappedPaths,
    effectiveOrigin
  );
  const transformSettingSchema = (settingSchema, originTokens) => {
    if (isPlainObject(settingSchema) && typeof settingSchema.$ref === 'string') {
      return rebaseLocalReferences(
        structuredClone(settingSchema),
        rootReference ?? '#',
        effectiveContext.schemaPaths,
        effectiveContext.dataLiteralPaths,
        effectiveContext.wrappedPaths,
        originTokens
      );
    }
    return adminSettingsSchema(
      settingSchema,
      stripRequired,
      rootReference,
      effectiveContext,
      originTokens,
      nextSeen
    );
  };
  if (stripRequired) {
    delete result.required;
    delete result.minProperties;
  }
  if (isPlainObject(resolved.properties)) {
    result.properties = Object.fromEntries(
      Object.entries(resolved.properties).map(([name, property]) => [
        name,
        administrativeValue(
          transformSettingSchema(property, [...effectiveOrigin, 'properties', name]),
          schemaCanAcceptObject(property, effectiveContext.rootSchema)
        ),
      ])
    );
  }
  if (isPlainObject(resolved.additionalProperties)) {
    result.additionalProperties = administrativeValue(
      transformSettingSchema(resolved.additionalProperties, [
        ...effectiveOrigin,
        'additionalProperties',
      ]),
      schemaCanAcceptObject(resolved.additionalProperties, effectiveContext.rootSchema)
    );
  }
  if (isPlainObject(resolved.patternProperties)) {
    result.patternProperties = Object.fromEntries(
      Object.entries(resolved.patternProperties).map(([pattern, property]) => [
        pattern,
        administrativeValue(
          transformSettingSchema(property, [...effectiveOrigin, 'patternProperties', pattern]),
          schemaCanAcceptObject(property, effectiveContext.rootSchema)
        ),
      ])
    );
  }
  for (const keyword of ['definitions', '$defs']) {
    if (isPlainObject(resolved[keyword])) {
      result[keyword] = Object.fromEntries(
        Object.entries(resolved[keyword]).map(([name, definition]) => [
          name,
          transformSettingSchema(definition, [...effectiveOrigin, keyword, name]),
        ])
      );
    }
  }
  const transformCustomContainer = (value, tokens) => {
    const pointer = encodePointerTokens(tokens);
    if (effectiveContext.schemaPaths.has(pointer)) {
      return transformSettingSchema(value, tokens);
    }
    if (effectiveContext.dataLiteralPaths.has(pointer) || !value || typeof value !== 'object') {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((child, index) =>
        transformCustomContainer(child, [...tokens, String(index)])
      );
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        transformCustomContainer(child, [...tokens, key]),
      ])
    );
  };
  for (const container of effectiveContext.referencedRootContainers) {
    if (
      !SCHEMA_MAP_KEYWORDS.has(container) &&
      !ROOT_VALIDATION_KEYWORDS.has(container) &&
      Object.hasOwn(resolved, container)
    ) {
      result[container] = transformCustomContainer(resolved[container], [
        ...effectiveOrigin,
        container,
      ]);
    }
  }
  for (const keyword of ['allOf']) {
    if (Array.isArray(resolved[keyword])) {
      result[keyword] = resolved[keyword].map((value, index) =>
        adminSettingsSchema(
          value,
          stripRequired,
          rootReference,
          effectiveContext,
          [...effectiveOrigin, keyword, String(index)],
          nextSeen
        )
      );
    }
  }
  for (const keyword of ['anyOf', 'oneOf']) {
    if (Array.isArray(resolved[keyword])) {
      result[keyword] = resolved[keyword].map((value, index) =>
        adminSettingsSchema(
          value,
          false,
          rootReference,
          effectiveContext,
          [...effectiveOrigin, keyword, String(index)],
          nextSeen
        )
      );
    }
  }
  for (const keyword of ['not', 'if']) {
    if (isPlainObject(resolved[keyword])) {
      result[keyword] = adminSettingsSchema(
        resolved[keyword],
        false,
        rootReference,
        effectiveContext,
        [...effectiveOrigin, keyword],
        nextSeen
      );
    }
  }
  for (const keyword of ['then', 'else']) {
    if (isPlainObject(resolved[keyword])) {
      result[keyword] = adminSettingsSchema(
        resolved[keyword],
        stripRequired,
        rootReference,
        effectiveContext,
        [...effectiveOrigin, keyword],
        nextSeen
      );
    }
  }
  if (isPlainObject(resolved.dependencies)) {
    result.dependencies = Object.fromEntries(
      Object.entries(resolved.dependencies).map(([name, dep]) => [
        name,
        Array.isArray(dep)
          ? dep
          : adminSettingsSchema(
              dep,
              stripRequired,
              rootReference,
              effectiveContext,
              [...effectiveOrigin, 'dependencies', name],
              nextSeen
            ),
      ])
    );
  }
  if (isPlainObject(resolved.dependentSchemas)) {
    result.dependentSchemas = Object.fromEntries(
      Object.entries(resolved.dependentSchemas).map(([name, dep]) => [
        name,
        adminSettingsSchema(
          dep,
          stripRequired,
          rootReference,
          effectiveContext,
          [...effectiveOrigin, 'dependentSchemas', name],
          nextSeen
        ),
      ])
    );
  }
  if (!context) {
    const { dataLiteralPaths } = collectReachableSchemaGraph(result, undefined, rootReference);
    return stripEmbeddedMetadata(result, dataLiteralPaths);
  }
  return result;
}

/**
 * Adds root-level administrative policy alternatives to an object schema.
 * @param {object | boolean} schema - Generated plugin schema.
 * @param {string} innerRootReference - Reference to the direct schema.
 * @returns {object | boolean} The direct or wrapped administrative schema.
 */
function wrapRootAdminSchema(schema, innerRootReference) {
  if (typeof schema === 'boolean') {
    return schema;
  }
  return {
    if: {
      type: 'object',
      required: ['$value'],
    },
    then: {
      type: 'object',
      required: ['$value'],
      additionalProperties: false,
      properties: {
        $value: { $ref: innerRootReference },
        $display: { enum: ['normal', 'disabled', 'hidden'] },
        $clusterDefined: {
          type: 'array',
          items: { type: 'string' },
        },
      },
    },
    else: schema,
  };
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
  explicitSettings.properties.defaults.properties.plugins.additionalProperties = { type: 'object' };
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
    const rootReference = `#/definitions/knownPluginSettings/${schemaName}`;
    const innerRootReference = `${rootReference}/else`;
    assertSettingsSchema(packageJson.headlamp.settingsSchema, packageJson.name);
    const innerSchema = adminSettingsSchema(
      packageJson.headlamp.settingsSchema,
      true,
      innerRootReference
    );
    const generated = wrapRootAdminSchema(innerSchema, innerRootReference);
    assertGeneratedAdminSchema(generated, rootReference, packageJson.name);
    schemas[schemaName] = generated;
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
    if (packageJson.headlamp?.settingsSchema === undefined) {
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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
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
