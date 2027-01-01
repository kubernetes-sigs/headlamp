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
import type VPA from '../../lib/k8s/vpa';
import { sortByCpuRecommendation, sortByMemoryRecommendation } from './sortByRecommendation';

function vpa(cpu?: string, memory?: string): VPA {
  return {
    targetRecommendations: cpu === undefined && memory === undefined ? null : { cpu, memory },
  } as unknown as VPA;
}

describe('sortByCpuRecommendation', () => {
  it('sorts millicores before whole cores', () => {
    const sorted = [vpa('1'), vpa('500m'), vpa('250m')].sort(sortByCpuRecommendation);
    expect(sorted.map(item => item.targetRecommendations?.cpu)).toEqual(['250m', '500m', '1']);
  });

  it('sorts VPAs without a recommendation first', () => {
    const sorted = [vpa('100m'), vpa(), vpa('50m')].sort(sortByCpuRecommendation);
    expect(sorted[0].targetRecommendations).toBeNull();
    expect(sorted[1].targetRecommendations?.cpu).toBe('50m');
  });

  it('treats equal recommendations as equal', () => {
    expect(sortByCpuRecommendation(vpa('500m'), vpa('0.5'))).toBe(0);
  });
});

describe('sortByMemoryRecommendation', () => {
  it('sorts by bytes across units', () => {
    const sorted = [vpa(undefined, '1Gi'), vpa(undefined, '262144k'), vpa(undefined, '512Mi')].sort(
      sortByMemoryRecommendation
    );
    expect(sorted.map(item => item.targetRecommendations?.memory)).toEqual([
      '262144k',
      '512Mi',
      '1Gi',
    ]);
  });

  it('sorts VPAs without a recommendation first', () => {
    const sorted = [vpa(undefined, '128Mi'), vpa()].sort(sortByMemoryRecommendation);
    expect(sorted[0].targetRecommendations).toBeNull();
  });
});
