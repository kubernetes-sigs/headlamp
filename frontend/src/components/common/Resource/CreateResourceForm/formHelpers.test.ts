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
import { areContainersValid, parseWholeNumberInput } from './formHelpers';

describe('parseWholeNumberInput', () => {
  it('returns undefined for an empty input so the value is cleared', () => {
    expect(parseWholeNumberInput('')).toBeUndefined();
  });

  it.each([
    ['0', undefined, 0],
    ['3', 0, 3],
    ['1e3', undefined, 1000],
    ['5', 5, 5],
  ])('parses %s with min %s', (raw, min, expected) => {
    expect(parseWholeNumberInput(raw, min)).toBe(expected);
  });

  it.each([
    ['1.5', undefined],
    ['abc', undefined],
    ['Infinity', undefined],
    ['-1', 0],
    ['4', 5],
  ])('ignores %s with min %s', (raw, min) => {
    expect(parseWholeNumberInput(raw, min)).toBeNull();
  });
});

describe('areContainersValid', () => {
  const container = { name: 'app', image: 'nginx' };

  it.each([
    ['one complete container', [container]],
    ['null ports', [{ ...container, ports: null }]],
    [
      'ports at the lower and upper bounds',
      [{ ...container, ports: [{ containerPort: 1 }, { containerPort: 65535 }] }],
    ],
  ])('accepts %s', (_label, value) => {
    expect(areContainersValid(value)).toBe(true);
  });

  it.each([
    ['a non-list value', container],
    ['an empty list', []],
    ['a null entry', [null]],
    ['a blank name', [{ ...container, name: '  ' }]],
    ['a non-string image', [{ ...container, image: 42 }]],
    ['ports that are not a list', [{ ...container, ports: { containerPort: 80 } }]],
    ['a null port entry', [{ ...container, ports: [null] }]],
    ['port 0', [{ ...container, ports: [{ containerPort: 0 }] }]],
    ['port 65536', [{ ...container, ports: [{ containerPort: 65536 }] }]],
    ['a fractional port', [{ ...container, ports: [{ containerPort: 80.5 }] }]],
  ])('rejects %s', (_label, value) => {
    expect(areContainersValid(value)).toBe(false);
  });
});
