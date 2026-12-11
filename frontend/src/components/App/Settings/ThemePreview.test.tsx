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

import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AppTheme } from '../../../lib/AppTheme';
import { createMuiTheme } from '../../../lib/themes';
import { darkTheme, headlampClassicLightTheme, lightTheme } from '../defaultAppThemes';
import { ThemePreview } from './ThemePreview';

describe('ThemePreview', () => {
  it('renders the preview container and all six regions with default 50px size', () => {
    const { container } = render(<ThemePreview theme={lightTheme} />);

    const root = container.firstElementChild as HTMLElement;
    expect(root).toBeInTheDocument();
    expect(root).toHaveStyle({
      width: '50px',
      height: '50px',
      overflow: 'hidden',
      borderRadius: '4px',
    });
    expect(root.children).toHaveLength(6);
  });

  it('applies a custom size in pixels', () => {
    const { container, rerender } = render(<ThemePreview theme={lightTheme} size={110} />);

    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveStyle({
      width: '110px',
      height: '110px',
    });

    rerender(<ThemePreview theme={lightTheme} size={32} />);
    expect(root).toHaveStyle({
      width: '32px',
      height: '32px',
    });
  });

  it.each([
    ['lightTheme', lightTheme],
    ['darkTheme', darkTheme],
    ['headlampClassicLightTheme', headlampClassicLightTheme],
  ])('applies palette colors derived from %s', (_label, appTheme) => {
    const muiTheme = createMuiTheme(appTheme);
    const { container } = render(<ThemePreview theme={appTheme} />);

    const root = container.firstElementChild as HTMLElement;
    const [sidebar, selectedItem, cardOne, cardTwo, actionButton, navbar] = Array.from(
      root.children
    ) as HTMLElement[];

    expect(root).toHaveStyle({ background: muiTheme.palette.background.default });
    expect(sidebar).toHaveStyle({ background: muiTheme.palette.sidebar.background });
    expect(selectedItem).toHaveStyle({ background: muiTheme.palette.sidebar.selectedBackground });
    expect(cardOne).toHaveStyle({ background: muiTheme.palette.background.muted });
    expect(cardTwo).toHaveStyle({ background: muiTheme.palette.background.muted });
    expect(actionButton).toHaveStyle({ background: muiTheme.palette.sidebar.actionBackground });
    expect(navbar).toHaveStyle({ background: muiTheme.palette.navbar.background });
  });

  it('derives inner border radius from the theme shape borderRadius', () => {
    const customTheme: AppTheme = {
      ...lightTheme,
      name: 'Rounded Custom',
      radius: 16,
    };
    const muiTheme = createMuiTheme(customTheme);
    const expectedRadius = `${muiTheme.shape.borderRadius / 4}px`;

    const { container } = render(<ThemePreview theme={customTheme} />);
    const root = container.firstElementChild as HTMLElement;
    const [, selectedItem, cardOne, cardTwo] = Array.from(root.children) as HTMLElement[];

    expect(selectedItem).toHaveStyle({ borderRadius: expectedRadius });
    expect(cardOne).toHaveStyle({ borderRadius: expectedRadius });
    expect(cardTwo).toHaveStyle({ borderRadius: expectedRadius });
  });

  it('updates rendered theme colors when theme prop changes', () => {
    const lightMui = createMuiTheme(lightTheme);
    const darkMui = createMuiTheme(darkTheme);

    const { container, rerender } = render(<ThemePreview theme={lightTheme} />);
    const root = container.firstElementChild as HTMLElement;
    const navbar = root.children[5] as HTMLElement;

    expect(root).toHaveStyle({ background: lightMui.palette.background.default });
    expect(navbar).toHaveStyle({ background: lightMui.palette.navbar.background });

    rerender(<ThemePreview theme={darkTheme} />);
    expect(root).toHaveStyle({ background: darkMui.palette.background.default });
    expect(navbar).toHaveStyle({ background: darkMui.palette.navbar.background });
  });
});
