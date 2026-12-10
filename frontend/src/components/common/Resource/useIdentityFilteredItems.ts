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

import { useEffect, useMemo, useState } from 'react';
import type { KubeObject } from '../../../lib/k8s/KubeObject';
import { IDENTITY_RESET_EVENT, isObjectIdentityCurrent } from '../../../lib/queryClient';

/** Removes rows retained by another identity before rendering a throttled list. */
export function useIdentityFilteredItems<RowItem extends KubeObject>(
  items: RowItem[] | null
): RowItem[] | null {
  const [identityGeneration, setIdentityGeneration] = useState(0);
  useEffect(() => {
    const reset = () => setIdentityGeneration(value => value + 1);
    window.addEventListener(IDENTITY_RESET_EVENT, reset);
    return () => window.removeEventListener(IDENTITY_RESET_EVENT, reset);
  }, []);

  return useMemo(() => {
    if (!items) return items;
    void identityGeneration;
    const current = items.filter(item => {
      if (typeof item.cluster !== 'string') return true;
      return isObjectIdentityCurrent(item, item.cluster);
    });

    return current.length === items.length ? items : current;
  }, [items, identityGeneration]);
}
