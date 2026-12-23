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
import { addQuery } from '../../lib/router/addQuery';
import { setConfig } from '../../redux/configSlice';
import { setNamespaceFilter } from '../../redux/filterSlice';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import { NamespacesAutocomplete, PureNamespacesAutocomplete } from './NamespacesAutocomplete';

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

  it.each(['east+west', 'team+prod', 'team%2Bprod'])(
    'preserves the cluster pathname %s while updating the query',
    cluster => {
      const history = { push: vi.fn() };
      const pathname = `/c/${cluster}/pods`;

      addQuery({ namespace: 'default' }, {}, history, { pathname, search: '' });

      expect(history.push).toHaveBeenCalledWith('?namespace=default');
    }
  );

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

  describe('exclusive select and toggle behavior', () => {
    it('toggles a namespace when clicking its checkbox and keeps the dropdown open', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a', 'team-b']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      fireEvent.focus(screen.getByRole('combobox'));
      const checkboxTeamC = screen.getByRole('checkbox', {
        name: 'Toggle team-c in selection',
      });
      fireEvent.click(checkboxTeamC);

      expect(onChange).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining(['team-a', 'team-b', 'team-c'])
      );
      // Dropdown should remain open (options still visible)
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    it('removes a namespace when unchecking its checkbox and keeps dropdown open', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a', 'team-b']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      fireEvent.focus(screen.getByRole('combobox'));
      const checkboxTeamA = screen.getByRole('checkbox', {
        name: 'Toggle team-a in selection',
      });
      fireEvent.click(checkboxTeamA);

      expect(onChange).toHaveBeenCalledWith(expect.anything(), ['team-b']);
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    it('selects exclusively when clicking the namespace name and closes dropdown', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a', 'team-b']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      fireEvent.focus(screen.getByRole('combobox'));
      const teamCText = screen.getByText('team-c');
      fireEvent.click(teamCText);

      expect(onChange).toHaveBeenCalledWith(expect.anything(), ['team-c']);
      // Dropdown should close
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('selects exclusively when clicking the name of an already-selected namespace', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a', 'team-b']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      fireEvent.focus(screen.getByRole('combobox'));
      const teamAText = screen.getByText('team-a');
      fireEvent.click(teamAText);

      expect(onChange).toHaveBeenCalledWith(expect.anything(), ['team-a']);
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('selects exclusively via keyboard Enter on highlighted option and closes dropdown', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a', 'team-b']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      const input = screen.getByRole('combobox');
      fireEvent.focus(input);
      // Option 0 ('team-a') is initial, 1 ArrowDown moves to option 1 ('team-b')
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(onChange).toHaveBeenCalledWith(expect.anything(), ['team-c']);
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('toggles via keyboard Space on highlighted option and keeps dropdown open', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      const input = screen.getByRole('combobox');
      fireEvent.focus(input);
      // Option 0 ('team-a') is initial, 1 ArrowDown moves to option 1 ('team-b')
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: ' ' });

      expect(onChange).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining(['team-a', 'team-b'])
      );
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    it('selects exclusively via keyboard Enter when the highlighted option is already selected', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a', 'team-b']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      const input = screen.getByRole('combobox');
      fireEvent.focus(input);
      // Move highlight to already-selected 'team-a' (Home) and press Enter.
      fireEvent.keyDown(input, { key: 'Home' });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(onChange).toHaveBeenCalledWith(expect.anything(), ['team-a']);
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('preserves remaining selections when removing a namespace with Backspace', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a', 'team-b']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      const input = screen.getByRole('combobox');
      fireEvent.focus(input);
      fireEvent.keyDown(input, { key: 'Backspace' });

      expect(onChange).toHaveBeenCalledWith(expect.anything(), ['team-b']);
    });

    it('removes the last selected namespace when pressing Backspace', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      const input = screen.getByRole('combobox');
      fireEvent.focus(input);
      fireEvent.keyDown(input, { key: 'Backspace' });

      expect(onChange).toHaveBeenCalledWith(expect.anything(), []);
    });

    it('ignores Space key events during IME composition', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      const input = screen.getByRole('combobox') as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: 'team' } });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      const valueBeforeSpace = input.value;
      expect(valueBeforeSpace).not.toBe('');

      // Native KeyboardEvent with isComposing: true
      fireEvent(
        input,
        new KeyboardEvent('keydown', { key: ' ', isComposing: true, bubbles: true })
      );
      expect(onChange).not.toHaveBeenCalled();
      expect(input.value).toBe(valueBeforeSpace);

      // IME keyCode/which === 229 fallback
      fireEvent.keyDown(input, { key: ' ', which: 229, keyCode: 229 });
      expect(onChange).not.toHaveBeenCalled();
      expect(input.value).toBe(valueBeforeSpace);
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    it('ignores Enter key events during IME composition', () => {
      const onChange = vi.fn();
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b', 'team-c']}
            filter={{ namespaces: new Set(['team-a']) }}
            onChange={onChange}
          />
        </TestContext>
      );

      const input = screen.getByRole('combobox') as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: 'team' } });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      const valueBeforeEnter = input.value;
      expect(valueBeforeEnter).not.toBe('');

      // Native KeyboardEvent with isComposing: true and non-229 keyCode/which
      fireEvent(
        input,
        new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 13,
          which: 13,
          isComposing: true,
          bubbles: true,
        })
      );
      expect(onChange).not.toHaveBeenCalled();
      expect(input.value).toBe(valueBeforeEnter);
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    it('links translated keyboard instructions via aria-describedby while keeping option names clean', () => {
      render(
        <TestContext>
          <PureNamespacesAutocomplete
            namespaceNames={['team-a', 'team-b']}
            filter={{ namespaces: new Set(['team-a']) }}
            onChange={vi.fn()}
          />
        </TestContext>
      );

      const input = screen.getByRole('combobox');
      expect(input).not.toHaveAttribute('aria-describedby');

      fireEvent.focus(input);

      const expectedInstructions =
        'Press Enter to select only the highlighted namespace, or Space to toggle it in the selection.';
      expect(input).toHaveAccessibleDescription(expectedInstructions);

      const optionA = screen.getByRole('option', { name: 'team-a' });
      expect(optionA).toHaveAccessibleName('team-a');
      expect(optionA).toHaveAccessibleDescription(expectedInstructions);
    });
  });
});
