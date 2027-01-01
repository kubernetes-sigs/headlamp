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
import { getSelectedResourcesValue } from './selectedResources';

describe('selectedResources', () => {
  it('does not expand a saved selection when discovery returns different resources', () => {
    expect(getSelectedResourcesValue(new Set(['v1/pods']), ['v1/services'])).toBe('v1/pods');
  });

  it('serializes selected resources without treating an empty resource list as all', () => {
    expect(getSelectedResourcesValue(new Set(), [])).toBe('');
    expect(getSelectedResourcesValue(new Set(), undefined)).toBe('');
    expect(getSelectedResourcesValue(new Set(['v1/pods']), ['v1/pods'])).toBe('all');
    expect(getSelectedResourcesValue(new Set(['v1/pods']), ['v1/pods', 'v1/services'])).toBe(
      'v1/pods'
    );
  });
});
