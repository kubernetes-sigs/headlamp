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
import { HorizontalPodAutoscalerGlance } from './HorizontalPodAutoscalerGlance';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.split('|').at(-1) }),
}));
vi.mock('../../common/Label', () => ({
  StatusLabel: ({ children, status, title }: any) => (
    <span data-status={status} title={title}>
      {children}
    </span>
  ),
}));

describe('HorizontalPodAutoscalerGlance conditions', () => {
  it.each([
    ['AbleToScale', 'True', 'success'],
    ['AbleToScale', 'False', 'warning'],
    ['ScalingActive', 'True', 'success'],
    ['ScalingActive', 'False', 'warning'],
    ['ScalingActive', 'Unknown', 'warning'],
    ['ScalingLimited', 'False', 'success'],
    ['ScalingLimited', 'True', 'warning'],
  ])('shows %s=%s as %s', (type, status, expected) => {
    render(
      <HorizontalPodAutoscalerGlance
        hpa={{ status: { conditions: [{ type, status, message: 'why' }] } } as any}
      />
    );

    expect(screen.getByText(type)).toHaveAttribute('data-status', expected);
    expect(screen.getByText(type)).toHaveAttribute('title', 'why');
  });
});
