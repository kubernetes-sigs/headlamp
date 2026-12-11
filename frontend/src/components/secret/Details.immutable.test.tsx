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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { lightTheme } from '../App/defaultAppThemes';
import SecretDetails from './Details';

const { secret } = vi.hoisted(() => ({
  secret: { current: {} as any },
}));

vi.mock('../../lib/k8s/secret', () => ({ default: { kind: 'Secret' } }));

// DetailsGrid normally fetches the Secret. Render its rows and sections for a fixed item, and
// keep the real SecretField so the test checks the input the user actually types into.
vi.mock('../common/Resource', async importOriginal => ({
  ...(await importOriginal<typeof import('../common/Resource')>()),
  DetailsGrid: (props: any) => {
    const item = secret.current;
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
}));

function makeSecret(immutable?: boolean) {
  const jsonData = {
    kind: 'Secret',
    metadata: { name: 'creds', namespace: 'default' },
    type: 'Opaque',
    // base64 of "hunter2"
    data: { password: 'aHVudGVyMg==' },
    ...(immutable === undefined ? {} : { immutable }),
  };
  return {
    jsonData,
    metadata: jsonData.metadata,
    data: jsonData.data,
    type: jsonData.type,
    immutable: !!immutable,
    update: vi.fn(),
  };
}

function renderDetails() {
  render(
    <ThemeProvider theme={createMuiTheme(lightTheme)}>
      <TestContext>
        <SecretDetails name="creds" namespace="default" />
      </TestContext>
    </ThemeProvider>
  );
}

function revealPassword() {
  fireEvent.click(screen.getByRole('button', { name: 'toggle field visibility' }));
  return screen.getByDisplayValue('hunter2');
}

describe('Secret details', () => {
  beforeEach(() => {
    secret.current = makeSecret();
  });

  it('lets the user edit and save a regular Secret', () => {
    renderDetails();

    expect(revealPassword()).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByText(/Immutable/)).not.toBeInTheDocument();
  });

  it('keeps the masked value of a regular Secret read-only', () => {
    renderDetails();

    expect(screen.getByDisplayValue('••••••••')).toHaveAttribute('readonly');
  });

  it('shows an immutable Secret read-only and without Save', () => {
    secret.current = makeSecret(true);
    renderDetails();

    expect(screen.getByText('Immutable: Yes')).toBeInTheDocument();
    expect(revealPassword()).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('treats immutable: false like a regular Secret', () => {
    secret.current = makeSecret(false);
    renderDetails();

    expect(revealPassword()).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByText(/Immutable/)).not.toBeInTheDocument();
  });
});
