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
import { createPluginSettingsValidator, validatePluginSettings } from './pluginSettingsValidation';

describe('validatePluginSettings', () => {
  it('applies defaults without mutating the candidate and validates the result', () => {
    const candidate = { endpoint: 'https://example.test' };
    const result = validatePluginSettings<{ endpoint: string; retries: number }>(
      {
        type: 'object',
        additionalProperties: false,
        required: ['endpoint'],
        properties: {
          endpoint: { type: 'string', format: 'uri' },
          retries: { type: 'integer', minimum: 1, default: 3 },
        },
      },
      candidate
    );

    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.settings).toEqual({
        endpoint: 'https://example.test',
        retries: 3,
      });
    }
    expect(candidate).toEqual({ endpoint: 'https://example.test' });
  });

  it('returns structured errors without AJV types', () => {
    const result = validatePluginSettings(
      {
        type: 'object',
        required: ['endpoint'],
        properties: { endpoint: { type: 'string', format: 'uri' } },
      },
      { endpoint: 42 }
    );

    expect(result).toMatchObject({
      valid: false,
      errors: [
        {
          keyword: 'type',
          instancePath: '/endpoint',
          params: { type: 'string' },
        },
      ],
    });
    expect(result.errors[0]).not.toHaveProperty('parentSchema');
  });

  it.each([
    [{ type: ['integer'] }, 4, true],
    [{ type: ['integer', 'null'] }, null, true],
    [{ type: ['integer', 'null'] }, 4.5, false],
    [{ type: ['boolean'] }, true, true],
    [{ type: 'null' }, null, true],
    [{ type: 'null' }, false, false],
  ])('honors primitive and nullable Draft 7 type semantics (%j)', (schema, value, valid) => {
    expect(validatePluginSettings(schema, value).valid).toBe(valid);
  });

  it('follows chained local references', () => {
    const schema = {
      type: 'object',
      definitions: {
        RetryCount: { $ref: '#/definitions/PositiveInteger' },
        PositiveInteger: { type: 'integer', minimum: 1 },
      },
      properties: {
        retries: { $ref: '#/definitions/RetryCount' },
      },
    };

    expect(validatePluginSettings(schema, { retries: 2 }).valid).toBe(true);
    expect(validatePluginSettings(schema, { retries: 0 }).valid).toBe(false);
  });

  it('preserves boolean schema semantics', () => {
    expect(validatePluginSettings(true, { anything: true })).toMatchObject({
      valid: true,
      settings: { anything: true },
    });
    expect(validatePluginSettings(false, {})).toMatchObject({
      valid: false,
      errors: [{ keyword: 'false schema' }],
    });
  });

  it('does not read inherited candidate properties or mutate object prototypes', () => {
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"object","default":{"safe":true}}}}'
    );
    const candidate = Object.create({ inherited: 'ignored' });
    const result = validatePluginSettings(schema, candidate);

    expect(result.valid).toBe(true);
    expect((result.settings as Record<string, unknown>).__proto__).toEqual({ safe: true });
    expect(Object.prototype).not.toHaveProperty('safe');
    expect((result.settings as Record<string, unknown>).inherited).toBeUndefined();
  });

  it('reports prototype-named required fields and preserves colliding field names', () => {
    const schema = JSON.parse(
      '{"type":"object","additionalProperties":false,"required":["__proto__"],"properties":{"__proto__":{"type":"string"},"__headlamp_json_key__proto":{"type":"number"}}}'
    );
    const missing = validatePluginSettings(schema, {});
    const valid = validatePluginSettings(
      schema,
      JSON.parse('{"__proto__":"safe","__headlamp_json_key__proto":2}')
    );

    expect(missing).toMatchObject({
      valid: false,
      errors: [
        {
          keyword: 'required',
          params: { missingProperty: '__proto__' },
          message: "must have required property '__proto__'",
        },
      ],
    });
    expect(valid.valid).toBe(true);
    if (valid.valid) {
      expect(Object.hasOwn(valid.settings, '__proto__')).toBe(true);
      expect(valid.settings.__proto__).toBe('safe');
      expect(valid.settings.__headlamp_json_key__proto).toBe(2);
    }
  });

  it('validates object const, object enum, uniqueItems, and nested Object.prototype defaults without crashing', () => {
    expect(
      validatePluginSettings(
        {
          type: 'object',
          properties: {
            fixed: { const: { x: 1, valueOf: 'ok' } },
            choice: { enum: [{ x: 1 }, { x: 2 }] },
            items: { type: 'array', uniqueItems: true },
            outer: {
              type: 'object',
              default: {},
              properties: {
                constructor: { type: 'string', default: 'safe' },
                toString: { type: 'string', default: 'text' },
              },
            },
          },
        },
        {
          fixed: { x: 1, valueOf: 'ok' },
          choice: { x: 2 },
          items: [{ a: 1 }, { a: 2 }],
        }
      )
    ).toMatchObject({
      valid: true,
      settings: {
        fixed: { x: 1, valueOf: 'ok' },
        choice: { x: 2 },
        items: [{ a: 1 }, { a: 2 }],
        outer: { constructor: 'safe', toString: 'text' },
      },
    });
  });

  it('preserves literal data inside default/const/enum and resolves percent-encoded refs', () => {
    const schema = JSON.parse(
      '{"type":"object","definitions":{"__proto__":{"type":"string"}},"properties":{"cfg":{"type":"object","default":{"required":["__proto__"],"$ref":"#/defs/__proto__"}},"refField":{"$ref":"#/definitions/%5F%5Fproto%5F%5F"},"default":{"type":"string","default":"literal-prop"}}}'
    );
    const result = validatePluginSettings<{
      cfg: { required: string[]; $ref: string };
      refField: string;
      default: string;
    }>(schema, { refField: 'ok' });

    expect(result).toEqual({
      valid: true,
      settings: {
        cfg: { required: ['__proto__'], $ref: '#/defs/__proto__' },
        refField: 'ok',
        default: 'literal-prop',
      },
      errors: [],
    });
  });

  it('reports malformed schemas and non-JSON candidates clearly', () => {
    expect(validatePluginSettings({ type: 'not-a-json-type' }, {})).toMatchObject({
      valid: false,
      errors: [{ keyword: 'schema' }],
    });
    expect(validatePluginSettings({ type: 'object' }, { cycle: null })).not.toHaveProperty(
      'throws'
    );

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(validatePluginSettings({ type: 'object' }, circular)).toMatchObject({
      valid: false,
      errors: [
        {
          keyword: 'input',
          message: 'Settings values must not contain circular references',
        },
      ],
    });
  });

  it('rejects async schemas before validating candidate data', () => {
    const result = validatePluginSettings(
      {
        $async: true,
        type: 'object',
        properties: { count: { type: 'integer' } },
      },
      { count: 'invalid' }
    );

    expect(result).toMatchObject({
      valid: false,
      errors: [
        {
          keyword: 'schema',
          message: 'Async plugin settings schemas are not supported',
        },
      ],
    });
  });

  it('reuses one compiled schema through the returned API validator', () => {
    const validate = createPluginSettingsValidator<{ enabled: boolean }>({
      type: 'object',
      additionalProperties: false,
      properties: { enabled: { type: 'boolean', default: true } },
    });

    expect(validate({})).toMatchObject({ valid: true, settings: { enabled: true } });
    expect(validate({ enabled: 'yes' }).valid).toBe(false);
  });

  it('does not reinterpret schema-keyword-like candidate values', () => {
    const settings = {
      required: ['__proto__'],
      $ref: '#/properties/__proto__',
    };

    expect(validatePluginSettings(true, settings)).toMatchObject({
      valid: true,
      settings,
    });
  });

  it('does not rewrite schema keywords inside literal JSON values', () => {
    const literal = JSON.parse(
      '{"required":["__proto__"],"properties":{"$ref":"#/literal/__proto__","__proto__":null}}'
    );
    const schema = JSON.parse(
      JSON.stringify({
        type: 'object',
        properties: {
          payload: {
            type: 'object',
            default: literal,
            const: literal,
            enum: [literal],
            examples: [literal],
          },
        },
      })
    );

    const result = validatePluginSettings(schema, { payload: literal });

    expect(result).toMatchObject({
      valid: true,
      settings: { payload: literal },
    });
  });

  it('evaluates propertyNames and patternProperties against decoded Object.prototype keys', () => {
    const denyProto = validatePluginSettings(
      {
        type: 'object',
        propertyNames: { not: { enum: ['__proto__', 'constructor'] } },
      },
      JSON.parse('{"__proto__":"evil","constructor":"evil"}')
    );
    expect(denyProto.valid).toBe(false);

    expect(
      validatePluginSettings(
        { type: 'object', propertyNames: { enum: ['toString', 'ok'] } },
        { toString: 1 }
      ).valid
    ).toBe(true);

    expect(
      validatePluginSettings({ type: 'object', propertyNames: { minLength: 20 } }, { toString: 1 })
        .valid
    ).toBe(false);

    const patternTypeCheck = validatePluginSettings(
      {
        type: 'object',
        patternProperties: { '^[a-zA-Z]+$': { type: 'number' } },
      },
      { constructor: 'not-a-number', toString: 'not-a-number' }
    );
    expect(patternTypeCheck.valid).toBe(false);
    expect(patternTypeCheck.errors.map(error => error.instancePath)).toEqual([
      '/constructor',
      '/toString',
    ]);

    expect(
      validatePluginSettings(
        { type: 'object', patternProperties: { '^__proto__$': false } },
        JSON.parse('{"__proto__":{"admin":true}}')
      ).valid
    ).toBe(false);

    expect(
      validatePluginSettings(
        {
          type: 'object',
          patternProperties: { '^[a-z]+$': { type: 'string' } },
          additionalProperties: false,
        },
        { constructor: 'ok' }
      ).valid
    ).toBe(true);

    const refIntoPattern = validatePluginSettings(
      {
        type: 'object',
        patternProperties: { constructor: { type: 'string' } },
        properties: { a: { $ref: '#/patternProperties/constructor' } },
      },
      { a: 'hi' }
    );
    expect(refIntoPattern).toMatchObject({ valid: true, settings: { a: 'hi' } });
  });

  it('preserves percent-encoded keys in instancePath and decodes error params and literal sentinel messages', () => {
    const percentResult = validatePluginSettings(
      {
        type: 'object',
        properties: {
          '100%20ok': { type: 'number' },
          'foo%2Fbar': { type: 'number' },
        },
      },
      { '100%20ok': 'bad', 'foo%2Fbar': 'bad' }
    );
    expect(percentResult.valid).toBe(false);
    expect(percentResult.errors.map(error => error.instancePath)).toEqual([
      '/100%20ok',
      '/foo%2Fbar',
    ]);

    const depsResult = validatePluginSettings(
      {
        type: 'object',
        dependencies: { a: ['normal', 'toString', 'valueOf'] },
      },
      { a: 1 }
    );
    expect(depsResult.valid).toBe(false);
    expect(depsResult.errors[0].params.deps).toBe('normal, toString, valueOf');

    const constResult = validatePluginSettings(
      { type: 'object', const: { toString: 'a' } },
      { toString: 'b' }
    );
    expect(constResult.valid).toBe(false);
    expect(constResult.errors[0].params.allowedValue).toEqual({ toString: 'a' });

    const literalSentinelResult = validatePluginSettings(
      {
        type: 'object',
        required: ['__headlamp_json_key__prop___proto__', '__headlamp_json_key__escaped_foo'],
      },
      {}
    );
    expect(literalSentinelResult.valid).toBe(false);
    expect(literalSentinelResult.errors.map(error => error.message)).toEqual([
      "must have required property '__headlamp_json_key__prop___proto__'",
      "must have required property '__headlamp_json_key__escaped_foo'",
    ]);

    const additionalSentinel = validatePluginSettings(
      { type: 'object', additionalProperties: false },
      { __headlamp_json_key__prop_toString: 1 }
    );
    expect(additionalSentinel.valid).toBe(false);
    expect(additionalSentinel.errors[0].params.additionalProperty).toBe(
      '__headlamp_json_key__prop_toString'
    );

    const propNameSentinel = validatePluginSettings(
      { type: 'object', propertyNames: { maxLength: 5 } },
      { __headlamp_json_key__prop_toString: 1 }
    );
    expect(propNameSentinel.valid).toBe(false);
    expect(
      propNameSentinel.errors.find(error => error.keyword === 'propertyNames')?.params.propertyName
    ).toBe('__headlamp_json_key__prop_toString');

    const stringConstSentinel = validatePluginSettings(
      { type: 'string', const: '__headlamp_json_key__prop_toString' },
      'other'
    );
    expect(stringConstSentinel.valid).toBe(false);
    expect(stringConstSentinel.errors[0].params.allowedValue).toBe(
      '__headlamp_json_key__prop_toString'
    );

    const patternSentinel = validatePluginSettings(
      { type: 'string', pattern: '__headlamp_json_key__prop_toString' },
      'other'
    );
    expect(patternSentinel.valid).toBe(false);
    expect(patternSentinel.errors[0].params.pattern).toBe('__headlamp_json_key__prop_toString');
    expect(patternSentinel.errors[0].message).toBe(
      'must match pattern "__headlamp_json_key__prop_toString"'
    );

    const patternPropSchemaPath = validatePluginSettings(
      {
        type: 'object',
        patternProperties: { __headlamp_json_key__prop_toString: { type: 'number' } },
      },
      { __headlamp_json_key__prop_toString: 'bad' }
    );
    expect(patternPropSchemaPath.valid).toBe(false);
    expect(patternPropSchemaPath.errors[0].schemaPath).toBe(
      '#/patternProperties/__headlamp_json_key__prop_toString/type'
    );
  });

  it('covers empty, boolean, and schema-valued object keywords', () => {
    expect(
      validatePluginSettings(
        {
          type: 'object',
          propertyNames: true,
          properties: {},
          patternProperties: {},
          additionalProperties: true,
        },
        { constructor: 'kept' }
      )
    ).toMatchObject({
      valid: true,
      settings: { constructor: 'kept' },
    });

    expect(
      validatePluginSettings(
        {
          type: 'object',
          additionalProperties: { type: 'integer' },
        },
        { first: 1, second: 'invalid' }
      )
    ).toMatchObject({
      valid: false,
      errors: [{ keyword: 'type', instancePath: '/second' }],
    });

    expect(
      validatePluginSettings(
        {
          type: 'object',
          patternProperties: {},
          additionalProperties: false,
        },
        { unknown: true }
      )
    ).toMatchObject({
      valid: false,
      errors: [{ keyword: 'additionalProperties', instancePath: '' }],
    });

    expect(
      validatePluginSettings(
        {
          type: 'object',
          patternProperties: {
            '^allowed': true,
          },
          additionalProperties: false,
        },
        { allowedConstructor: true }
      ).valid
    ).toBe(true);
  });

  it('reports unsupported schema and candidate values without leaking objects', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const candidateResult = validatePluginSettings({ type: 'object' }, circular);
    expect(candidateResult).toMatchObject({
      valid: false,
      settings: null,
      errors: [{ keyword: 'input' }],
    });

    const schemaResult = validatePluginSettings(
      {
        type: 'object',
        required: ['valid', 42],
        properties: { valid: { type: 'string' } },
      } as any,
      { valid: 'value' }
    );
    expect(schemaResult.valid).toBe(false);
    expect(schemaResult.errors[0].keyword).toBe('schema');
  });

  it('rejects every non-JSON candidate shape and omits undefined values', () => {
    for (const candidate of [
      undefined,
      () => 'function',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Symbol('value'),
      1n,
    ]) {
      expect(validatePluginSettings({ type: 'object' }, candidate)).toMatchObject({
        valid: false,
        errors: [{ keyword: 'input' }],
      });
    }

    expect(
      validatePluginSettings(
        {
          type: 'object',
          additionalProperties: false,
        },
        { absent: undefined }
      )
    ).toMatchObject({
      valid: true,
      settings: {},
    });
  });

  it('preserves external references and encodes dependency and literal reference contexts', () => {
    const external = validatePluginSettings(
      {
        $ref: 'https://schemas.example.test/plugin.json',
      },
      {}
    );
    expect(external.valid).toBe(false);
    expect(external.errors[0].keyword).toBe('schema');

    const schema = {
      type: 'object',
      definitions: {
        dependency: {
          type: 'object',
          required: ['toString'],
          properties: { toString: { type: 'string' } },
        },
      },
      dependencies: {
        enabled: [{ $ref: '#/definitions/dependency' }],
      },
      properties: {
        enabled: { type: 'boolean' },
      },
    } as any;
    expect(validatePluginSettings(schema, { enabled: true }).valid).toBe(false);

    const literal = validatePluginSettings(
      {
        type: 'object',
        default: { nested: { $ref: '#/definitions/kept' } },
        definitions: { kept: { type: 'string' } },
      },
      {}
    );
    expect(literal.valid).toBe(true);

    expect(
      validatePluginSettings(
        {
          type: 'object',
          dependencies: {
            alias: { type: 'string' },
          },
          properties: {
            value: { $ref: '#/dependencies/alias' },
          },
        },
        { value: 'ok' }
      ).valid
    ).toBe(true);

    expect(
      validatePluginSettings(
        {
          type: 'object',
          default: { type: 'string' },
          properties: {
            value: { $ref: '#/default' },
          },
        },
        { value: 'ok' }
      ).valid
    ).toBe(true);
  });

  it('rejects malformed percent-encoded $ref fragments instead of escaping % into %25', () => {
    const result = validatePluginSettings(
      {
        type: 'object',
        definitions: {
          '%ZZ': { type: 'string' },
        },
        properties: {
          a: { $ref: '#/definitions/%ZZ' },
        },
      },
      { a: 'hello' }
    );
    expect(result.valid).toBe(false);
    expect(result.errors[0].keyword).toBe('schema');
  });
});
