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
import { describe, expect, it } from 'vitest';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { GatewayListenerTable } from './GatewayDetails';

const theme = createMuiTheme({ base: 'light', name: 'light' });
const listener = { name: 'http', protocol: 'HTTP', port: 80, hostname: 'example.test' };

describe('GatewayListenerTable', () => {
  it.each([0, 3])('shows an attachment count of %s', attachedRoutes => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <GatewayListenerTable
            listener={listener}
            status={{ name: listener.name, attachedRoutes, conditions: [], supportedKinds: [] }}
          />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getByText('Attached Routes')).toBeInTheDocument();
    expect(screen.getByText(String(attachedRoutes))).toBeInTheDocument();
  });

  it('omits the attachment count when the controller has not reported listener status', () => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <GatewayListenerTable listener={listener} status={null} />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.queryByText('Attached Routes')).not.toBeInTheDocument();
  });
});
