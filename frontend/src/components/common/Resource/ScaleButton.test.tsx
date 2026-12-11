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

import { render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ScaleDialog } from './ScaleButton';

vi.mock('../../../redux/headlampEventSlice', async () => {
  const actual = (await vi.importActual('../../../redux/headlampEventSlice')) as Record<
    string,
    any
  >;
  return {
    ...actual,
    useEventCallback: () => () => {},
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'numReplicas' in options ? `${key} ${String(options.numReplicas)}` : key,
  }),
}));

function renderDialog(resource: Record<string, unknown>) {
  return render(
    <ScaleDialog open resource={resource as never} onClose={() => {}} onSave={() => {}} />
  );
}

describe('ScaleDialog', () => {
  it('shows the current number of replicas of the resource', () => {
    renderDialog({ spec: { replicas: 3 } });

    expect(screen.getByText(/Current number of replicas/)).toHaveTextContent(/ 3$/);
    expect(screen.getByRole('spinbutton')).toHaveValue(3);
  });

  it('shows Unknown and starts from zero when spec.replicas is omitted', () => {
    renderDialog({ spec: {} });

    expect(screen.getByText(/Current number of replicas/)).toHaveTextContent(/Unknown$/);
    expect(screen.getByRole('spinbutton')).toHaveValue(0);
  });

  it('shows Unknown and starts from zero when spec.replicas is not a number', () => {
    renderDialog({ spec: { replicas: 'not-a-number' } });

    expect(screen.getByText(/Current number of replicas/)).toHaveTextContent(/Unknown$/);
    expect(screen.getByRole('spinbutton')).toHaveValue(0);
  });
});
