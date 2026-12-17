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

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDiscoveredNamespaces, storeClusterSettings } from '../../helpers/clusterSettings';
import { AllowedNamespacesResolutionContext } from '../../lib/k8s/allowedNamespacesContext';
import Namespace from '../../lib/k8s/namespace';
import { getSavedNamespaces } from '../../lib/storage';
import { setConfig } from '../../redux/configSlice';
import { setNamespaceFilter } from '../../redux/filterSlice';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import { NamespacesAutocomplete } from './NamespacesAutocomplete';

/** Makes the namespace list (of all the selected clusters) return these names. */
function listNamespaces(names: string[]) {
  vi.spyOn(Namespace, 'useList').mockReturnValue([
    names.map(name => ({ metadata: { name } })),
    null,
  ] as unknown as ReturnType<typeof Namespace.useList>);
}

/** Renders the filter for the clusters in the URL and returns the namespaces it offers. */
function offeredNamespaces(clusters: string) {
  // Some cluster hooks read the browser's URL rather than the router's, so set both.
  window.history.pushState({}, '', `/c/${clusters}/pods`);
  render(
    <TestContext routerMap={{ cluster: clusters }} urlPrefix="/c">
      <NamespacesAutocomplete />
    </TestContext>
  );
  fireEvent.focus(screen.getByRole('combobox'));
  return screen.getAllByRole('option').map(option => option.textContent);
}

describe('NamespacesAutocomplete', () => {
  beforeEach(() => {
    store.dispatch(setNamespaceFilter([]));
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('offers the allowed namespaces of a cluster that has them', () => {
    storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a', 'default'] });
    listNamespaces(['default', 'kube-system', 'team-a']);

    expect(offeredNamespaces('cluster-a')).toEqual(['default', 'team-a']);
  });

  it('offers the listed namespaces of a cluster without allowed namespaces', () => {
    listNamespaces(['kube-system', 'default', 'shop']);

    expect(offeredNamespaces('cluster-b')).toEqual(['default', 'kube-system', 'shop']);
  });

  it('offers the allowed namespaces of every selected cluster that has them', () => {
    storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a'] });
    storeClusterSettings('cluster-b', { allowedNamespaces: ['team-b'] });
    listNamespaces(['default', 'team-a', 'team-b']);

    expect(offeredNamespaces('cluster-a+cluster-b')).toEqual(['team-a', 'team-b']);
  });

  it('lists the namespaces of a selected cluster without allowed namespaces, whatever the order', () => {
    storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a'] });
    listNamespaces(['default', 'shop']);

    // cluster-a only allows team-a, but cluster-b has no limit, so its namespaces stay
    // filterable, and team-a is kept even if cluster-a's namespaces can't be listed.
    expect(offeredNamespaces('cluster-a+cluster-b')).toEqual(['default', 'shop', 'team-a']);
  });

  it('gives the same namespaces with the clusters selected in the other order', () => {
    storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a'] });
    listNamespaces(['default', 'shop']);

    expect(offeredNamespaces('cluster-b+cluster-a')).toEqual(['default', 'shop', 'team-a']);
  });

  it("doesn't fall back to the kubeconfig namespace while allowed namespaces are offered", () => {
    store.dispatch(
      setConfig({
        clusters: {
          'cluster-a': { name: 'cluster-a', meta_data: { namespace: 'default' } },
          'cluster-b': { name: 'cluster-b' },
        } as any,
      })
    );
    storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a'] });
    // cluster-a may not list namespaces, and cluster-b hasn't answered yet.
    vi.spyOn(Namespace, 'useList').mockReturnValue([
      [],
      { status: 403, message: 'forbidden' },
    ] as unknown as ReturnType<typeof Namespace.useList>);

    expect(offeredNamespaces('cluster-a+cluster-b')).toEqual(['team-a']);
    // Picking default would hide everything, since cluster-a only allows team-a.
    expect([...store.getState().filter.namespaces]).toEqual([]);
  });

  it('offers discovered namespaces and follows later changes of the discovery', () => {
    listNamespaces(['from-cluster-api']);
    setDiscoveredNamespaces('cluster-d', ['team-a']);
    try {
      window.history.pushState({}, '', '/c/cluster-d/pods');
      render(
        <TestContext routerMap={{ cluster: 'cluster-d' }} urlPrefix="/c">
          <NamespacesAutocomplete />
        </TestContext>
      );
      const options = () => {
        fireEvent.focus(screen.getByRole('combobox'));
        return screen.queryAllByRole('option').map(option => option.textContent);
      };
      expect(options()).toEqual(['team-a']);

      // A background refresh finds a new namespace.
      act(() => setDiscoveredNamespaces('cluster-d', ['team-a', 'team-b']));
      expect(options()).toEqual(['team-a', 'team-b']);

      // The restriction is dropped: back to the cluster's own list.
      act(() => setDiscoveredNamespaces('cluster-d', null));
      expect(options()).toEqual(['from-cluster-api']);
    } finally {
      setDiscoveredNamespaces('cluster-d', null);
    }
  });

  it('offers newly allowed namespaces when the allowed namespaces are resolved again', () => {
    storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a'] });
    storeClusterSettings('cluster-b', { allowedNamespaces: ['team-b'] });
    listNamespaces([]);
    window.history.pushState({}, '', '/c/cluster-a+cluster-b/pods');
    const tree = (key: string) => (
      <AllowedNamespacesResolutionContext.Provider value={key}>
        <TestContext routerMap={{ cluster: 'cluster-a+cluster-b' }} urlPrefix="/c">
          <NamespacesAutocomplete />
        </TestContext>
      </AllowedNamespacesResolutionContext.Provider>
    );
    const view = render(tree('v1'));
    fireEvent.focus(screen.getByRole('combobox'));
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['team-a', 'team-b']);

    storeClusterSettings('cluster-b', { allowedNamespaces: ['team-b', 'newly-allowed'] });
    view.rerender(tree('v2'));

    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual([
      'newly-allowed',
      'team-a',
      'team-b',
    ]);
  });

  describe('when the namespace list of a cluster fails', () => {
    const kubeconfigNamespaces = () =>
      store.dispatch(
        setConfig({
          clusters: {
            'cluster-a': { name: 'cluster-a', meta_data: { namespace: 'a-default' } },
            'cluster-b': { name: 'cluster-b', meta_data: { namespace: 'b-default' } },
          } as any,
        })
      );

    /** Makes the namespace list return these names together with a failure of some clusters. */
    function listWithFailures(names: string[], failedClusters: string[]) {
      vi.spyOn(Namespace, 'useList').mockReturnValue(
        Object.assign(
          [names.map(name => ({ metadata: { name } })), { status: 403, message: 'forbidden' }],
          { errors: failedClusters.map(cluster => ({ cluster })) }
        ) as unknown as ReturnType<typeof Namespace.useList>
      );
    }

    it.each(['cluster-a+cluster-b', 'cluster-b+cluster-a'])(
      "offers the kubeconfig namespace of an unrestricted cluster that can't list (%s)",
      clusters => {
        kubeconfigNamespaces();
        storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a'] });
        listWithFailures([], ['cluster-b']);

        expect(offeredNamespaces(clusters)).toEqual(['b-default', 'team-a']);
        expect([...store.getState().filter.namespaces]).toEqual([]);
      }
    );

    it.each(['cluster-b+cluster-c', 'cluster-c+cluster-b'])(
      'offers it next to the namespaces another cluster listed (%s)',
      clusters => {
        kubeconfigNamespaces();
        listWithFailures(['c-api'], ['cluster-b']);

        expect(offeredNamespaces(clusters)).toEqual(['b-default', 'c-api']);
      }
    );

    it.each(['cluster-a+cluster-b', 'cluster-b+cluster-a'])(
      'does not offer the kubeconfig namespace of a cluster whose selector resolves empty (%s)',
      clusters => {
        kubeconfigNamespaces();
        // The selector matches no namespace, which is still a restriction.
        storeClusterSettings('cluster-a', { allowedNamespacesSelector: 'team=none' });
        listWithFailures([], ['cluster-b']);

        expect(offeredNamespaces(clusters)).toEqual(['b-default']);
        // Selecting a-default would not return anything from cluster-a.
        expect([...store.getState().filter.namespaces]).toEqual([]);
      }
    );
  });

  describe('when the selected namespaces are no longer available', () => {
    /** Selects (and saves) these namespaces for the cluster, as a restore from storage would. */
    function selectNamespaces(cluster: string, namespaces: string[]) {
      window.history.pushState({}, '', `/c/${cluster}/pods`);
      store.dispatch(setNamespaceFilter(namespaces));
    }

    function renderFilter(cluster: string) {
      render(
        <TestContext routerMap={{ cluster }} urlPrefix="/c">
          <NamespacesAutocomplete />
        </TestContext>
      );
    }

    const selected = () => [...store.getState().filter.namespaces].sort();

    it('removes the ones the cluster no longer lists', () => {
      selectNamespaces('cluster-b', ['deleted', 'default']);
      listNamespaces(['default', 'kube-system']);
      renderFilter('cluster-b');

      expect(selected()).toEqual(['default']);
      expect(getSavedNamespaces('cluster-b')).toEqual(['default']);
    });

    it('removes all of them when the cluster lists no namespaces', () => {
      selectNamespaces('cluster-b', ['deleted-1', 'deleted-2']);
      listNamespaces([]);
      renderFilter('cluster-b');

      expect(selected()).toEqual([]);
    });

    it('removes the ones the cluster no longer allows', () => {
      storeClusterSettings('cluster-a', { allowedNamespaces: ['team-a', 'team-b'] });
      selectNamespaces('cluster-a', ['team-a', 'not-allowed']);
      listNamespaces(['team-a', 'team-b', 'not-allowed']);
      renderFilter('cluster-a');

      expect(selected()).toEqual(['team-a']);
    });

    it('keeps them while the namespace list is loading', () => {
      selectNamespaces('cluster-b', ['my-namespace']);
      vi.spyOn(Namespace, 'useList').mockReturnValue(
        Object.assign([null, null], { isLoading: true }) as unknown as ReturnType<
          typeof Namespace.useList
        >
      );
      renderFilter('cluster-b');

      expect(selected()).toEqual(['my-namespace']);
    });

    it("keeps them when the namespaces can't be listed", () => {
      selectNamespaces('cluster-b', ['my-namespace']);
      vi.spyOn(Namespace, 'useList').mockReturnValue([
        [],
        { status: 403, message: 'forbidden' },
      ] as unknown as ReturnType<typeof Namespace.useList>);
      renderFilter('cluster-b');

      expect(selected()).toEqual(['my-namespace']);
    });

    it("doesn't overwrite a cluster's saved namespaces with the previous cluster's ones", () => {
      selectNamespaces('cluster-b', ['team-b']);
      selectNamespaces('cluster-a', ['team-a']);
      // Back to cluster-b, before its saved namespaces are restored.
      window.history.pushState({}, '', '/c/cluster-b/pods');
      listNamespaces(['team-b']);
      renderFilter('cluster-b');

      expect(getSavedNamespaces('cluster-b')).toEqual(['team-b']);
    });
  });
});
