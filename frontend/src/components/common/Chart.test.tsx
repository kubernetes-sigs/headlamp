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

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import { PercentageBar } from './Chart';

describe('PercentageBar', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('positions portal tooltip relative to the chart container on hover', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 100,
      y: 200,
      left: 100,
      top: 200,
      right: 300,
      bottom: 220,
      width: 200,
      height: 20,
      toJSON: () => ({}),
    });

    const { container } = render(
      <TestContext>
        <PercentageBar
          data={[{ name: 'used', value: 50 }]}
          total={100}
          tooltipFunc={() => <span>50% used</span>}
        />
      </TestContext>
    );

    const chartWrapper = container.querySelector('.recharts-wrapper') as HTMLElement | null;
    expect(chartWrapper).not.toBeNull();
    Object.defineProperty(chartWrapper!, 'offsetWidth', { value: 200, configurable: true });

    // Tooltip is not rendered before hover.
    expect(document.body.querySelector('.custom-tooltip')).toBeNull();

    // Hover over the chart wrapper so Recharts activates the Tooltip.
    // jsdom does not populate pageX/pageY from MouseEventInit, and Recharts reads them.
    const moveEvent = new MouseEvent('mousemove', { bubbles: true, clientX: 150, clientY: 210 });
    Object.defineProperties(moveEvent, {
      pageX: { value: 150 },
      pageY: { value: 210 },
    });
    fireEvent(chartWrapper!, moveEvent);

    const tooltip = document.body.querySelector('.custom-tooltip') as HTMLElement | null;
    expect(tooltip).not.toBeNull();
    expect(screen.getByText('50% used')).toBeInTheDocument();

    const left = parseFloat(tooltip!.style.left);
    const top = parseFloat(tooltip!.style.top);
    // Container left is 100 and top is 200; Recharts computes chart-relative coordinates >= 0.
    expect(left).toBeGreaterThanOrEqual(100);
    expect(top).toBeGreaterThanOrEqual(195);

    // Leaving the chart hides the portal tooltip.
    fireEvent.mouseLeave(chartWrapper!);
    expect(document.body.querySelector('.custom-tooltip')).toBeNull();

    // Re-hovering at the same position re-applies the portal tooltip coordinates.
    const secondMoveEvent = new MouseEvent('mousemove', {
      bubbles: true,
      clientX: 150,
      clientY: 210,
    });
    Object.defineProperties(secondMoveEvent, {
      pageX: { value: 150 },
      pageY: { value: 210 },
    });
    fireEvent(chartWrapper!, secondMoveEvent);

    const reopenedTooltip = document.body.querySelector('.custom-tooltip') as HTMLElement | null;
    expect(reopenedTooltip).not.toBeNull();
    expect(parseFloat(reopenedTooltip!.style.left)).toBe(left);
    expect(parseFloat(reopenedTooltip!.style.top)).toBe(top);
  });
});
