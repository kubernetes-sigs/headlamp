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

import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { vi } from 'vitest';
import ConfigMap from '../../lib/k8s/configMap';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import ConfigDetails from './Details';

const theme = createMuiTheme({ name: 'light', base: 'light' });

let mockCurrentConfigMap: ConfigMap | null = null;

vi.mock('@monaco-editor/react', () => ({
  default: ({
    value,
    onChange,
  }: {
    value?: string;
    onChange?: (value: string | undefined) => void;
  }) => (
    <textarea
      data-testid="monaco-editor"
      value={value ?? ''}
      onChange={e => onChange?.(e.target.value)}
    />
  ),
}));

vi.mock('../common/Resource', async importOriginal => {
  const actual = await importOriginal<typeof import('../common/Resource')>();
  return {
    ...actual,
    DetailsGrid: ({ extraSections }: { extraSections: (item: ConfigMap | null) => any }) => {
      const sections = extraSections(mockCurrentConfigMap) || [];
      return (
        <>
          {sections.map((section: any) => {
            if (typeof section.section === 'function') {
              const SectionComponent = section.section;
              return <SectionComponent key={section.id} resource={mockCurrentConfigMap} />;
            }
            return <React.Fragment key={section.id}>{section.section}</React.Fragment>;
          })}
        </>
      );
    },
  };
});

function makeConfigMap(
  name: string,
  uid: string,
  data: Record<string, string>,
  binaryData: Record<string, string> = {}
): ConfigMap {
  return new ConfigMap({
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name,
      namespace: 'default',
      uid,
      creationTimestamp: '2025-01-01T00:00:00Z',
    },
    data,
    binaryData,
  });
}

describe('ConfigDetails', () => {
  it('resets unsaved data and binaryData edits when switching to a different ConfigMap', () => {
    mockCurrentConfigMap = makeConfigMap('cm-a', 'uid-a', { key1: 'val-a' }, { bin1: 'YWE=' });
    const { rerender } = render(
      <ThemeProvider theme={theme}>
        <TestContext>
          <ConfigDetails name="cm-a" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    const [dataEditorA, binaryEditorA] = screen.getAllByTestId(
      'monaco-editor'
    ) as HTMLTextAreaElement[];
    fireEvent.change(dataEditorA, { target: { value: 'edited-a' } });
    fireEvent.change(binaryEditorA, { target: { value: 'ZWRpdGVk' } });
    expect(dataEditorA.value).toBe('edited-a');
    expect(binaryEditorA.value).toBe('ZWRpdGVk');

    mockCurrentConfigMap = makeConfigMap('cm-b', 'uid-b', { key1: 'val-b' }, { bin1: 'YmI=' });
    rerender(
      <ThemeProvider theme={theme}>
        <TestContext>
          <ConfigDetails name="cm-b" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    const [dataEditorB, binaryEditorB] = screen.getAllByTestId(
      'monaco-editor'
    ) as HTMLTextAreaElement[];
    expect(dataEditorB.value).toBe('val-b');
    expect(binaryEditorB.value).toBe('YmI=');
  });

  it('preserves unsaved edits across updates to the same ConfigMap', () => {
    mockCurrentConfigMap = makeConfigMap('cm-a', 'uid-a', { key1: 'val-a' });
    const { rerender } = render(
      <ThemeProvider theme={theme}>
        <TestContext>
          <ConfigDetails name="cm-a" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    const dataEditor = screen.getByTestId('monaco-editor') as HTMLTextAreaElement;
    fireEvent.change(dataEditor, { target: { value: 'edited-a' } });
    expect(dataEditor.value).toBe('edited-a');

    mockCurrentConfigMap = makeConfigMap('cm-a', 'uid-a', { key1: 'server-updated' });
    rerender(
      <ThemeProvider theme={theme}>
        <TestContext>
          <ConfigDetails name="cm-a" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    expect((screen.getByTestId('monaco-editor') as HTMLTextAreaElement).value).toBe('edited-a');
  });

  it('updates DataField values on clean polling refresh of the same ConfigMap', () => {
    mockCurrentConfigMap = makeConfigMap('cm-a', 'uid-a', { key1: 'val-a' }, { bin1: 'YWE=' });
    const { rerender } = render(
      <ThemeProvider theme={theme}>
        <TestContext>
          <ConfigDetails name="cm-a" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    const [initialDataEditor, initialBinaryEditor] = screen.getAllByTestId(
      'monaco-editor'
    ) as HTMLTextAreaElement[];
    expect(initialDataEditor.value).toBe('val-a');
    expect(initialBinaryEditor.value).toBe('YWE=');

    mockCurrentConfigMap = makeConfigMap(
      'cm-a',
      'uid-a',
      { key1: 'val-a-updated' },
      { bin1: 'YmI=' }
    );
    rerender(
      <ThemeProvider theme={theme}>
        <TestContext>
          <ConfigDetails name="cm-a" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    const [updatedDataEditor, updatedBinaryEditor] = screen.getAllByTestId(
      'monaco-editor'
    ) as HTMLTextAreaElement[];
    expect(updatedDataEditor.value).toBe('val-a-updated');
    expect(updatedBinaryEditor.value).toBe('YmI=');
  });
});
