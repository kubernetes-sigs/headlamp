/*
 * Copyright 2026 The Kubernetes Authors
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
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import DeviceRequestsTable from './DeviceRequestsTable';

const theme = createMuiTheme({ base: 'light', name: 'light' });

it('keeps the capacity column hidden for requests without capacity', () => {
  render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <DeviceRequestsTable
          requests={[
            {
              name: 'gpu',
              exactly: { deviceClassName: 'gpu.example.com' },
            },
          ]}
          emptyMessage="No requests"
        />
      </ThemeProvider>
    </TestContext>
  );

  expect(screen.queryByText('Capacity Requests')).not.toBeInTheDocument();
});

it('shows consumable capacity requested for a device', () => {
  render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <DeviceRequestsTable
          requests={[
            {
              name: 'gpu',
              exactly: {
                deviceClassName: 'gpu.example.com',
                capacity: { requests: { shares: '10' } },
              },
            },
          ]}
          emptyMessage="No requests"
        />
      </ThemeProvider>
    </TestContext>
  );

  expect(screen.getByText('Capacity Requests')).toBeVisible();
  expect(screen.getByText('shares: 10')).toBeVisible();
});

it('keeps capacity requests associated with each firstAvailable alternative', () => {
  render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <DeviceRequestsTable
          requests={[
            {
              name: 'gpu',
              firstAvailable: [
                {
                  name: 'large',
                  deviceClassName: 'gpu.large',
                  capacity: { requests: { memory: '16Gi' } },
                },
                {
                  name: 'small',
                  deviceClassName: 'gpu.small',
                },
              ],
            },
          ]}
          emptyMessage="No requests"
        />
      </ThemeProvider>
    </TestContext>
  );

  const capacityCell = screen.getByText('large: memory: 16Gi').closest('td')!;
  expect(capacityCell).toHaveTextContent('large: memory: 16Gi');
  expect(capacityCell).toHaveTextContent('small: —');
});

it('sorts capacity names for exact requests and alternatives', () => {
  render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <DeviceRequestsTable
          requests={[
            {
              name: 'exact',
              exactly: {
                deviceClassName: 'gpu.example.com',
                capacity: { requests: { memory: '10Gi', cores: '2' } },
              },
            },
            {
              name: 'alternatives',
              firstAvailable: [
                {
                  name: 'large',
                  deviceClassName: 'gpu.large',
                  capacity: { requests: { memory: '16Gi', cores: '4' } },
                },
              ],
            },
          ]}
          emptyMessage="No requests"
        />
      </ThemeProvider>
    </TestContext>
  );

  expect(screen.getByText('cores: 2').closest('td')).toHaveTextContent(/^cores: 2memory: 10Gi$/);
  expect(screen.getByText('large: cores: 4, memory: 16Gi')).toBeVisible();
});
