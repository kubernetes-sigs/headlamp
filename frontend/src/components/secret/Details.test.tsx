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
import { Base64 } from 'js-base64';
import React from 'react';
import { vi } from 'vitest';
import Secret from '../../lib/k8s/secret';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import SecretDetails from './Details';

const theme = createMuiTheme({ name: 'light', base: 'light' });

let mockCurrentSecret: Secret | null = null;

vi.mock('../common/Resource', () => ({
  DetailsGrid: ({ extraSections }: { extraSections: (item: Secret | null) => any }) => {
    const sections = extraSections(mockCurrentSecret) || [];
    return (
      <>
        {sections.map((section: any) => {
          if (typeof section.section === 'function') {
            const SectionComponent = section.section;
            return <SectionComponent key={section.id} resource={mockCurrentSecret} />;
          }
          return <React.Fragment key={section.id}>{section.section}</React.Fragment>;
        })}
      </>
    );
  },
  SecretField: ({
    value,
    nameID,
    onChange,
  }: {
    value: string;
    nameID: string;
    onChange: React.ChangeEventHandler<HTMLInputElement>;
  }) => <input aria-label={nameID} value={Base64.decode(value || '')} onChange={onChange} />,
}));

function makeSecret(name: string, uid: string, data: Record<string, string>): Secret {
  const encodedData = Object.fromEntries(
    Object.entries(data).map(([k, v]) => [k, Base64.encode(v)])
  );
  return new Secret({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name,
      namespace: 'default',
      uid,
      creationTimestamp: '2025-01-01T00:00:00Z',
    },
    data: encodedData,
    type: 'Opaque',
  });
}

describe('SecretDetails', () => {
  it('resets unsaved edits when switching to a different Secret', () => {
    mockCurrentSecret = makeSecret('secret-a', 'uid-a', { token: 'alpha' });
    const { rerender } = render(
      <ThemeProvider theme={theme}>
        <TestContext>
          <SecretDetails name="secret-a" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    const inputA = screen.getByLabelText('token') as HTMLInputElement;
    expect(inputA.value).toBe('alpha');

    fireEvent.change(inputA, { target: { value: 'edited-alpha' } });
    expect(inputA.value).toBe('edited-alpha');

    mockCurrentSecret = makeSecret('secret-b', 'uid-b', { token: 'beta' });
    rerender(
      <ThemeProvider theme={theme}>
        <TestContext>
          <SecretDetails name="secret-b" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    const inputB = screen.getByLabelText('token') as HTMLInputElement;
    expect(inputB.value).toBe('beta');
  });

  it('preserves unsaved edits across updates to the same Secret', () => {
    mockCurrentSecret = makeSecret('secret-a', 'uid-a', { token: 'alpha' });
    const { rerender } = render(
      <ThemeProvider theme={theme}>
        <TestContext>
          <SecretDetails name="secret-a" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    const input = screen.getByLabelText('token') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'edited-alpha' } });
    expect(input.value).toBe('edited-alpha');

    mockCurrentSecret = makeSecret('secret-a', 'uid-a', { token: 'server-updated' });
    rerender(
      <ThemeProvider theme={theme}>
        <TestContext>
          <SecretDetails name="secret-a" namespace="default" />
        </TestContext>
      </ThemeProvider>
    );

    expect((screen.getByLabelText('token') as HTMLInputElement).value).toBe('edited-alpha');
  });
});
