/*
 * Copyright 2025 The Kubernetes Authors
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

import { clusterRequest } from '../../../lib/k8s/api/v1/clusterRequests';
import {
  clearCRDSchemaCache,
  toJSONSchema,
  validateAgainstCRDSchema,
  validateYAMLAgainstSchema,
} from './crdSchemaValidation';

vi.mock('../../../lib/k8s/api/v1/clusterRequests', () => ({ clusterRequest: vi.fn() }));

const openAPIV3Schema = {
  type: 'object',
  properties: {
    spec: {
      type: 'object',
      required: ['size'],
      properties: {
        size: { type: 'integer', minimum: 1 },
        mode: { type: 'string', enum: ['fast', 'slow'] },
        port: { 'x-kubernetes-int-or-string': true },
      },
    },
  },
};

const crdList = {
  items: [
    {
      spec: {
        group: 'example.com',
        names: { kind: 'Widget' },
        versions: [{ name: 'v1', schema: { openAPIV3Schema } }],
      },
    },
  ],
};

const header = 'apiVersion: example.com/v1\nkind: Widget\nmetadata:\n  name: w\n';
const schema = toJSONSchema(openAPIV3Schema);
const validate = (text: string) =>
  validateYAMLAgainstSchema(text, 'example.com/v1', 'Widget', schema);

describe('crdSchemaValidation', () => {
  beforeEach(() => {
    clearCRDSchemaCache();
    vi.mocked(clusterRequest).mockReset();
  });

  it('converts int-or-string and nullable', () => {
    const out = toJSONSchema({ 'x-kubernetes-int-or-string': true, type: 'string' });
    expect(out).toEqual({ anyOf: [{ type: 'integer' }, { type: 'string' }] });
    expect(toJSONSchema({ type: 'string', nullable: true })).toEqual({ type: ['string', 'null'] });
  });

  it('keeps nullable on int-or-string, literal enums and numeric exclusive bounds', () => {
    expect(toJSONSchema({ 'x-kubernetes-int-or-string': true, nullable: true })).toEqual({
      anyOf: [{ type: 'integer' }, { type: 'string' }, { type: 'null' }],
    });
    expect(toJSONSchema({ enum: [{ nullable: true }] })).toEqual({ enum: [{ nullable: true }] });
    expect(
      toJSONSchema({
        type: 'integer',
        minimum: 0,
        exclusiveMinimum: true,
        maximum: 5,
        exclusiveMaximum: false,
      })
    ).toEqual({ type: 'integer', exclusiveMinimum: 0, maximum: 5 });
  });

  it('keeps existing anyOf alternatives on int-or-string', () => {
    const converted = toJSONSchema({
      'x-kubernetes-int-or-string': true,
      anyOf: [{ enum: [80, 443] }, { enum: ['http', 'https'] }],
    });
    const check = (value: unknown) =>
      validateYAMLAgainstSchema(
        `apiVersion: example.com/v1\nkind: Widget\nport: ${JSON.stringify(value)}\n`,
        'example.com/v1',
        'Widget',
        { type: 'object', properties: { port: converted } }
      );
    expect(check(80)).toEqual([]);
    expect(check('https')).toEqual([]);
    expect(check(1234)).not.toEqual([]);
    expect(check('ftp')).not.toEqual([]);
    expect(check(true)).not.toEqual([]);
  });

  it('keeps nullable on int-or-string with existing anyOf', () => {
    const converted = toJSONSchema({
      'x-kubernetes-int-or-string': true,
      nullable: true,
      anyOf: [{ enum: [80] }, { enum: ['http'] }],
    });
    const problems = validateYAMLAgainstSchema(
      'apiVersion: example.com/v1\nkind: Widget\nport: null\n',
      'example.com/v1',
      'Widget',
      { type: 'object', properties: { port: converted } }
    );
    expect(problems).toEqual([]);
  });

  it('resolves YAML merge keys before validating', () => {
    expect(validate(header + 'spec:\n  <<: {size: 2}\n')).toEqual([]);
    expect(
      validate(header + 'base: &base\n  size: 0\nspec:\n  <<: *base\n').map(p => p.message)
    ).not.toContain('Missing required field "size"');
  });

  it('accepts a valid resource', () => {
    expect(validate(header + 'spec:\n  size: 2\n  mode: fast\n  port: 80\n')).toEqual([]);
  });

  it('reports a wrong type on the offending line', () => {
    const problems = validate(header + 'spec:\n  size: many\n');
    expect(problems).toHaveLength(1);
    expect(problems[0].message).toBe('Expected integer');
    expect(problems[0].startLineNumber).toBe(6);
  });

  it('reports a missing required field and a bad enum value', () => {
    const messages = validate(header + 'spec:\n  mode: medium\n').map(p => p.message);
    expect(messages).toContain('Missing required field "size"');
    expect(messages).toContain('Must be one of: fast, slow');
  });

  it('fetches the CRD list once and validates against it', async () => {
    vi.mocked(clusterRequest).mockResolvedValue(crdList);
    const text = header + 'spec:\n  size: 0\n';
    expect(await validateAgainstCRDSchema(text, 'c1')).toHaveLength(1);
    await validateAgainstCRDSchema(text, 'c1');
    expect(clusterRequest).toHaveBeenCalledTimes(1);
  });

  it('returns nothing for built-in kinds and when the request fails', async () => {
    vi.mocked(clusterRequest).mockResolvedValue(crdList);
    expect(await validateAgainstCRDSchema('apiVersion: v1\nkind: Pod\n', 'c1')).toEqual([]);
    clearCRDSchemaCache();
    vi.mocked(clusterRequest).mockRejectedValue(new Error('forbidden'));
    expect(await validateAgainstCRDSchema(header + 'spec:\n  size: x\n', 'c1')).toEqual([]);
  });
});
