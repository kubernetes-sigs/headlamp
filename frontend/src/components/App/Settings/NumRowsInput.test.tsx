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

import { configureStore } from '@reduxjs/toolkit';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getTablesRowsPerPage,
  maxTablesRowsPerPage,
  minTablesRowsPerPage,
  setTablesRowsPerPage,
} from '../../../helpers/tablesRowsPerPage';
import configReducer, {
  defaultTableRowsPerPageOptions,
  setAppSettings,
} from '../../../redux/configSlice';
import { TestContext } from '../../../test';
import NumRowsInput from './NumRowsInput';

function createConfigStore(tableRowsPerPageOptions?: number[]) {
  const store = configureStore({
    reducer: {
      config: configReducer,
    },
  });
  if (tableRowsPerPageOptions) {
    store.dispatch(setAppSettings({ tableRowsPerPageOptions }));
  }
  return store;
}

function renderNumRowsInput({
  defaultValue = defaultTableRowsPerPageOptions,
  disabled = false,
  store = createConfigStore(defaultValue),
}: {
  defaultValue?: number[];
  disabled?: boolean;
  store?: ReturnType<typeof createConfigStore>;
} = {}) {
  const result = render(
    <TestContext store={store}>
      <span id="rows-per-page-label">Rows per page</span>
      <NumRowsInput
        defaultValue={defaultValue}
        nameLabelID="rows-per-page-label"
        disabled={disabled}
      />
    </TestContext>
  );

  return { ...result, store };
}

describe('NumRowsInput', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('initializes from stored rows-per-page when present in defaultValue', () => {
    setTablesRowsPerPage(50);

    renderNumRowsInput();

    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('50');
  });

  it('falls back to the default option when stored value is not in defaultValue', () => {
    setTablesRowsPerPage(75);

    renderNumRowsInput({ defaultValue: [15, 25, 50, 100] });

    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('15');
    expect(getTablesRowsPerPage()).toBe(15);
  });

  it('updates selection and localStorage when choosing a preset option', async () => {
    const user = userEvent.setup();
    renderNumRowsInput();

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    const listbox = screen.getByRole('listbox');
    await user.click(within(listbox).getByRole('option', { name: '100' }));

    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('100');
    expect(getTablesRowsPerPage()).toBe(100);
  });

  it('validates custom row input and shows suggestion/error states', async () => {
    const user = userEvent.setup();
    renderNumRowsInput({ defaultValue: [15, 25, 50, 75, 100] });

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    await user.click(screen.getByRole('option', { name: 'Custom value' }));

    const input = screen.getByPlaceholderText('Custom row value') as HTMLInputElement;
    const applyButton = screen.getByRole('button', { name: 'Apply' });
    const suggestionText = `Enter a value between ${minTablesRowsPerPage} and ${maxTablesRowsPerPage}.`;

    expect(input).toHaveFocus();
    expect(input.value).toBe('75');
    expect(applyButton).toBeEnabled();
    expect(screen.getByText(suggestionText)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '4' } });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(applyButton).toBeDisabled();

    fireEvent.change(input, { target: { value: '1001' } });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(applyButton).toBeDisabled();

    fireEvent.change(input, { target: { value: '' } });
    expect(input).toHaveAttribute('aria-invalid', 'false');
    expect(applyButton).toBeDisabled();
  });

  it('applies a valid custom value, sorts options, and persists selection', async () => {
    const user = userEvent.setup();
    const { store } = renderNumRowsInput();

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    await user.click(screen.getByRole('option', { name: 'Custom value' }));

    const input = screen.getByPlaceholderText('Custom row value');
    fireEvent.change(input, { target: { value: '75' } });
    await user.click(screen.getByRole('button', { name: 'Apply' }));

    expect(store.getState().config.settings.tableRowsPerPageOptions).toEqual([15, 25, 50, 75, 100]);
    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('75');
    expect(getTablesRowsPerPage()).toBe(75);
  });

  it('deduplicates when an existing preset value is applied in custom mode', async () => {
    const user = userEvent.setup();
    const { store } = renderNumRowsInput();

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    await user.click(screen.getByRole('option', { name: 'Custom value' }));

    const input = screen.getByPlaceholderText('Custom row value');
    fireEvent.change(input, { target: { value: '50' } });
    await user.click(screen.getByRole('button', { name: 'Apply' }));

    expect(store.getState().config.settings.tableRowsPerPageOptions).toEqual([15, 25, 50, 100]);
    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('50');
    expect(getTablesRowsPerPage()).toBe(50);
  });

  it('resets custom options from the custom input delete button', async () => {
    const user = userEvent.setup();
    const { store } = renderNumRowsInput({ defaultValue: [15, 25, 50, 75, 100] });
    expect(store.getState().config.settings.tableRowsPerPageOptions).toEqual([15, 25, 50, 75, 100]);

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    await user.click(screen.getByRole('option', { name: 'Custom value' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    expect(store.getState().config.settings.tableRowsPerPageOptions).toEqual(
      defaultTableRowsPerPageOptions
    );
    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('15');
    expect(getTablesRowsPerPage()).toBe(15);
  });

  it('deletes a custom option directly from the dropdown menu', async () => {
    const user = userEvent.setup();
    setTablesRowsPerPage(75);
    const { store } = renderNumRowsInput({ defaultValue: [15, 25, 50, 75, 100] });
    expect(store.getState().config.settings.tableRowsPerPageOptions).toEqual([15, 25, 50, 75, 100]);

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    const listbox = screen.getByRole('listbox');
    const deleteButtons = within(listbox).getAllByRole('button', { name: 'Delete' });
    expect(deleteButtons).toHaveLength(1);

    await user.click(deleteButtons[0]);

    expect(store.getState().config.settings.tableRowsPerPageOptions).toEqual(
      defaultTableRowsPerPageOptions
    );
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('15');
    expect(getTablesRowsPerPage()).toBe(15);
  });

  it('disables the select control when disabled is true', () => {
    renderNumRowsInput({ disabled: true });

    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('syncs selectedValue when defaultValue updates asynchronously while keeping custom mode', async () => {
    const user = userEvent.setup();
    setTablesRowsPerPage(50);
    const store = createConfigStore();
    const { rerender } = render(
      <TestContext store={store}>
        <span id="rows-per-page-label">Rows per page</span>
        <NumRowsInput defaultValue={[15, 25, 50, 100]} nameLabelID="rows-per-page-label" />
      </TestContext>
    );

    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('50');

    rerender(
      <TestContext store={store}>
        <span id="rows-per-page-label">Rows per page</span>
        <NumRowsInput defaultValue={[20, 40]} nameLabelID="rows-per-page-label" />
      </TestContext>
    );

    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('20');
    expect(getTablesRowsPerPage()).toBe(20);

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    await user.click(screen.getByRole('option', { name: 'Custom value' }));

    rerender(
      <TestContext store={store}>
        <span id="rows-per-page-label">Rows per page</span>
        <NumRowsInput defaultValue={[20, 40, 80]} nameLabelID="rows-per-page-label" />
      </TestContext>
    );

    expect(screen.getByPlaceholderText('Custom row value')).toBeInTheDocument();
  });

  it('clears stale errorMessage and customValue when deleting from custom mode', async () => {
    const user = userEvent.setup();
    renderNumRowsInput();

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    await user.click(screen.getByRole('option', { name: 'Custom value' }));

    const input = screen.getByPlaceholderText('Custom row value');
    await user.clear(input);
    await user.type(input, '0');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('combobox', { name: 'Rows per page' })).toHaveTextContent('15');

    await user.click(screen.getByRole('combobox', { name: 'Rows per page' }));
    await user.click(screen.getByRole('option', { name: 'Custom value' }));

    const resetInput = screen.getByPlaceholderText('Custom row value');
    expect(resetInput).toHaveValue(15);
    expect(resetInput).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
  });
});
