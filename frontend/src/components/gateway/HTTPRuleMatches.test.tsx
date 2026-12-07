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
import { render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { RuleMatches } from './HTTPRouteDetails';

const theme = createMuiTheme({ base: 'light', name: 'light' });

const renderWithTheme = (ui: ReactElement) =>
  render(
    <TestContext>
      <ThemeProvider theme={theme}>{ui}</ThemeProvider>
    </TestContext>
  );

describe('RuleMatches', () => {
  it('lists each header and query parameter match, with a non-default match type', () => {
    renderWithTheme(
      <RuleMatches
        matches={[
          {
            path: { type: 'PathPrefix', value: '/api' },
            method: 'GET',
            headers: [
              { name: 'x-env', value: 'canary' },
              { type: 'Exact', name: 'x-region', value: 'eu' },
              { type: 'RegularExpression', name: 'x-user', value: '^admin-.*' },
            ],
            queryParams: [
              { type: 'Exact', name: 'debug', value: 'true' },
              { type: 'RegularExpression', name: 'page', value: '^[0-9]+$' },
            ],
          },
        ]}
      />
    );

    expect(screen.getByText('x-env: canary')).toBeInTheDocument();
    expect(screen.getByText('x-region: eu')).toBeInTheDocument();
    expect(screen.getByText('x-user: ^admin-.* (RegularExpression)')).toBeInTheDocument();
    expect(screen.getByText('debug: true')).toBeInTheDocument();
    expect(screen.getByText('page: ^[0-9]+$ (RegularExpression)')).toBeInTheDocument();
  });

  it('leaves the headers and query parameters cells empty when a match has neither', () => {
    renderWithTheme(<RuleMatches matches={[{ path: { type: 'PathPrefix', value: '/' } }]} />);

    expect(screen.getByText('/')).toBeInTheDocument();
    expect(screen.queryByText(/:/)).not.toBeInTheDocument();
  });
});
