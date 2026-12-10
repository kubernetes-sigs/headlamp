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

import Ajv, { type ErrorObject } from 'ajv';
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
const LITERAL_SCHEMA_KEYWORDS = new Set(['const', 'default', 'enum', 'examples']);

function encodeJsonKey(key: string): string {
  if (key === '__proto__') {
    return `${PROTO_KEY_PREFIX}proto`;
  }
  return key.startsWith(PROTO_KEY_PREFIX) ? `${PROTO_KEY_PREFIX}escaped_${key}` : key;
}

function decodeJsonKey(key: string): string {
  if (key === `${PROTO_KEY_PREFIX}proto`) {
    return '__proto__';
  }
  return key.startsWith(`${PROTO_KEY_PREFIX}escaped_`)
    ? key.slice(`${PROTO_KEY_PREFIX}escaped_`.length)
    : key;
}

function copyOwnJsonValue(
  value: unknown,
  prototype: null | object,
  seen: Set<object>,
  schemaKeyword?: string,
  protectKeys = true,
  transformSchema = false,
  depth = 0
): unknown {
  if (
    transformSchema &&
    schemaKeyword !== undefined &&
    LITERAL_SCHEMA_KEYWORDS.has(schemaKeyword)
  ) {
    return copyOwnJsonValue(value, Object.prototype, new Set(), undefined, true, false);
  }
  if (transformSchema && typeof value === 'string' && schemaKeyword === 'requiredItem') {
    return encodeJsonKey(value);
  }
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
    result = value.map(item =>
      copyOwnJsonValue(
        item,
        prototype,
        seen,
        transformSchema && schemaKeyword === 'required' ? 'requiredItem' : undefined,
        protectKeys,
        transformSchema,
        depth + 1
      )
    );
  } else {
    const entries = Object.keys(value).flatMap(key => {
      const propertyValue = (value as Record<string, unknown>)[key];
      if (propertyValue === undefined) {
        return [];
      }
      const copied =
        transformSchema && key === '$ref' && typeof propertyValue === 'string'
          ? propertyValue
              .split('/')
              .map(part => encodeJsonKey(part))
              .join('/')
          : copyOwnJsonValue(
              propertyValue,
              prototype,
              seen,
              transformSchema &&
                (schemaKeyword === 'dependencies' || schemaKeyword === 'dependentRequired') &&
                Array.isArray(propertyValue)
                ? 'required'
                : transformSchema
                ? key
                : undefined,
              protectKeys,
              transformSchema,
              depth + 1
            );
      return [[protectKeys ? encodeJsonKey(key) : key, copied]];
    });
    result = Object.fromEntries(entries);
    if (prototype === null && depth === 0) {
      Object.setPrototypeOf(result, null);
    }
  }
  seen.delete(value);
  return result;
}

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

function decodeJsonPointer(path: string): string {
  return path
    .split('/')
    .map(part => decodeJsonKey(part))
    .join('/');
}

function decodeErrorNames(value: unknown): unknown {
  if (typeof value === 'string') {
    return decodeJsonKey(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(decodeErrorNames);
  }
  return Object.fromEntries(
    Object.keys(value).map(key => [key, decodeErrorNames((value as Record<string, unknown>)[key])])
  );
}

function copyError(error: ErrorObject): PluginSettingsValidationError {
  return {
    keyword: error.keyword,
    instancePath: decodeJsonPointer(error.instancePath),
    schemaPath: decodeJsonPointer(error.schemaPath),
    params: decodeErrorNames(error.params) as Record<string, unknown>,
    message: error.message ?? 'Invalid plugin settings',
  };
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
    const validationSchema = copyOwnJsonValue(schema, null, new Set(), undefined, true, true);
    const ajv = new Ajv({
      allErrors: true,
      ownProperties: true,
      strict: false,
      useDefaults: true,
    });
    addFormats(ajv);
    compiled = ajv.compile(validationSchema as object | boolean);
  } catch (error) {
    compileMessage = error instanceof Error ? error.message : String(error);
  }

  return (settings: unknown) => {
    let normalized: unknown;
    try {
      normalized = copyOwnJsonValue(settings, null, new Set());
    } catch (error) {
      return inputError(error instanceof Error ? error.message : String(error));
    }

    if (!compiled) {
      return schemaError(compileMessage ?? 'Invalid plugin settings schema', normalized);
    }

    const valid = compiled(normalized);
    const errors = (compiled.errors ?? []).map(copyError);
    const resultSettings = decodeJsonKeys(
      copyOwnJsonValue(normalized, Object.prototype, new Set(), undefined, false, false)
    );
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
