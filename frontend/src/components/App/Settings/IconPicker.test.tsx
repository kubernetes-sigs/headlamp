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

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import IconPicker, { PRESET_ICONS } from './IconPicker';

// Fake translations that tests can fill in. When empty, t() returns the English key.
const { testTranslations } = vi.hoisted(() => ({
  testTranslations: {} as Record<string, string>,
}));

// Mock i18n
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const name = key.split('|')[1] || key;
      return testTranslations[name] ?? name;
    },
  }),
}));

describe('IconPicker Component', () => {
  let onClose: Mock<() => void>;
  let onSelectIcon: Mock<(icon: string) => void>;

  beforeEach(() => {
    onClose = vi.fn();
    onSelectIcon = vi.fn();
  });

  const renderComponent = (props = {}) =>
    render(
      <IconPicker open currentIcon="" onClose={onClose} onSelectIcon={onSelectIcon} {...props} />
    );

  it('renders dialog title', () => {
    renderComponent();
    expect(screen.getByText('Choose Cluster Icon')).toBeInTheDocument();
  });

  it('renders all preset icons', () => {
    renderComponent();

    PRESET_ICONS.forEach(icon => {
      expect(screen.getByRole('button', { name: icon.name })).toBeInTheDocument();
    });
  });

  it('highlights selected preset icon', () => {
    renderComponent({ currentIcon: PRESET_ICONS[0].value });

    const selectedButton = screen.getByRole('button', {
      name: PRESET_ICONS[0].name,
    });

    expect(selectedButton).toHaveClass('Mui-selected');
  });

  it('calls onSelectIcon and onClose when preset icon clicked', () => {
    renderComponent();

    const button = screen.getByRole('button', {
      name: PRESET_ICONS[0].name,
    });

    fireEvent.click(button);

    expect(onSelectIcon).toHaveBeenCalledWith(PRESET_ICONS[0].value);
    expect(onClose).toHaveBeenCalled();
  });

  it('enables custom icon mode when checkbox is clicked', () => {
    renderComponent();

    const checkbox = screen.getByRole('checkbox', { name: 'Use custom icon' });
    fireEvent.click(checkbox);

    expect(screen.getByRole('textbox', { name: 'Custom icon (Iconify)' })).toBeInTheDocument();
  });

  it('Apply button is disabled when custom input is empty', () => {
    renderComponent();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Use custom icon' }));

    const applyButton = screen.getByRole('button', { name: 'Apply' });
    expect(applyButton).toBeDisabled();
  });

  it('Apply button becomes enabled when custom input has value', () => {
    renderComponent();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Use custom icon' }));

    const input = screen.getByRole('textbox', { name: 'Custom icon (Iconify)' });
    fireEvent.change(input, {
      target: { value: 'mdi:cloud-outline' },
    });

    const applyButton = screen.getByRole('button', { name: 'Apply' });
    expect(applyButton).not.toBeDisabled();
  });

  it('does not apply whitespace-only custom icons', () => {
    renderComponent();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use custom icon' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Custom icon (Iconify)' }), {
      target: { value: '   ' },
    });

    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(onSelectIcon).not.toHaveBeenCalled();
  });

  it('calls onSelectIcon with custom icon value when Apply clicked', () => {
    renderComponent();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Use custom icon' }));

    const input = screen.getByRole('textbox', { name: 'Custom icon (Iconify)' });
    fireEvent.change(input, {
      target: { value: 'mdi:cloud-outline' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    expect(onSelectIcon).toHaveBeenCalledWith('mdi:cloud-outline');
    expect(onClose).toHaveBeenCalled();
  });

  it('trims surrounding whitespace from a custom icon', () => {
    renderComponent();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use custom icon' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Custom icon (Iconify)' }), {
      target: { value: '  mdi:cloud-outline  ' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onSelectIcon).toHaveBeenCalledWith('mdi:cloud-outline');
  });

  it('calls onClose when Cancel clicked', () => {
    renderComponent();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onClose).toHaveBeenCalled();
  });

  it('does not render dialog when open is false', () => {
    render(
      <IconPicker open={false} currentIcon="" onClose={onClose} onSelectIcon={onSelectIcon} />
    );

    expect(screen.queryByText('Choose Cluster Icon')).not.toBeInTheDocument();
  });
});

describe('IconPicker translations', () => {
  beforeEach(() => {
    // Kubernetes gets a fake translation too, to prove the component skips it.
    PRESET_ICONS.forEach(icon => {
      testTranslations[icon.name] = `${icon.name} (test)`;
    });
  });

  afterEach(() => {
    Object.keys(testTranslations).forEach(key => delete testTranslations[key]);
  });

  const renderPicker = () =>
    render(<IconPicker open currentIcon="" onClose={vi.fn()} onSelectIcon={vi.fn()} />);

  it('translates the accessible name and tooltip of each preset icon', async () => {
    renderPicker();

    for (const icon of PRESET_ICONS.filter(icon => icon.name !== 'Kubernetes')) {
      const button = screen.getByRole('button', { name: `${icon.name} (test)` });
      act(() => button.focus());

      expect(
        await screen.findByRole('tooltip', { name: `${icon.name} (test)` })
      ).toBeInTheDocument();
    }
  });

  it('keeps the Kubernetes product name untranslated', async () => {
    renderPicker();

    const button = screen.getByRole('button', { name: 'Kubernetes' });
    act(() => button.focus());

    expect(await screen.findByRole('tooltip', { name: 'Kubernetes' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Kubernetes (test)' })).not.toBeInTheDocument();
  });
});
