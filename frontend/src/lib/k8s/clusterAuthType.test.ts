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

import { describe, expect, it, vi } from 'vitest';
import store from '../../redux/stores/store';
import {
  canLogoutFromProvider,
  getClusterAuthQueryState,
  getClusterAuthType,
  isTokenLoginDisabled,
} from './clusterAuthType';

describe('isTokenLoginDisabled', () => {
  const marked = { sample: { name: 'sample', meta_data: { tokenLoginDisabled: true } } } as any;

  it.each(['clusters', 'statelessClusters', 'allClusters'] as const)(
    'reads the mark from %s',
    key => {
      const config = { ...store.getState().config, disableTokenLogin: true, [key]: marked };
      expect(isTokenLoginDisabled(config, 'sample')).toBe(true);
      expect(isTokenLoginDisabled(config, 'other')).toBe(false);
    }
  );

  // A cluster entry can keep its mark after the server stops refusing tokens.
  it('ignores a mark once the server allows token login', () => {
    const config = { ...store.getState().config, disableTokenLogin: false, clusters: marked };
    expect(isTokenLoginDisabled(config, 'sample')).toBe(false);
  });
});

describe('getClusterAuthType', () => {
  it.each(['clusters', 'statelessClusters', 'allClusters'] as const)(
    'recognizes OIDC authentication from %s',
    key => {
      const state = store.getState();
      const spy = vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: { ...state.config, [key]: { sample: { name: 'sample', auth_type: 'oidc' } } },
      });
      expect(getClusterAuthType('sample')).toBe('oidc');
      expect(canLogoutFromProvider('sample')).toBe(key !== 'statelessClusters');
      spy.mockRestore();
    }
  );
  it('preserves stateless override precedence for a shared cluster name', () => {
    const state = store.getState();
    const spy = vi.spyOn(store, 'getState').mockReturnValue({
      ...state,
      config: {
        ...state.config,
        clusters: { sample: { name: 'sample', auth_type: 'oidc' } },
        statelessClusters: { sample: { name: 'sample', auth_type: '' } },
      },
    });
    expect(getClusterAuthType('sample')).toBe('');
    spy.mockRestore();
  });
  it('keeps a stateless OIDC override local-only even with a same-named global provider', () => {
    const state = store.getState();
    const spy = vi.spyOn(store, 'getState').mockReturnValue({
      ...state,
      config: {
        ...state.config,
        clusters: { sample: { name: 'sample', auth_type: 'oidc' } },
        statelessClusters: { sample: { name: 'sample', auth_type: 'oidc' } },
      },
    });
    expect(canLogoutFromProvider('sample')).toBe(false);
    spy.mockRestore();
  });
  it('keeps the auth key aligned with config precedence and fallback state', () => {
    const state = store.getState().config;
    const config = {
      ...state,
      clusters: { sample: { name: 'sample', auth_type: 'oidc', server: 'server' } },
      statelessClusters: {
        sample: { name: 'sample', auth_type: '', server: 'stateless' },
      },
      allClusters: { fallback: { name: 'fallback', auth_type: 'oidc', server: 'fallback' } },
    };

    expect(getClusterAuthQueryState('sample', config).queryKey).toEqual([
      'auth',
      'sample',
      'stateless',
      '',
      'stateless',
    ]);
    expect(getClusterAuthQueryState('fallback', config, null).queryKey).toEqual([
      'auth',
      'fallback',
      'fallback',
      'oidc',
      'fallback',
    ]);
  });
});
