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

import '../../i18n/config';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

// See CreateResourceForm.test.tsx: avoid the lib/k8s barrel cycle.
vi.mock('../../lib/k8s/namespace', () => ({
  default: { useList: () => [[], null] },
}));

const { default: CreateConfigMapForm } = await import('./CreateConfigMapForm');

/** Renders the form with its resource kept in state, like the create dialog does. */
function renderForm(initial: Record<string, any> = { metadata: { name: 'app-config' } }) {
  const latest: {
    resource: Record<string, any>;
    valid?: boolean;
    setResource: (next: Record<string, any>) => void;
  } = { resource: initial, setResource: () => {} };
  function Harness() {
    const [resource, setResource] = React.useState(initial);
    latest.setResource = setResource;
    return (
      <CreateConfigMapForm
        resource={resource}
        onChange={next => {
          latest.resource = next;
          setResource(next);
        }}
        onValidChange={valid => {
          latest.valid = valid;
        }}
      />
    );
  }
  const view = render(<Harness />);
  return { latest, ...view };
}

const addEntry = () => fireEvent.click(screen.getByRole('button', { name: 'Add data entry' }));
const keyInputs = () => screen.queryAllByRole('textbox', { name: 'Data key' });
const valueInputs = () => screen.queryAllByRole('textbox', { name: 'Data value' });
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

describe('CreateConfigMapForm', () => {
  it('is valid with just a name and no data, since an empty ConfigMap is allowed', async () => {
    const { latest } = renderForm();
    await waitFor(() => expect(latest.valid).toBe(true));
    expect(latest.resource.data).toBeUndefined();
  });

  it('is invalid without a name', async () => {
    const { latest } = renderForm({});
    await waitFor(() => expect(latest.valid).toBe(false));
  });

  it('writes entries to data, including multi-line values', async () => {
    const { latest } = renderForm();

    addEntry();
    type(keyInputs()[0], 'app.properties');
    type(valueInputs()[0], 'log.level=info\ncache.size=10');

    expect(latest.resource.data).toEqual({ 'app.properties': 'log.level=info\ncache.size=10' });
    await waitFor(() => expect(latest.valid).toBe(true));
  });

  it('shows existing data and removes an entry', () => {
    const { latest } = renderForm({
      metadata: { name: 'app-config' },
      data: { first: '1', second: '2' },
    });

    expect(keyInputs().map(el => (el as HTMLInputElement).value)).toEqual(['first', 'second']);

    fireEvent.click(screen.getByRole('button', { name: 'Remove data entry first' }));

    expect(keyInputs().map(el => (el as HTMLInputElement).value)).toEqual(['second']);
    expect(latest.resource.data).toEqual({ second: '2' });
  });

  it('drops the data field once the last entry is removed', () => {
    const { latest } = renderForm({ metadata: { name: 'app-config' }, data: { only: 'one' } });

    fireEvent.click(screen.getByRole('button', { name: 'Remove data entry only' }));

    expect(latest.resource.data).toBeUndefined();
  });

  it('flags a duplicate key and blocks creation until it is fixed', async () => {
    const { latest } = renderForm();

    addEntry();
    type(keyInputs()[0], 'color');
    type(valueInputs()[0], 'red');
    addEntry();
    type(keyInputs()[1], 'color');
    type(valueInputs()[1], 'blue');

    await waitFor(() => expect(latest.valid).toBe(false));
    expect(screen.getAllByText('Duplicate key')).toHaveLength(2);
    expect(keyInputs()[1]).toHaveAttribute('aria-invalid', 'true');
    // Neither entry is silently lost from the form.
    expect(valueInputs().map(el => (el as HTMLInputElement).value)).toEqual(['red', 'blue']);

    type(keyInputs()[1], 'shade');

    await waitFor(() => expect(latest.valid).toBe(true));
    expect(screen.queryByText('Duplicate key')).not.toBeInTheDocument();
    expect(latest.resource.data).toEqual({ color: 'red', shade: 'blue' });
  });

  it('requires a key for every entry', async () => {
    const { latest } = renderForm();

    addEntry();

    await waitFor(() => expect(latest.valid).toBe(false));
    expect(screen.getByText('Key is required')).toBeInTheDocument();
  });

  it.each(['has space', 'slash/key', '..hidden', '.', 'a'.repeat(254)])(
    'rejects the key %j',
    async key => {
      const { latest } = renderForm();

      addEntry();
      type(keyInputs()[0], key);

      await waitFor(() => expect(latest.valid).toBe(false));
      expect(keyInputs()[0]).toHaveAttribute('aria-invalid', 'true');
    }
  );

  it.each(['config.yaml', 'my_key', 'my-key', '.hidden', 'A1', 'a'.repeat(253)])(
    'accepts the key %j',
    async key => {
      const { latest } = renderForm();

      addEntry();
      type(keyInputs()[0], key);

      await waitFor(() => expect(latest.valid).toBe(true));
    }
  );

  it('follows data edited from outside the form, such as the YAML editor', () => {
    const { latest } = renderForm({ metadata: { name: 'app-config' }, data: { a: '1' } });
    expect(keyInputs().map(el => (el as HTMLInputElement).value)).toEqual(['a']);

    // Same mounted form, new resource coming in from the parent.
    act(() => latest.setResource({ metadata: { name: 'app-config' }, data: { b: '2', c: '3' } }));

    expect(keyInputs().map(el => (el as HTMLInputElement).value)).toEqual(['b', 'c']);
  });

  it('turns non-string values from the YAML editor into text before submitting', async () => {
    const { latest } = renderForm({
      metadata: { name: 'app-config' },
      data: { retries: 3, debug: true, empty: null, limits: { cpu: 1 } },
    });

    await waitFor(() =>
      expect(latest.resource.data).toEqual({
        retries: '3',
        debug: 'true',
        empty: '',
        limits: '{"cpu":1}',
      })
    );
    expect(valueInputs().map(el => (el as HTMLInputElement).value)).toEqual([
      '3',
      'true',
      '',
      '{"cpu":1}',
    ]);
  });

  it('keeps a "__proto__" key in the submitted data', async () => {
    const { latest } = renderForm();
    addEntry();
    type(keyInputs()[0], '__proto__');
    type(valueInputs()[0], 'x');

    await waitFor(() => expect(latest.valid).toBe(true));
    expect(Object.keys(latest.resource.data)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(latest.resource.data, '__proto__')?.value).toBe('x');
  });
});
