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

import List from '@mui/material/List';
import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createMuiTheme } from '../../lib/themes';
import ListItemLink from './ListItemLink';

const theme = createMuiTheme({ name: 'light', base: 'light' });

function renderCollapsedItem() {
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter>
        <List>
          <ListItemLink
            primary=""
            pathname="/workloads"
            name="Workloads"
            icon="mdi:layers-triple-outline"
            iconOnly
          />
        </List>
      </MemoryRouter>
    </ThemeProvider>
  );
}

describe('ListItemLink', () => {
  it('applies custom tooltip styles to the tooltip popup when collapsed', async () => {
    const { container } = renderCollapsedItem();
    const iconWrapper = container.querySelector('.MuiListItemIcon-root');

    expect(iconWrapper).toBeInTheDocument();
    expect(iconWrapper).not.toHaveStyle({
      'background-color': '#474747',
      border: '1px solid #474747',
    });

    fireEvent.mouseOver(iconWrapper!);

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('Workloads');
    expect(tooltip.querySelector('.MuiTooltip-tooltip')).toHaveStyle({
      'background-color': '#474747',
      color: '#fff',
      'min-width': '60px',
      padding: '0.5rem',
      'font-size': '0.8rem',
      border: '1px solid #474747',
      'margin-left': '1rem',
    });
  });
});
