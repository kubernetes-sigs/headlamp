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
import type { LabelSelector } from './cluster';
import { matchExpressionSimplifier, matchLabelsSimplifier } from './labelSelector';

describe('matchLabelsSimplifier', () => {
  it('returns empty string when matchLabels is undefined', () => {
    expect(matchLabelsSimplifier(undefined)).toBe('');
  });

  it('returns empty array when matchLabels is empty object', () => {
    expect(matchLabelsSimplifier({})).toEqual([]);
  });

  it('formats labels with ": " separator by default', () => {
    expect(matchLabelsSimplifier({ app: 'nginx', env: 'prod' })).toEqual([
      'app: nginx',
      'env: prod',
    ]);
  });

  it('formats labels with "=" separator when isEqualSeperator is true', () => {
    expect(matchLabelsSimplifier({ app: 'nginx', tier: 'frontend' }, true)).toEqual([
      'app=nginx',
      'tier=frontend',
    ]);
  });
});

describe('matchExpressionSimplifier', () => {
  it('returns empty string when matchExpressions is undefined', () => {
    expect(matchExpressionSimplifier(undefined)).toBe('');
  });

  it('returns empty array when matchExpressions is empty', () => {
    expect(matchExpressionSimplifier([])).toEqual([]);
  });

  it('simplifies single-value comparison operators', () => {
    const expressions: NonNullable<LabelSelector['matchExpressions']> = [
      { key: 'env', operator: 'Equals', values: ['prod'] },
      { key: 'tier', operator: 'DoubleEquals', values: ['backend'] },
      { key: 'team', operator: 'NotEquals', values: ['legacy'] },
      { key: 'replicas', operator: 'GreaterThan', values: ['2'] },
      { key: 'priority', operator: 'LessThan', values: ['10'] },
    ];

    expect(matchExpressionSimplifier(expressions)).toEqual([
      'env=prod',
      'tier==backend',
      'team!=legacy',
      'replicas>2',
      'priority<10',
    ]);
  });

  it('simplifies In and NotIn operators with sorted values wrapped in parentheses', () => {
    const expressions: NonNullable<LabelSelector['matchExpressions']> = [
      { key: 'zone', operator: 'In', values: ['us-west-2', 'us-east-1', 'eu-central-1'] },
      { key: 'env', operator: 'NotIn', values: ['staging', 'dev'] },
    ];

    expect(matchExpressionSimplifier(expressions)).toEqual([
      'zone in (eu-central-1,us-east-1,us-west-2)',
      'env notin (dev,staging)',
    ]);
  });

  it('simplifies Exists and DoesNotExist operators without values', () => {
    const expressions = [
      { key: 'monitoring', operator: 'Exists' },
      { key: 'deprecated', operator: 'DoesNotExist' },
    ] as NonNullable<LabelSelector['matchExpressions']>;

    expect(matchExpressionSimplifier(expressions)).toEqual(['monitoring', '!deprecated']);
  });

  it('handles missing or empty values safely for single-value operators', () => {
    const expressions = [
      { key: 'env', operator: 'Equals', values: [] },
      { key: 'tier', operator: 'NotEquals' },
    ] as NonNullable<LabelSelector['matchExpressions']>;

    expect(matchExpressionSimplifier(expressions)).toEqual(['env=', 'tier!=']);
  });
});
