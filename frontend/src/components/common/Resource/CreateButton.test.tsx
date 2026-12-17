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

import { createTheme, ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../../test';

const testTheme = createTheme({
  palette: {
    sidebar: {
      color: '#ffffff',
      actionBackground: '#1976d2',
    },
  },
} as any);

function renderWithTheme(ui: React.ReactElement) {
  return render(
    <ThemeProvider theme={testTheme}>
      <TestContext>{ui}</TestContext>
    </ThemeProvider>
  );
}

const { mockActivityLaunch, mockActivityClose, mockUseSelectedClusters } = vi.hoisted(() => ({
  mockActivityLaunch: vi.fn(),
  mockActivityClose: vi.fn(),
  mockUseSelectedClusters: vi.fn(() => ['main']),
}));

vi.mock('../../../lib/k8s', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    useSelectedClusters: () => mockUseSelectedClusters(),
  };
});

vi.mock('../../activity/Activity', () => ({
  Activity: {
    launch: (...args: any[]) => mockActivityLaunch(...args),
    close: (...args: any[]) => mockActivityClose(...args),
  },
}));

vi.mock('../../pod/CreatePodForm', () => ({
  default: (props: any) => (
    <div data-testid="create-pod-form">
      <span data-testid="form-resource-name">{props.resource?.metadata?.name ?? ''}</span>
      <button
        data-testid="form-change-btn"
        onClick={() => props.onChange({ kind: 'Pod', metadata: { name: 'from-form' } })}
      >
        Update Form
      </button>
      <button data-testid="form-valid-btn" onClick={() => props.onValidChange(true)}>
        Mark Valid
      </button>
    </div>
  ),
}));

let capturedEditorProps: any = null;
vi.mock('../../jobset/CreateJobSetForm', () => ({
  default: (props: any) => (
    <button data-testid="jobset-valid-btn" onClick={() => props.onValidChange(true)}>
      Mark JobSet Valid
    </button>
  ),
}));

vi.mock('./EditorDialog', () => ({
  default: (props: any) => {
    capturedEditorProps = props;
    return (
      <div data-testid="editor-dialog">
        <span data-testid="editor-cluster">{props.cluster}</span>
        <span data-testid="editor-form-invalid">{String(props.formInvalid)}</span>
        <span data-testid="editor-item-name">{props.item?.metadata?.name ?? ''}</span>
        <div data-testid="editor-actions">{props.actions}</div>
        <div data-testid="editor-form-content">{props.formContent}</div>
        <button data-testid="editor-close-btn" onClick={props.onClose}>
          Close
        </button>
        <button
          data-testid="editor-valid-yaml-btn"
          onClick={() => props.onEditorChanged('kind: Pod\nmetadata:\n  name: from-editor')}
        >
          Valid YAML
        </button>
        <button
          data-testid="editor-invalid-yaml-btn"
          onClick={() => props.onEditorChanged(':::\n  [unclosed')}
        >
          Invalid YAML
        </button>
      </div>
    );
  },
}));

import JobSet from '../../../lib/k8s/jobSet';
import CreateButton, { parseEditorObject } from './CreateButton';

describe('parseEditorObject', () => {
  it('returns an empty object for blank input', () => {
    expect(parseEditorObject('')).toEqual({});
    expect(parseEditorObject('   \n\t  ')).toEqual({});
  });

  it('parses valid YAML and JSON objects', () => {
    expect(parseEditorObject('kind: Pod\nmetadata:\n  name: web')).toEqual({
      kind: 'Pod',
      metadata: { name: 'web' },
    });
    expect(parseEditorObject('{"kind":"Service"}')).toEqual({ kind: 'Service' });
  });

  it('returns null for non-object YAML or syntax errors', () => {
    expect(parseEditorObject('just a string')).toBeNull();
    expect(parseEditorObject('- item1\n- item2')).toBeNull();
    expect(parseEditorObject(':::\n  [unclosed')).toBeNull();
  });
});

describe('CreateButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedEditorProps = null;
    mockUseSelectedClusters.mockReturnValue(['main']);
  });

  it('renders Create button in wide mode and launches Activity on click', () => {
    const onClickExtra = vi.fn();
    renderWithTheme(<CreateButton onClickExtra={onClickExtra} />);

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(onClickExtra).toHaveBeenCalledTimes(1);
    expect(mockActivityLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'create-button',
        title: 'Create / Apply',
        location: 'full',
      })
    );
  });

  it('renders ActionButton in narrow mode and closes Activity when content closes', () => {
    renderWithTheme(<CreateButton isNarrow />);

    fireEvent.click(screen.getByLabelText('Create / Apply'));
    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);

    const launched = mockActivityLaunch.mock.calls[0][0];
    renderWithTheme(launched.content);

    fireEvent.click(screen.getByTestId('editor-close-btn'));
    expect(mockActivityClose).toHaveBeenCalledWith('create-button');
  });

  it('syncs resource selection, form edits, validity, and editor YAML changes', () => {
    renderWithTheme(<CreateButton />);

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    const launched = mockActivityLaunch.mock.calls[0][0];
    renderWithTheme(launched.content);

    expect(screen.getByTestId('editor-cluster')).toHaveTextContent('main');
    expect(screen.getByTestId('editor-form-invalid')).toHaveTextContent('true');

    // Select Pod from Resource Type dropdown
    fireEvent.mouseDown(screen.getByLabelText('Resource Type'));
    fireEvent.click(within(screen.getByRole('listbox')).getByText('Pod'));

    expect(screen.getByTestId('create-pod-form')).toBeInTheDocument();

    // Form -> Editor sync & validity toggle
    fireEvent.click(screen.getByTestId('form-change-btn'));
    expect(screen.getByTestId('editor-item-name')).toHaveTextContent('from-form');

    fireEvent.click(screen.getByTestId('form-valid-btn'));
    expect(screen.getByTestId('editor-form-invalid')).toHaveTextContent('false');

    // Valid YAML -> Form sync
    fireEvent.click(screen.getByTestId('editor-valid-yaml-btn'));
    expect(screen.getByTestId('form-resource-name')).toHaveTextContent('from-editor');

    // Invalid YAML should preserve existing form state
    fireEvent.click(screen.getByTestId('editor-invalid-yaml-btn'));
    expect(screen.getByTestId('form-resource-name')).toHaveTextContent('from-editor');
  });

  it('shows cluster selector when multiple clusters are selected and resets when empty', () => {
    mockUseSelectedClusters.mockReturnValue(['cluster-a', 'cluster-b']);
    renderWithTheme(<CreateButton />);

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    const launched = mockActivityLaunch.mock.calls[0][0];
    const { rerender } = renderWithTheme(launched.content);

    expect(screen.getByTestId('editor-cluster')).toHaveTextContent('cluster-a');

    // Switch target cluster
    fireEvent.mouseDown(screen.getByLabelText('Cluster'));
    fireEvent.click(within(screen.getByRole('listbox')).getByText('cluster-b'));
    expect(screen.getByTestId('editor-cluster')).toHaveTextContent('cluster-b');

    // Simulate selected clusters becoming empty
    mockUseSelectedClusters.mockReturnValue([]);
    rerender(
      <ThemeProvider theme={testTheme}>
        <TestContext>{React.cloneElement(launched.content)}</TestContext>
      </ThemeProvider>
    );
    expect(screen.getByTestId('editor-cluster')).toHaveTextContent('');
    expect(capturedEditorProps.actions).toEqual([]);
  });

  it.each([
    [false, 'true', true],
    [true, 'false', false],
  ])(
    'when the cluster serves JobSet is %s, Apply disabled is %s',
    async (served, formInvalid, warns) => {
      const isEnabled = vi.spyOn(JobSet, 'isEnabled').mockResolvedValue(served);
      mockUseSelectedClusters.mockReturnValue(['main']);
      renderWithTheme(<CreateButton />);

      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      renderWithTheme(mockActivityLaunch.mock.calls[0][0].content);
      fireEvent.mouseDown(screen.getByLabelText('Resource Type'));
      fireEvent.click(within(screen.getByRole('listbox')).getByText('JobSet'));
      fireEvent.click(screen.getByTestId('jobset-valid-btn'));

      await waitFor(() => expect(isEnabled).toHaveBeenCalledWith('main'));
      await waitFor(() =>
        expect(screen.getByTestId('editor-form-invalid')).toHaveTextContent(formInvalid)
      );
      const warning = 'JobSet is not installed on cluster main, so it cannot be applied there.';
      if (warns) {
        expect(screen.getByRole('alert')).toHaveTextContent(warning);
      } else {
        expect(screen.queryByText(warning)).not.toBeInTheDocument();
      }
      isEnabled.mockRestore();
    }
  );
});
