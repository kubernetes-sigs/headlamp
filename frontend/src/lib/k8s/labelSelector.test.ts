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

import { describe, expect, it } from 'vitest';
import { matchExpressionSimplifier, matchLabelsSimplifier } from './labelSelector';

describe('matchLabelsSimplifier', () => {
  it('returns an empty string when matchLabels is undefined', () => {
    expect(matchLabelsSimplifier(undefined)).toBe('');
  });

  it('returns an empty array for an empty matchLabels map', () => {
    expect(matchLabelsSimplifier({})).toEqual([]);
  });

  it('formats labels using colon separator by default', () => {
    expect(matchLabelsSimplifier({ app: 'web', tier: 'frontend' })).toEqual([
      'app: web',
      'tier: frontend',
    ]);
  });

  it('formats labels using equals separator when isEqualSeperator is true', () => {
    expect(matchLabelsSimplifier({ app: 'web', tier: 'frontend' }, true)).toEqual([
      'app=web',
      'tier=frontend',
    ]);
  });

  it('preserves Kubernetes domain-prefixed keys and empty label values', () => {
    const labels = {
      'app.kubernetes.io/name': 'headlamp',
      'app.kubernetes.io/part-of': '',
    };

    expect(matchLabelsSimplifier(labels)).toEqual([
      'app.kubernetes.io/name: headlamp',
      'app.kubernetes.io/part-of: ',
    ]);
    expect(matchLabelsSimplifier(labels, true)).toEqual([
      'app.kubernetes.io/name=headlamp',
      'app.kubernetes.io/part-of=',
    ]);
  });
});

describe('matchExpressionSimplifier', () => {
  it('returns an empty string when matchExpressions is undefined', () => {
    expect(matchExpressionSimplifier(undefined)).toBe('');
  });

  it('returns an empty array for an empty matchExpressions list', () => {
    expect(matchExpressionSimplifier([])).toEqual([]);
  });

  it.each([
    ['Equals', ['web'], 'app=web'],
    ['DoubleEquals', ['api'], 'app==api'],
    ['NotEquals', ['worker'], 'app!=worker'],
    ['GreaterThan', ['10'], 'app>10'],
    ['LessThan', ['5'], 'app<5'],
  ])('formats %s operator', (operator, values, expected) => {
    expect(matchExpressionSimplifier([{ key: 'app', operator, values }])).toEqual([expected]);
  });

  it.each([
    ['Equals', 'app='],
    ['DoubleEquals', 'app=='],
    ['NotEquals', 'app!='],
    ['GreaterThan', 'app>'],
    ['LessThan', 'app<'],
  ])('defaults missing value to empty string for %s operator', (operator, expected) => {
    expect(matchExpressionSimplifier([{ key: 'app', operator, values: [] }])).toEqual([expected]);
  });

  it('uses only the first value for single-value operators', () => {
    expect(
      matchExpressionSimplifier([{ key: 'app', operator: 'Equals', values: ['first', 'second'] }])
    ).toEqual(['app=first']);
  });

  it('formats Exists and DoesNotExist while ignoring any provided values', () => {
    expect(
      matchExpressionSimplifier([
        { key: 'env', operator: 'Exists', values: [] },
        { key: 'canary', operator: 'Exists', values: ['ignored'] },
        { key: 'legacy', operator: 'DoesNotExist', values: [] },
        { key: 'deprecated', operator: 'DoesNotExist', values: ['ignored'] },
      ])
    ).toEqual(['env', 'canary', '!legacy', '!deprecated']);
  });

  it('formats In and NotIn with sorted parenthesized values without mutating input', () => {
    const inValues = ['prod', 'dev', 'staging'];
    const notInValues = ['canary', 'alpha'];

    const result = matchExpressionSimplifier([
      { key: 'env', operator: 'In', values: inValues },
      { key: 'track', operator: 'NotIn', values: notInValues },
    ]);

    expect(result).toEqual(['env in (dev,prod,staging)', 'track notin (alpha,canary)']);
    expect(inValues).toEqual(['prod', 'dev', 'staging']);
    expect(notInValues).toEqual(['canary', 'alpha']);
  });

  it('handles empty, single-item, duplicate, and undefined values for In and NotIn', () => {
    expect(
      matchExpressionSimplifier([
        { key: 'zone', operator: 'In', values: [] },
        { key: 'tier', operator: 'NotIn', values: ['only'] },
        { key: 'arch', operator: 'In', values: ['arm64', 'amd64', 'arm64'] },
        { key: 'region', operator: 'In', values: undefined as unknown as string[] },
      ])
    ).toEqual(['zone in ()', 'tier notin (only)', 'arch in (amd64,arm64,arm64)', 'region in ()']);
  });

  it('appends sorted comma-separated values directly for unrecognized operators', () => {
    expect(
      matchExpressionSimplifier([{ key: 'custom', operator: 'UnknownOp', values: ['b', 'a'] }])
    ).toEqual(['customa,b']);
  });

  it('preserves expression order when formatting mixed expressions', () => {
    expect(
      matchExpressionSimplifier([
        { key: 'app.kubernetes.io/name', operator: 'In', values: ['web', 'api'] },
        { key: 'release', operator: 'NotEquals', values: ['canary'] },
        { key: 'managed', operator: 'Exists', values: [] },
        { key: 'deprecated', operator: 'DoesNotExist', values: [] },
        { key: 'replicas', operator: 'GreaterThan', values: ['2'] },
      ])
    ).toEqual([
      'app.kubernetes.io/name in (api,web)',
      'release!=canary',
      'managed',
      '!deprecated',
      'replicas>2',
    ]);
  });
});
