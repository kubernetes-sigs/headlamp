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

import { describe, expect, it } from 'vitest';
import type { PluginSettingsValidationError } from '../../../settings/pluginSettingsValidation';
import {
  createErrorsByField,
  createValidator,
  getFieldType,
  resolveRootSchema,
  schemaAllowsKey,
} from './PluginSettingsSchemaForm';

describe('createValidator', () => {
  it.each(['constructor', 'toString'])(
    'ignores inherited values for an omitted optional %s field',
    name => {
      const validate = createValidator({
        type: 'object',
        properties: { [name]: { type: 'string' } },
      });

      expect(validate({})).toMatchObject({ valid: true, errors: [] });
    }
  );
});

describe('createErrorsByField', () => {
  it('preserves errors for a field named __proto__', () => {
    const errors = createErrorsByField(
      [
        {
          keyword: 'type',
          instancePath: '/__proto__',
          schemaPath: '#/properties/__proto__/type',
          params: { type: 'string' },
          message: 'must be string',
        } as PluginSettingsValidationError,
      ],
      {
        properties: JSON.parse('{"__proto__":{"errorMessage":{"type":"Invalid value"}}}'),
      },
      message => message
    );

    expect(Object.getPrototypeOf(errors)).toBeNull();
    expect(Object.hasOwn(errors, '__proto__')).toBe(true);
    expect(errors['__proto__']).toBe('Invalid value');
  });
});

describe('getFieldType', () => {
  it('follows chained local references', () => {
    expect(
      getFieldType(
        {
          definitions: {
            Retries: { $ref: '#/definitions/Integer' },
            Integer: { type: 'integer' },
          },
        },
        { $ref: '#/definitions/Retries' }
      )
    ).toBe('integer');
  });

  it('stops cyclic local references', () => {
    expect(
      getFieldType(
        {
          definitions: {
            First: { $ref: '#/definitions/Second' },
            Second: { $ref: '#/definitions/First' },
          },
        },
        { $ref: '#/definitions/First' }
      )
    ).toBeUndefined();
  });

  it.each([{ $ref: 'https://example.test/schema.json' }, { $ref: '#/definitions/Missing' }])(
    'rejects unresolved references (%j)',
    field => {
      expect(getFieldType({ definitions: {} }, field)).toBeUndefined();
    }
  );

  it('rejects fields without a string type', () => {
    expect(getFieldType({}, { type: 1 })).toBeUndefined();
  });

  it('honors the referenced type over ignored draft 7 siblings', () => {
    expect(
      getFieldType(
        {
          definitions: {
            Integer: { type: 'integer' },
          },
        },
        { $ref: '#/definitions/Integer', type: 'string' }
      )
    ).toBe('integer');
  });

  it('uses Draft 7 reference semantics consistently in controls and validation', () => {
    const schema = {
      type: 'object',
      definitions: {
        Integer: { type: 'integer' },
      },
      properties: {
        retries: { $ref: '#/definitions/Integer', type: 'string' },
      },
    };

    expect(getFieldType(schema, schema.properties.retries)).toBe('integer');
    expect(createValidator(schema)({ retries: 3 })).toMatchObject({ valid: true, errors: [] });
    expect(createValidator(schema)({ retries: '3' })).toMatchObject({ valid: false });
  });

  it('retains custom containers for root references in controls and validation', () => {
    const schema = {
      $ref: '#/customDefs/Settings',
      customDefs: {
        Settings: {
          type: 'object',
          properties: {
            retries: { type: 'integer' },
          },
        },
      },
    };

    expect(resolveRootSchema(schema)).toEqual(schema.customDefs.Settings);
    expect(createValidator(schema)({ retries: 3 })).toMatchObject({ valid: true, errors: [] });
    expect(createValidator(schema)({ retries: '3' })).toMatchObject({ valid: false });
  });

  it('retains transitively referenced root containers across a reference chain', () => {
    const schema = {
      $ref: '#/definitions/Settings',
      definitions: {
        Settings: {
          type: 'object',
          properties: {
            retries: { $ref: '#/$defs/RetryCount' },
          },
        },
      },
      $defs: {
        RetryCount: { type: 'integer' },
      },
    };

    expect(createValidator(schema)({ retries: 3 })).toMatchObject({ valid: true, errors: [] });
    expect(createValidator(schema)({ retries: '3' })).toMatchObject({ valid: false });
  });

  it.each([{ type: ['integer'] }, { type: ['integer', 'null'] }, { type: ['null', 'integer'] }])(
    'normalizes a primitive integer type array (%j)',
    field => {
      expect(getFieldType({}, field)).toBe('integer');
    }
  );

  it.each([
    { type: [] },
    { type: ['null'] },
    { type: ['integer', 'number'] },
    { type: ['integer', 'null', 'string'] },
  ])('leaves ambiguous primitive type arrays unresolved (%j)', field => {
    expect(getFieldType({}, field)).toBeUndefined();
  });
});

describe('resolveRootSchema and schemaAllowsKey', () => {
  it('follows chained root $ref pointers and evaluates allowed keys and custom error messages', () => {
    const schema = {
      $ref: '#/definitions/rootAlias',
      definitions: {
        rootAlias: { $ref: '#/definitions/settings' },
        settings: {
          type: 'object',
          additionalProperties: false,
          properties: {
            endpoint: { $ref: '#/definitions/endpoint' },
          },
        },
        endpoint: {
          type: 'string',
          errorMessage: { type: 'Endpoint must be text' },
        },
      },
    };

    expect(resolveRootSchema(schema)).toEqual(schema.definitions.settings);
    expect(schemaAllowsKey(schema, 'endpoint')).toBe(true);
    expect(schemaAllowsKey(schema, 'unknown')).toBe(false);
    expect(
      createErrorsByField(
        [
          {
            keyword: 'type',
            instancePath: '/endpoint',
            schemaPath: '#/definitions/endpoint/type',
            params: { type: 'string' },
            message: 'must be string',
          } as PluginSettingsValidationError,
        ],
        schema,
        message => message
      ).endpoint
    ).toBe('Endpoint must be text');
  });

  it('handles non-object, boolean, cyclic, and unresolved root references', () => {
    expect(resolveRootSchema(null as any)).toEqual({});
    expect(resolveRootSchema({ $ref: '#/missing' })).toEqual({});
    expect(
      resolveRootSchema({
        $ref: '#/definitions/loop',
        definitions: { loop: { $ref: '#/definitions/loop' } },
      })
    ).toEqual({});
    expect(schemaAllowsKey(true, 'anything')).toBe(true);
    expect(schemaAllowsKey(false, 'anything')).toBe(false);
    expect(
      getFieldType(
        {
          definitions: { anything: true },
        },
        { $ref: '#/definitions/anything' }
      )
    ).toBeUndefined();
  });

  it('matches AJV per-segment URI-fragment decoding for %2F and rejects malformed %ZZ', () => {
    const slashDefSchema = {
      definitions: {
        'a/b': { type: 'integer' },
        sub: { type: 'string' },
        '%ZZ': { type: 'string' },
      },
    };

    expect(getFieldType(slashDefSchema, { $ref: '#/definitions/a%2Fb' })).toBe('integer');
    expect(getFieldType(slashDefSchema, { $ref: '#/definitions/a~1b' })).toBe('integer');
    expect(getFieldType(slashDefSchema, { $ref: '#/definitions%2Fsub' })).toBeUndefined();
    expect(getFieldType(slashDefSchema, { $ref: '#/definitions/%ZZ' })).toBeUndefined();
  });
});
