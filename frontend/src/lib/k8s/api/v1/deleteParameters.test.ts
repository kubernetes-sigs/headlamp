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

import { expectTypeOf } from 'vitest';
import type { DeleteParameters } from './deleteParameters';
import { asQuery } from './formatUrl';

describe('DeleteParameters', () => {
  it('allows deletion without any options', () => {
    const params: DeleteParameters = {};
    expect(asQuery(params)).toBe('');
  });

  it('limits propagation to the Kubernetes deletion policies', () => {
    expectTypeOf<DeleteParameters['propagationPolicy']>().toEqualTypeOf<
      'Foreground' | 'Background' | 'Orphan' | undefined
    >();
  });

  it('preserves a zero grace period alongside dry run and propagation policy', () => {
    const params: DeleteParameters = {
      gracePeriodSeconds: 0,
      dryRun: 'All',
      propagationPolicy: 'Foreground',
    };

    expect(Object.fromEntries(new URLSearchParams(asQuery(params)))).toEqual({
      gracePeriodSeconds: '0',
      dryRun: 'All',
      propagationPolicy: 'Foreground',
    });
  });

  it('distinguishes an explicit empty dry run from an omitted one', () => {
    const params: DeleteParameters = { dryRun: '' };
    expect(asQuery(params)).toBe('?dryRun=');
  });
});
