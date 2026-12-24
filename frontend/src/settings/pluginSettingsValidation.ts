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

import Ajv, { _, type ErrorObject, type KeywordCxt, nil } from 'ajv';
import { Type } from 'ajv/dist/compile/util';
import addFormats from 'ajv-formats';

/** A JSON Schema Draft 7 boolean or object schema accepted for plugin settings. */
export type PluginSettingsSchema = boolean | Record<string, unknown>;

/** A validation diagnostic that does not expose AJV implementation types. */
export interface PluginSettingsValidationError {
  keyword: string;
  instancePath: string;
  schemaPath: string;
  params: Record<string, unknown>;
  message: string;
}

export type PluginSettingsValidationResult<T> =
  | {
      valid: true;
      settings: T;
      errors: [];
    }
  | {
      valid: false;
      settings: unknown;
      errors: PluginSettingsValidationError[];
    };

/** A reusable Headlamp-owned validator for one plugin settings schema. */
export interface PluginSettingsValidator<T = Record<string, unknown>> {
  (settings: unknown): PluginSettingsValidationResult<T>;
}

/** Compact validated plugin settings for normal runtime consumption. */
export type PluginSettingsValueResult<T> =
  | {
      valid: true;
      value: T;
      error?: undefined;
      errors: [];
    }
  | {
      valid: false;
      value?: undefined;
      error: string;
      errors: PluginSettingsValidationError[];
    };

const PROTO_KEY_PREFIX = '__headlamp_json_key__';
const PROTO_PROP_PREFIX = `${PROTO_KEY_PREFIX}prop_`;
const PROTO_ESCAPED_PREFIX = `${PROTO_KEY_PREFIX}escaped_`;
const PROTO_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype));
const ENCODED_MESSAGE_TOKEN_PATTERN = new RegExp(
  `${PROTO_ESCAPED_PREFIX}(${PROTO_KEY_PREFIX}[^\\s'",;:\\]}()]*)|${PROTO_PROP_PREFIX}(${[
    ...PROTO_KEYS,
  ]
    .map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})(?![A-Za-z0-9_$])`,
  'g'
);
const SCHEMA_DATA_KEYWORDS = new Set(['default', 'const', 'enum', 'examples']);
const SCHEMA_MAP_KEYWORDS = new Set(['properties', 'definitions', '$defs']);
const SCHEMA_DEPENDENCIES_KEYWORDS = new Set(['dependencies', 'dependentRequired']);

/**
 * Tracks whether copied JSON is interpreted as data or as a schema.
 * This prevents object-literal keywords from being rewritten as schema.
 */
type CopyContext = 'data' | 'schema' | 'schemaMap' | 'patternMap' | 'dependenciesMap';

/**
 * Safely tests an own property after prototype-key decoding.
 * @param obj - Object whose own keys should be checked.
 * @param key - Encoded or decoded property key.
 * @returns True when the decoded key is an own property.
 */
function hasOwnPropertyKey(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function encodeJsonKey(key: string): string {
  if (PROTO_KEYS.has(key)) {
    return `${PROTO_PROP_PREFIX}${key}`;
  }
  return key.startsWith(PROTO_KEY_PREFIX) ? `${PROTO_ESCAPED_PREFIX}${key}` : key;
}

function decodeJsonKey(key: string): string {
  if (key.startsWith(PROTO_PROP_PREFIX)) {
    const original = key.slice(PROTO_PROP_PREFIX.length);
    if (PROTO_KEYS.has(original)) {
      return original;
    }
  }
  return key.startsWith(PROTO_ESCAPED_PREFIX) ? key.slice(PROTO_ESCAPED_PREFIX.length) : key;
}

function localReferenceContainer(ref: string): string | undefined {
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  const [firstSegment] = ref.slice(2).split('/');
  if (!firstSegment) {
    return undefined;
  }
  try {
    return decodeURIComponent(firstSegment).replaceAll('~1', '/').replaceAll('~0', '~');
  } catch {
    return undefined;
  }
}

/**
 * Collects root keys that can be traversal targets for local references.
 * @param value - Schema graph to inspect.
 * @param containers - Accumulated reference container names.
 * @param seen - Objects already visited.
 * @returns The complete set of referenced root containers.
 */
function collectReferenceContainers(
  value: unknown,
  containers = new Set<string>(),
  seen = new Set<object>()
): Set<string> {
  if (!value || typeof value !== 'object') {
    return containers;
  }
  if (seen.has(value)) {
    return containers;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectReferenceContainers(item, containers, seen);
    }
    return containers;
  }

  for (const key of Object.keys(value)) {
    const child = (value as Record<string, unknown>)[key];
    if (key === '$ref' && typeof child === 'string') {
      const container = localReferenceContainer(child);
      if (container) {
        containers.add(container);
      }
    }
    collectReferenceContainers(child, containers, seen);
  }
  return containers;
}

/**
 * Restores encoded prototype keys in an AJV diagnostic message.
 * @param message - AJV message containing encoded sentinel keys.
 * @returns A message containing the original plugin field names.
 */
function decodeErrorMessage(message: string): string {
  return message.replace(
    ENCODED_MESSAGE_TOKEN_PATTERN,
    (match, escapedToken: string | undefined, protoKey: string | undefined) =>
      escapedToken ?? protoKey ?? match
  );
}

/**
 * Rewrites a local schema reference for the protected schema copy.
 * @param ref - Draft 7 local reference to encode.
 * @returns The protected reference, or the original malformed reference.
 */
function encodeLocalRef(ref: string): string {
  if (!ref.startsWith('#/')) {
    return ref;
  }
  let context: CopyContext = 'schema';
  const encodedSegments: string[] = [];
  for (const segment of ref.slice(2).split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Preserve malformed percent-encoding so AJV rejects the invalid URI fragment.
      return ref;
    }
    const unescaped = decoded.replaceAll('~1', '/').replaceAll('~0', '~');
    const encoded = context === 'patternMap' ? unescaped : encodeJsonKey(unescaped);

    if (context === 'schema') {
      if (unescaped === 'patternProperties') {
        context = 'patternMap';
      } else if (SCHEMA_MAP_KEYWORDS.has(unescaped)) {
        context = 'schemaMap';
      } else if (SCHEMA_DEPENDENCIES_KEYWORDS.has(unescaped)) {
        context = 'dependenciesMap';
      } else if (SCHEMA_DATA_KEYWORDS.has(unescaped)) {
        context = 'data';
      }
    } else if (context !== 'data') {
      context = 'schema';
    }

    const reescaped = encoded.replaceAll('~', '~0').replaceAll('/', '~1');
    encodedSegments.push(encodeURIComponent(reescaped).replaceAll('%7E', '~'));
  }
  return `#/${encodedSegments.join('/')}`;
}

/**
 * Copies JSON while protecting Object.prototype-named data keys.
 * @param value - Schema or data value to copy.
 * @param seen - Objects already visited in the current recursion branch.
 * @param context - Current schema/data interpretation.
 * @param protectKeys - Whether object keys must receive prototype sentinels.
 * @returns A detached value with own properties only.
 */
function copyOwnJsonValue(
  value: unknown,
  seen: Set<object>,
  context: CopyContext = 'data',
  protectKeys = true,
  referenceContainers?: Set<string>
): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }

  if (typeof value !== 'object') {
    throw new TypeError('Settings values must contain only JSON data');
  }
  if (seen.has(value)) {
    throw new TypeError('Settings values must not contain circular references');
  }

  seen.add(value);
  let result: unknown;
  if (Array.isArray(value)) {
    const itemContext: CopyContext = context === 'data' ? 'data' : 'schema';
    result = value.map(item =>
      copyOwnJsonValue(item, seen, itemContext, protectKeys, referenceContainers)
    );
  } else {
    const keys = Object.keys(value);
    const normalizedKeys =
      context === 'schema' && typeof (value as Record<string, unknown>).$ref === 'string'
        ? keys.filter(key => key === '$ref' || referenceContainers?.has(key))
        : keys;
    const entries = normalizedKeys.flatMap(key => {
      const propertyValue = (value as Record<string, unknown>)[key];
      if (propertyValue === undefined) {
        return [];
      }

      let copied: unknown;
      if (context === 'schema') {
        if (key === '$ref' && typeof propertyValue === 'string') {
          copied = encodeLocalRef(propertyValue);
        } else if (key === 'required' && Array.isArray(propertyValue)) {
          copied = propertyValue.map(item =>
            typeof item === 'string'
              ? encodeJsonKey(item)
              : copyOwnJsonValue(item, seen, 'data', protectKeys, referenceContainers)
          );
        } else if (SCHEMA_DATA_KEYWORDS.has(key)) {
          copied = copyOwnJsonValue(propertyValue, seen, 'data', protectKeys, referenceContainers);
        } else if (SCHEMA_MAP_KEYWORDS.has(key)) {
          copied = copyOwnJsonValue(
            propertyValue,
            seen,
            'schemaMap',
            protectKeys,
            referenceContainers
          );
        } else if (key === 'patternProperties') {
          copied = copyOwnJsonValue(
            propertyValue,
            seen,
            'patternMap',
            protectKeys,
            referenceContainers
          );
        } else if (SCHEMA_DEPENDENCIES_KEYWORDS.has(key)) {
          copied = copyOwnJsonValue(
            propertyValue,
            seen,
            'dependenciesMap',
            protectKeys,
            referenceContainers
          );
        } else {
          copied = copyOwnJsonValue(
            propertyValue,
            seen,
            'schema',
            protectKeys,
            referenceContainers
          );
        }
      } else if (context === 'schemaMap' || context === 'patternMap') {
        copied = copyOwnJsonValue(propertyValue, seen, 'schema', protectKeys, referenceContainers);
      } else if (context === 'dependenciesMap') {
        copied = Array.isArray(propertyValue)
          ? propertyValue.map(item =>
              typeof item === 'string'
                ? encodeJsonKey(item)
                : copyOwnJsonValue(item, seen, 'data', protectKeys, referenceContainers)
            )
          : copyOwnJsonValue(propertyValue, seen, 'schema', protectKeys, referenceContainers);
      } else {
        copied = copyOwnJsonValue(propertyValue, seen, 'data', protectKeys, referenceContainers);
      }

      const encodedKey = protectKeys && context !== 'patternMap' ? encodeJsonKey(key) : key;
      return [[encodedKey, copied]];
    });
    result = Object.fromEntries(entries);
  }
  seen.delete(value);
  return result;
}

/**
 * Recursively restores prototype-key sentinels in consumer data.
 * @param value - Value returned from AJV validation.
 * @returns A detached value containing the original plugin keys.
 */
function decodeJsonKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(decodeJsonKeys);
  }
  return Object.fromEntries(
    Object.keys(value).map(key => [
      decodeJsonKey(key),
      decodeJsonKeys((value as Record<string, unknown>)[key]),
    ])
  );
}

/**
 * Decodes an AJV instance path without losing encoded prototype keys.
 * @param path - JSON Pointer instance path.
 * @returns The consumer-facing JSON Pointer.
 */
function decodeInstancePointer(path: string): string {
  if (!path) {
    return path;
  }
  return path
    .split('/')
    .map((part, index) => {
      if (index === 0) {
        return part;
      }
      const unescaped = part.replaceAll('~1', '/').replaceAll('~0', '~');
      return decodeJsonKey(unescaped).replaceAll('~', '~0').replaceAll('/', '~1');
    })
    .join('/');
}

const MESSAGE_KEY_KEYWORDS = new Set(['required', 'dependencies', 'dependentRequired']);

/**
 * Decodes an AJV schema path while retaining schema/data context.
 * @param path - JSON Pointer schema path.
 * @returns The consumer-facing schema path.
 */
function decodeSchemaPointer(path: string): string {
  if (!path) {
    return path;
  }
  let context: CopyContext = 'schema';
  return path
    .split('/')
    .map((part, index) => {
      if (index === 0) {
        return part;
      }
      let decoded: string;
      try {
        decoded = decodeURIComponent(part);
      } catch {
        return part;
      }
      const unescaped = decoded.replaceAll('~1', '/').replaceAll('~0', '~');
      const restored = context === 'patternMap' ? unescaped : decodeJsonKey(unescaped);

      if (context === 'schema') {
        if (restored === 'patternProperties') {
          context = 'patternMap';
        } else if (SCHEMA_MAP_KEYWORDS.has(restored)) {
          context = 'schemaMap';
        } else if (SCHEMA_DEPENDENCIES_KEYWORDS.has(restored)) {
          context = 'dependenciesMap';
        } else if (SCHEMA_DATA_KEYWORDS.has(restored)) {
          context = 'data';
        }
      } else if (context !== 'data') {
        context = 'schema';
      }

      const reescaped = restored.replaceAll('~', '~0').replaceAll('/', '~1');
      return encodeURIComponent(reescaped).replaceAll('%7E', '~');
    })
    .join('/');
}

/**
 * Restores protected keys within one AJV error parameter map.
 * @param keyword - AJV validation keyword for the error.
 * @param params - Encoded error parameters.
 * @returns A fresh decoded parameter object.
 */
function decodeErrorParams(
  keyword: string,
  params: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(params).map(key => {
      const value = params[key];
      if (typeof value === 'string') {
        if (
          (keyword === 'required' && key === 'missingProperty') ||
          (keyword === 'dependencies' && (key === 'property' || key === 'missingProperty')) ||
          (keyword === 'dependentRequired' && (key === 'property' || key === 'missingProperty'))
        ) {
          return [key, decodeJsonKey(value)];
        }
        if ((keyword === 'dependencies' || keyword === 'dependentRequired') && key === 'deps') {
          return [
            key,
            value
              .split(', ')
              .map(item => decodeJsonKey(item))
              .join(', '),
          ];
        }
        return [key, value];
      }
      if (
        (keyword === 'const' && key === 'allowedValue') ||
        (keyword === 'enum' && key === 'allowedValues')
      ) {
        return [key, decodeJsonKeys(value)];
      }
      return [key, value];
    })
  );
}

/**
 * Converts an AJV error into Headlamp's stable diagnostic shape.
 * @param error - AJV error to copy.
 * @returns A decoded diagnostic without AJV-only schema references.
 */
function copyError(error: ErrorObject): PluginSettingsValidationError {
  const rawMessage = error.message ?? 'Invalid plugin settings';
  return {
    keyword: error.keyword,
    instancePath: decodeInstancePointer(error.instancePath),
    schemaPath: decodeSchemaPointer(error.schemaPath),
    params: decodeErrorParams(error.keyword, error.params as Record<string, unknown>),
    message: MESSAGE_KEY_KEYWORDS.has(error.keyword) ? decodeErrorMessage(rawMessage) : rawMessage,
  };
}

/**
 * Installs AJV keywords that apply decoded prototype-safe key rules.
 * @param ajv - Validator instance receiving the custom keywords.
 * @returns Nothing.
 */
function installDecodedKeyKeywords(ajv: Ajv): void {
  ajv.removeKeyword('propertyNames');
  ajv.addKeyword({
    keyword: 'propertyNames',
    type: 'object',
    schemaType: ['object', 'boolean'],
    error: {
      message: 'property name must be valid',
      params: ({ params }) => _`{propertyName: ${params.propertyName}}`,
    },
    code(cxt: KeywordCxt) {
      const { gen, schema, data } = cxt;
      if (schema === true) {
        return;
      }
      const decodeFn = gen.scopeValue('func', { ref: decodeJsonKey });
      const hasOwnFn = gen.scopeValue('func', { ref: hasOwnPropertyKey });
      const allValid = gen.let('allValid', true);
      const valid = gen.name('valid');
      gen.forIn('key', data, key => {
        gen.if(_`${hasOwnFn}(${data}, ${key})`, () => {
          const decoded = gen.const('decodedKey', _`${decodeFn}(${key})`);
          cxt.setParams({ propertyName: decoded });
          cxt.subschema(
            {
              keyword: 'propertyNames',
              data: decoded,
              dataTypes: ['string'],
              propertyName: decoded,
              compositeRule: true,
            },
            valid
          );
          gen.if(_`!${valid}`, () => {
            gen.assign(allValid, false);
            cxt.error(true);
          });
        });
      });
      cxt.ok(allValid);
    },
  });

  ajv.removeKeyword('patternProperties');
  ajv.addKeyword({
    keyword: 'patternProperties',
    type: 'object',
    schemaType: 'object',
    code(cxt: KeywordCxt) {
      const { gen, schema, data } = cxt;
      const patterns = Object.keys(schema).filter(pattern => schema[pattern] !== undefined);
      if (patterns.length === 0) {
        return;
      }
      const decodeFn = gen.scopeValue('func', { ref: decodeJsonKey });
      const hasOwnFn = gen.scopeValue('func', { ref: hasOwnPropertyKey });
      const allValid = gen.let('allValid', true);
      const valid = gen.name('valid');
      const regexFlags = 'u';

      for (const pattern of patterns) {
        if (schema[pattern] === true) {
          continue;
        }
        const regex = gen.scopeValue('pattern', { ref: new RegExp(pattern, regexFlags) });
        gen.forIn('key', data, key => {
          gen.if(_`${hasOwnFn}(${data}, ${key}) && ${regex}.test(${decodeFn}(${key}))`, () => {
            cxt.subschema(
              {
                keyword: 'patternProperties',
                schemaProp: pattern,
                dataProp: key,
                dataPropType: Type.Str,
              },
              valid
            );
            gen.if(_`!${valid}`, () => {
              gen.assign(allValid, false);
            });
          });
        });
      }
      cxt.ok(allValid);
    },
  });

  ajv.removeKeyword('additionalProperties');
  ajv.addKeyword({
    keyword: 'additionalProperties',
    type: 'object',
    schemaType: ['boolean', 'object'],
    allowUndefined: true,
    error: {
      message: 'must NOT have additional properties',
      params: ({ params }) => _`{additionalProperty: ${params.additionalProperty}}`,
    },
    code(cxt: KeywordCxt) {
      const { gen, schema, parentSchema, data } = cxt;
      if (schema === true) {
        return;
      }
      const decodeFn = gen.scopeValue('func', { ref: decodeJsonKey });
      const hasOwnFn = gen.scopeValue('func', { ref: hasOwnPropertyKey });
      const allValid = gen.let('allValid', true);
      const regexFlags = 'u';
      const props = parentSchema.properties
        ? Object.keys(parentSchema.properties).filter(k => parentSchema.properties[k] !== undefined)
        : [];
      const patProps = parentSchema.patternProperties
        ? Object.keys(parentSchema.patternProperties).filter(
            p => parentSchema.patternProperties[p] !== undefined
          )
        : [];
      const propsSet = props.length > 0 ? gen.scopeValue('func', { ref: new Set(props) }) : null;
      const patRegexes = patProps.map(pattern =>
        gen.scopeValue('pattern', { ref: new RegExp(pattern, regexFlags) })
      );

      gen.forIn('key', data, key => {
        gen.if(_`${hasOwnFn}(${data}, ${key})`, () => {
          let defined = nil;
          if (propsSet) {
            defined = _`${propsSet}.has(${key})`;
          }
          if (patRegexes.length > 0) {
            const decoded = gen.const('decodedKey', _`${decodeFn}(${key})`);
            for (const regex of patRegexes) {
              const matched = _`${regex}.test(${decoded})`;
              defined = defined === nil ? matched : _`${defined} || ${matched}`;
            }
          }
          const validateAdditional = () => {
            if (schema === false) {
              gen.assign(allValid, false);
              cxt.setParams({ additionalProperty: _`${decodeFn}(${key})` });
              cxt.error();
            } else if (typeof schema === 'object') {
              const valid = gen.name('valid');
              cxt.subschema(
                {
                  keyword: 'additionalProperties',
                  dataProp: key,
                  dataPropType: Type.Str,
                },
                valid
              );
              gen.if(_`!${valid}`, () => {
                gen.assign(allValid, false);
              });
            }
          };
          if (defined === nil) {
            validateAdditional();
          } else {
            gen.if(_`!(${defined})`, validateAdditional);
          }
        });
      });
      cxt.ok(allValid);
    },
  });
}

function schemaError(message: string, settings: unknown): PluginSettingsValidationResult<any> {
  return {
    valid: false,
    settings,
    errors: [
      {
        keyword: 'schema',
        instancePath: '',
        schemaPath: '',
        params: {},
        message,
      },
    ],
  };
}

function inputError(message: string): PluginSettingsValidationResult<any> {
  return {
    valid: false,
    settings: null,
    errors: [
      {
        keyword: 'input',
        instancePath: '',
        schemaPath: '',
        params: {},
        message,
      },
    ],
  };
}

/**
 * Compile a plugin settings schema once without exposing the underlying AJV
 * validator. The returned validator clones candidate data, applies schema
 * defaults to the clone, and never mutates the caller's settings.
 */
export function createPluginSettingsValidator<T = Record<string, unknown>>(
  schema: PluginSettingsSchema
): PluginSettingsValidator<T> {
  let compiled: ReturnType<Ajv['compile']> | undefined;
  let compileMessage: string | undefined;

  try {
    const referenceContainers = collectReferenceContainers(schema);
    const validationSchema = copyOwnJsonValue(
      schema,
      new Set(),
      'schema',
      true,
      referenceContainers
    );
    const ajv = new Ajv({
      allErrors: true,
      ownProperties: true,
      strict: false,
      useDefaults: true,
    });
    addFormats(ajv);
    installDecodedKeyKeywords(ajv);
    const validator = ajv.compile(validationSchema as object | boolean);
    if ((validator as typeof validator & { $async?: boolean }).$async) {
      throw new Error('Async plugin settings schemas are not supported');
    }
    compiled = validator;
  } catch (error) {
    compileMessage = error instanceof Error ? error.message : String(error);
  }

  return (settings: unknown) => {
    let normalized: unknown;
    try {
      normalized = copyOwnJsonValue(settings, new Set(), 'data', true);
    } catch (error) {
      return inputError(error instanceof Error ? error.message : String(error));
    }

    if (!compiled) {
      return schemaError(
        compileMessage ?? 'Invalid plugin settings schema',
        decodeJsonKeys(normalized)
      );
    }

    let valid: boolean;
    try {
      valid = Boolean(compiled(normalized));
    } catch (error) {
      return schemaError(
        error instanceof Error ? error.message : String(error),
        decodeJsonKeys(normalized)
      );
    }
    const errors = (compiled.errors ?? []).map(copyError);
    const resultSettings = decodeJsonKeys(normalized);
    if (valid) {
      return { valid: true, settings: resultSettings as T, errors: [] };
    }
    return { valid: false, settings: resultSettings, errors };
  };
}

/**
 * Validate and normalize plugin settings using the Headlamp Draft 7 validator.
 * Schema defaults are applied to a clone of the supplied JSON value.
 */
export function validatePluginSettings<T = Record<string, unknown>>(
  schema: PluginSettingsSchema,
  settings: unknown
): PluginSettingsValidationResult<T> {
  return createPluginSettingsValidator<T>(schema)(settings);
}
