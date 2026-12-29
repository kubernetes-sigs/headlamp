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

import * as __rstestActual0 from '@kinvolk/headlamp-plugin/lib' with { rstest: 'importActual' };
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

import Settings, { AutoSaveInput } from './settings';

const { setConfig, storedConfig } = rstest.hoisted(() => ({
  setConfig: testRunner.fn(),
  storedConfig: { value: {} as Record<string, unknown> },
}));

rstest.mock('@kinvolk/headlamp-plugin/lib', () => {
  const actual = __rstestActual0;
  return {
    ...actual,
    ConfigStore: class {
      useConfig() {
        return () => storedConfig.value;
      }
      set = setConfig;
    },
    Settings: {
      ...actual.Settings,
      isHidden: () => false,
      isDisabled: () => false,
      useValidated: () => ({ valid: true, value: {}, errors: [] }),
      validateForPlugin: (_pluginName, candidate) => {
        if (Object.keys(candidate).some(key => key !== 'url')) {
          return {
            valid: false,
            settings: candidate,
            errors: [{ message: 'must NOT have additional properties' }],
          };
        }
        return candidate.url === undefined ||
          candidate.url === 'https://valid.example.test/logo.svg'
          ? { valid: true, settings: candidate, errors: [] }
          : {
              valid: false,
              settings: candidate,
              errors: [{ message: 'must match format "uri"' }],
            };
      },
    },
  };
});

rstest.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  NameValueTable: ({ rows }: { rows: Array<{ value: ReactNode }> }) => rows.map(row => row.value),
}));

beforeEach(() => {
  setConfig.mockReset();
  storedConfig.value = {};
});

describe('AutoSaveInput', () => {
  it('displays the latest managed value when disabled', () => {
    const { rerender } = render(
      <AutoSaveInput disabled defaultValue="https://old.example.com" onSave={() => {}} />
    );

    rerender(
      <AutoSaveInput disabled defaultValue="https://managed.example.com" onSave={() => {}} />
    );

    expect(screen.getByRole('textbox')).toHaveValue('https://managed.example.com');
  });

  it('follows effective defaults until the user edits a draft', () => {
    const onSave = testRunner.fn();
    const { rerender } = render(
      <AutoSaveInput defaultValue="https://first.example.com" onSave={onSave} delay={10000} />
    );

    rerender(
      <AutoSaveInput defaultValue="https://updated.example.com" onSave={onSave} delay={10000} />
    );
    expect(screen.getByRole('textbox')).toHaveValue('https://updated.example.com');

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'https://draft.example.com' },
    });
    rerender(
      <AutoSaveInput defaultValue="https://new-default.example.com" onSave={onSave} delay={10000} />
    );
    expect(screen.getByRole('textbox')).toHaveValue('https://draft.example.com');
  });

  it('cancels a dirty pending save when the input becomes disabled', () => {
    testRunner.useFakeTimers();
    const onSave = testRunner.fn();
    const { rerender } = render(
      <AutoSaveInput defaultValue="https://old.example.com" onSave={onSave} delay={1000} />
    );

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'https://draft.example.com' },
    });
    rerender(
      <AutoSaveInput
        disabled
        defaultValue="https://managed.example.com"
        onSave={onSave}
        delay={1000}
      />
    );
    act(() => testRunner.advanceTimersByTime(1000));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('https://managed.example.com');
    testRunner.useRealTimers();
  });
});

describe('validated settings form', () => {
  it('saves a candidate accepted by the Headlamp API', () => {
    testRunner.useFakeTimers();
    render(<Settings />);

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'https://valid.example.test/logo.svg' },
    });
    act(() => testRunner.advanceTimersByTime(1000));

    expect(setConfig).toHaveBeenCalledWith({
      url: 'https://valid.example.test/logo.svg',
    });
    testRunner.useRealTimers();
  });

  it('does not save a candidate rejected by the Headlamp API', () => {
    testRunner.useFakeTimers();
    render(<Settings />);

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'invalid' },
    });
    act(() => testRunner.advanceTimersByTime(1000));

    expect(setConfig).not.toHaveBeenCalled();
    expect(screen.getByText('must match format "uri"')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('invalid');
    testRunner.useRealTimers();
  });

  it('clears an optional URL override by saving an object without url', () => {
    testRunner.useFakeTimers();
    render(<Settings />);

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'https://draft.example.test/logo.svg' },
    });
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '' },
    });
    act(() => testRunner.advanceTimersByTime(1000));

    expect(setConfig).toHaveBeenCalledWith({});
    testRunner.useRealTimers();
  });

  it('ignores stale additional keys from stored config when saving', () => {
    testRunner.useFakeTimers();
    storedConfig.value = { staleExtraKey: true };
    render(<Settings />);

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'https://valid.example.test/logo.svg' },
    });
    act(() => testRunner.advanceTimersByTime(1000));

    expect(setConfig).toHaveBeenCalledWith({
      url: 'https://valid.example.test/logo.svg',
    });
    testRunner.useRealTimers();
  });
});
