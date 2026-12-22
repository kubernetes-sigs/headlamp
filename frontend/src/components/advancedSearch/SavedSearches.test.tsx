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

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import {
  readSavedAdvancedSearches,
  SAVED_ADVANCED_SEARCHES_KEY,
  writeSavedAdvancedSearches,
} from './savedAdvancedSearches';
import { SavedSearches, updateNamespaceQuery } from './SavedSearches';

function failNextStorageWrite() {
  vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
}

function submitName(input: HTMLElement, method: 'click' | 'Enter') {
  if (method === 'Enter') {
    fireEvent.keyDown(input, { key: 'Enter' });
  } else {
    const button = screen
      .getAllByRole<HTMLButtonElement>('button', { name: 'Save' })
      .find(button => !button.disabled);
    fireEvent.click(button!);
  }
}

describe('SavedSearches', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each(['east+west', 'team+prod', 'team%2Bprod'])(
    'preserves the cluster pathname %s while updating the query',
    cluster => {
      const history = { push: vi.fn() };
      const pathname = `/c/${cluster}/advanced`;

      updateNamespaceQuery(history, { pathname, search: '' }, ['default']);

      expect(history.push).toHaveBeenCalledWith('?namespace=default');
    }
  );

  it('opens the saved searches popover when clicked', () => {
    render(
      <TestContext>
        <SavedSearches rawQuery="" resourcesValue="" onSearchSelected={() => {}} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Saved Searches' }));

    expect(screen.getByText('Save current search')).toBeInTheDocument();
    expect(screen.getByText('No saved searches yet.')).toBeInTheDocument();
  });

  it.each(['click', 'Enter'] as const)('keeps the new name after a failed save via %s', method => {
    render(
      <TestContext>
        <SavedSearches rawQuery="true" resourcesValue="all" onSearchSelected={() => {}} />
      </TestContext>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Saved Searches' }));
    const input = screen.getByRole('textbox', { name: 'Name' });
    fireEvent.change(input, { target: { value: 'My query' } });
    failNextStorageWrite();

    submitName(input, method);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not save searches in local storage.'
    );
    expect(input).toHaveValue('My query');
    expect(readSavedAdvancedSearches()).toEqual([]);

    submitName(input, method);

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(input).toHaveValue('');
    expect(readSavedAdvancedSearches()).toMatchObject([{ name: 'My query', query: 'true' }]);
  });

  it.each(['click', 'Enter'] as const)(
    'keeps the rename field open after a failed save via %s',
    method => {
      writeSavedAdvancedSearches([
        {
          id: 'saved-1',
          name: 'Existing',
          query: 'true',
          resources: 'all',
          namespaces: [],
          createdAt: 1,
        },
      ]);
      render(
        <TestContext>
          <SavedSearches rawQuery="" resourcesValue="all" onSearchSelected={() => {}} />
        </TestContext>
      );
      fireEvent.click(screen.getByRole('button', { name: 'Saved Searches' }));
      fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
      const input = screen.getByDisplayValue('Existing');
      fireEvent.change(input, { target: { value: 'New name' } });
      failNextStorageWrite();

      submitName(input, method);

      expect(screen.getByRole('alert')).toHaveTextContent(
        'Could not save searches in local storage.'
      );
      expect(screen.getByDisplayValue('New name')).toBeInTheDocument();
      expect(readSavedAdvancedSearches()).toMatchObject([{ name: 'Existing' }]);

      submitName(input, method);

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue('New name')).not.toBeInTheDocument();
      expect(screen.getByText('New name')).toBeInTheDocument();
      expect(readSavedAdvancedSearches()).toMatchObject([{ name: 'New name' }]);
    }
  );

  it('clears transient popover state when dismissed', async () => {
    localStorage.setItem(
      SAVED_ADVANCED_SEARCHES_KEY,
      JSON.stringify([
        {
          id: 'saved-1',
          name: 'Existing',
          query: 'true',
          resources: 'all',
          namespaces: [],
          createdAt: 1,
        },
      ])
    );

    render(
      <TestContext>
        <SavedSearches rawQuery="true" resourcesValue="all" onSearchSelected={() => {}} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Saved Searches' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft save name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(screen.getByDisplayValue('Existing')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole('presentation'), { code: 'Escape', key: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByText('Save current search')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Saved Searches' }));

    expect(screen.queryByDisplayValue('Existing')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('');
  });
});
