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
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

// See CreateResourceForm.test.tsx: avoid the lib/k8s barrel cycle.
vi.mock('../../lib/k8s/namespace', () => ({
  default: { useList: () => [[], null] },
}));

const { default: CreatePVCForm } = await import('./CreatePVCForm');

/** Renders the form with its resource kept in state, like the create dialog does. */
function renderForm(initial: Record<string, any> = {}) {
  const latest: { resource: Record<string, any>; valid?: boolean } = { resource: initial };
  function Harness() {
    const [resource, setResource] = React.useState(initial);
    return (
      <CreatePVCForm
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
  render(<Harness />);
  return latest;
}

const storageClassInput = () => screen.queryByRole('textbox', { name: 'Storage Class' });
const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;

describe('CreatePVCForm StorageClass field', () => {
  it('keeps the input in Specify mode when its text is cleared to type a new name', () => {
    const latest = renderForm({ spec: { storageClassName: 'fast-ssd' } });
    expect(radio('Specify StorageClass').checked).toBe(true);

    fireEvent.change(storageClassInput()!, { target: { value: '' } });

    expect(storageClassInput()).toBeInTheDocument();
    expect(radio('Specify StorageClass').checked).toBe(true);
    expect(latest.resource.spec?.storageClassName).toBeUndefined();

    fireEvent.change(storageClassInput()!, { target: { value: 'slow-hdd' } });

    expect((storageClassInput() as HTMLInputElement).value).toBe('slow-hdd');
    expect(latest.resource.spec.storageClassName).toBe('slow-hdd');
  });

  it('still switches modes with the radio buttons', () => {
    const latest = renderForm({ spec: { storageClassName: 'fast-ssd' } });

    fireEvent.click(radio('Use default StorageClass'));
    expect(storageClassInput()).not.toBeInTheDocument();
    expect(latest.resource.spec?.storageClassName).toBeUndefined();

    fireEvent.click(radio('No StorageClass (static provisioning)'));
    expect(latest.resource.spec.storageClassName).toBe('');

    fireEvent.click(radio('Specify StorageClass'));
    expect(storageClassInput()).toBeInTheDocument();
  });

  it('picks the mode from an existing resource', () => {
    renderForm({ spec: { storageClassName: '' } });
    expect(radio('No StorageClass (static provisioning)').checked).toBe(true);
  });
});

/** A claim with every required field filled in, so only the StorageClass decides validity. */
function filledClaim(spec: Record<string, any> = {}) {
  return {
    metadata: { name: 'data' },
    spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } }, ...spec },
  };
}

describe('CreatePVCForm StorageClass validity', () => {
  it('is invalid when Specify StorageClass is picked without typing a name', async () => {
    const latest = renderForm(filledClaim());
    await waitFor(() => expect(latest.valid).toBe(true));

    fireEvent.click(radio('Specify StorageClass'));

    await waitFor(() => expect(latest.valid).toBe(false));
    expect(storageClassInput()).toHaveAttribute('aria-invalid', 'true');
    expect(storageClassInput()).toHaveAccessibleDescription('Enter a StorageClass name');
    expect(latest.resource.spec.storageClassName).toBeUndefined();
  });

  it('is invalid when the typed name is only spaces', async () => {
    const latest = renderForm(filledClaim({ storageClassName: 'fast-ssd' }));
    await waitFor(() => expect(latest.valid).toBe(true));

    fireEvent.change(storageClassInput()!, { target: { value: '   ' } });

    await waitFor(() => expect(latest.valid).toBe(false));
    expect(storageClassInput()).toHaveAttribute('aria-invalid', 'true');
  });

  it('is invalid when an existing resource has a whitespace-only name', async () => {
    const latest = renderForm(filledClaim({ storageClassName: '  ' }));

    await waitFor(() => expect(latest.valid).toBe(false));
    expect(radio('Specify StorageClass').checked).toBe(true);
    expect(storageClassInput()).toHaveAttribute('aria-invalid', 'true');
  });

  it('is valid and sends the trimmed name once one is typed', async () => {
    const latest = renderForm(filledClaim());
    fireEvent.click(radio('Specify StorageClass'));
    await waitFor(() => expect(latest.valid).toBe(false));

    fireEvent.change(storageClassInput()!, { target: { value: ' fast-ssd ' } });

    await waitFor(() => expect(latest.valid).toBe(true));
    expect(latest.resource.spec.storageClassName).toBe('fast-ssd');
    expect(storageClassInput()).toHaveAttribute('aria-invalid', 'false');
    expect(storageClassInput()).not.toHaveAccessibleDescription();
  });

  it('is invalid again when a typed name is cleared', async () => {
    const latest = renderForm(filledClaim());
    fireEvent.click(radio('Specify StorageClass'));
    fireEvent.change(storageClassInput()!, { target: { value: 'fast-ssd' } });
    await waitFor(() => expect(latest.valid).toBe(true));

    fireEvent.change(storageClassInput()!, { target: { value: '' } });

    await waitFor(() => expect(latest.valid).toBe(false));
    expect(latest.resource.spec.storageClassName).toBeUndefined();
  });

  it('is valid without a storageClassName after switching from a blank name to the default', async () => {
    const latest = renderForm(filledClaim());
    fireEvent.click(radio('Specify StorageClass'));
    await waitFor(() => expect(latest.valid).toBe(false));

    fireEvent.click(radio('Use default StorageClass'));

    await waitFor(() => expect(latest.valid).toBe(true));
    expect(latest.resource.spec).not.toHaveProperty('storageClassName');
  });

  it('is valid with an empty storageClassName after switching from a blank name to none', async () => {
    const latest = renderForm(filledClaim());
    fireEvent.click(radio('Specify StorageClass'));
    await waitFor(() => expect(latest.valid).toBe(false));

    fireEvent.click(radio('No StorageClass (static provisioning)'));

    await waitFor(() => expect(latest.valid).toBe(true));
    expect(latest.resource.spec.storageClassName).toBe('');
  });

  it('follows a storageClassName set from outside, like the YAML editor does', async () => {
    const onValidChange = vi.fn();
    const { rerender } = render(
      <CreatePVCForm resource={filledClaim()} onChange={() => {}} onValidChange={onValidChange} />
    );
    fireEvent.click(radio('Specify StorageClass'));
    await waitFor(() => expect(onValidChange).toHaveBeenLastCalledWith(false));

    rerender(
      <CreatePVCForm
        resource={filledClaim({ storageClassName: '' })}
        onChange={() => {}}
        onValidChange={onValidChange}
      />
    );

    await waitFor(() => expect(onValidChange).toHaveBeenLastCalledWith(true));
    expect(radio('No StorageClass (static provisioning)').checked).toBe(true);
  });
});
