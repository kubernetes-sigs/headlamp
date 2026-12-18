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
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { lightTheme } from '../App/defaultAppThemes';
import ConfigDetails from './Details';

const { configMap } = vi.hoisted(() => ({
  configMap: { current: {} as any },
}));

vi.mock('../../lib/k8s/configMap', () => ({ default: { kind: 'ConfigMap' } }));

// DetailsGrid normally fetches the ConfigMap. Render its rows and sections for a fixed item,
// and render each DataField as a textarea so the test can check whether it is editable.
vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    const item = configMap.current;
    const rows = (props.extraInfo?.(item) || []).filter((row: any) => !row.hide);
    return (
      <div>
        {rows.map((row: any) => (
          <div key={row.name}>
            {row.name}: {row.value}
          </div>
        ))}
        {props.extraSections(item).map(({ id, section: Section }: any) => (
          <Section key={id} />
        ))}
      </div>
    );
  },
  DataField: (props: any) => (
    <textarea aria-label={props.label} readOnly={props.readOnly} defaultValue={props.value} />
  ),
}));

function makeConfigMap(immutable?: boolean) {
  const jsonData = {
    kind: 'ConfigMap',
    metadata: { name: 'settings', namespace: 'default' },
    data: { key: 'value' },
    binaryData: { 'logo.png': 'iVBORw0KGgo=' },
    ...(immutable === undefined ? {} : { immutable }),
  };
  return {
    jsonData,
    metadata: jsonData.metadata,
    data: jsonData.data,
    binaryData: jsonData.binaryData,
    immutable: !!immutable,
    update: vi.fn(),
  };
}

function renderDetails() {
  render(
    <ThemeProvider theme={createMuiTheme(lightTheme)}>
      <TestContext>
        <ConfigDetails name="settings" namespace="default" />
      </TestContext>
    </ThemeProvider>
  );
}

describe('ConfigMap details', () => {
  beforeEach(() => {
    configMap.current = makeConfigMap();
  });

  it('lets the user edit and save a regular ConfigMap', () => {
    renderDetails();

    expect(screen.getByRole('textbox', { name: 'key' })).not.toHaveAttribute('readonly');
    expect(screen.getByRole('textbox', { name: 'logo.png' })).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByText(/Immutable/)).not.toBeInTheDocument();
  });

  it('shows an immutable ConfigMap read-only and without Save', () => {
    configMap.current = makeConfigMap(true);
    renderDetails();

    expect(screen.getByText('Immutable: Yes')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'key' })).toHaveAttribute('readonly');
    expect(screen.getByRole('textbox', { name: 'logo.png' })).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('treats immutable: false like a regular ConfigMap', () => {
    configMap.current = makeConfigMap(false);
    renderDetails();

    expect(screen.getByRole('textbox', { name: 'key' })).not.toHaveAttribute('readonly');
    expect(screen.getByRole('textbox', { name: 'logo.png' })).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByText(/Immutable/)).not.toBeInTheDocument();
  });
});
