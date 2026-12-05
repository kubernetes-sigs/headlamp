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

import { describe, expect, it, vi } from 'vitest';
import { setConfig, setStatelessConfig } from '../redux/configSlice';
import store from '../redux/stores/store';
import { onSchemaCacheInvalidation } from './schemaCacheInvalidation';

describe('schema connection lifecycle wiring', () => {
  it('invalidates same-name replacements and removals but ignores equivalent config polls', () => {
    const original = store.getState().config.clusters;
    const notify = vi.fn();
    const unsubscribe = onSchemaCacheInvalidation(notify);
    try {
      store.dispatch(
        setConfig({ clusters: { lifecycle: { name: 'lifecycle', server: 'first' } } as any })
      );
      notify.mockClear();
      store.dispatch(
        setConfig({ clusters: { lifecycle: { name: 'lifecycle', server: 'first' } } as any })
      );
      expect(notify).not.toHaveBeenCalled();
      store.dispatch(
        setConfig({
          clusters: {
            lifecycle: {
              name: 'lifecycle',
              server: 'replacement',
              connection_revision: 'rev-1',
            },
          } as any,
        })
      );
      expect(notify.mock.calls).toEqual([['lifecycle']]);
      notify.mockClear();
      store.dispatch(
        setConfig({
          clusters: {
            lifecycle: {
              name: 'lifecycle',
              server: 'replacement',
              connection_revision: 'rev-2',
            },
          } as any,
        })
      );
      expect(notify.mock.calls).toEqual([['lifecycle']]);
      notify.mockClear();
      store.dispatch(setConfig({ clusters: {} }));
      expect(notify.mock.calls).toEqual([['lifecycle']]);
    } finally {
      unsubscribe();
      store.dispatch(setConfig({ clusters: original }));
    }
  });
});

describe('replica-scoped connection revisions', () => {
  it('does not repeatedly invalidate when config polls alternate between replicas', () => {
    const original = store.getState().config.clusters;
    const notify = vi.fn();
    const unsubscribe = onSchemaCacheInvalidation(notify);
    const poll = (revision: string) =>
      store.dispatch(
        setConfig({
          clusters: {
            replicas: { name: 'replicas', server: 'https://same', connection_revision: revision },
          } as any,
        })
      );
    try {
      poll('replica-a:old-a');
      poll('replica-b:old-b');
      notify.mockClear();
      for (const revision of ['replica-a:old-a', 'replica-b:old-b', 'replica-a:old-a'])
        poll(revision);
      expect(notify).not.toHaveBeenCalled();
      poll('replica-b:new-b');
      expect(notify.mock.calls).toEqual([['replicas']]);
      notify.mockClear();
      poll('replica-a:old-a');
      poll('replica-b:new-b');
      expect(notify).not.toHaveBeenCalled();
      store.dispatch(setConfig({ clusters: {} }));
      notify.mockClear();
      poll('replica-b:new-b');
      expect(notify.mock.calls).toEqual([['replicas']]);
    } finally {
      unsubscribe();
      store.dispatch(setConfig({ clusters: original }));
    }
  });
});

describe('overlapping global and stateless connection names', () => {
  it('compares the effective stateless connection once and detects shadow removal', () => {
    const original = store.getState().config;
    const notify = vi.fn();
    const unsubscribe = onSchemaCacheInvalidation(notify);
    const globalPoll = (revision: string) =>
      store.dispatch(
        setConfig({
          clusters: {
            overlap: { name: 'overlap', server: 'global', connection_revision: revision },
          } as any,
        })
      );
    const statelessPoll = (server: string) =>
      store.dispatch(
        setStatelessConfig({
          statelessClusters: {
            overlap: { name: 'overlap', server },
          } as any,
        })
      );
    try {
      globalPoll('global-a:a1');
      globalPoll('global-b:b1');
      statelessPoll('stateless');
      notify.mockClear();
      for (const revision of ['global-a:a1', 'global-b:b1', 'global-a:a1']) {
        globalPoll(revision);
        statelessPoll('stateless');
      }
      expect(notify).not.toHaveBeenCalled();
      statelessPoll('replacement');
      expect(notify.mock.calls).toEqual([['overlap']]);
      notify.mockClear();
      store.dispatch(setStatelessConfig({ statelessClusters: {} }));
      expect(notify.mock.calls).toEqual([['overlap']]);
      globalPoll('global-b:b1');
      notify.mockClear();
      globalPoll('global-a:a1');
      globalPoll('global-b:b1');
      expect(notify).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      store.dispatch(setStatelessConfig({ statelessClusters: original.statelessClusters }));
      store.dispatch(setConfig({ clusters: original.clusters }));
    }
  });
});
