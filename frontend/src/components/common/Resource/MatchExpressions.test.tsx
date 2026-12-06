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
import { describe, expect, it } from 'vitest';
import { TestContext } from '../../../test';
import { MatchExpressions } from './MatchExpressions';

describe('MatchExpressions', () => {
  it('renders nothing when no matchLabels or matchExpressions are provided', () => {
    const { container } = render(
      <TestContext>
        <MatchExpressions />
      </TestContext>
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when matchLabels and matchExpressions are explicitly empty', () => {
    const { container } = render(
      <TestContext>
        <MatchExpressions matchLabels={{}} matchExpressions={[]} />
      </TestContext>
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when matchLabels or matchExpressions are null', () => {
    const { container } = render(
      <TestContext>
        <MatchExpressions matchLabels={null as any} matchExpressions={null as any} />
      </TestContext>
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders simplified matchLabels', () => {
    render(
      <TestContext>
        <MatchExpressions matchLabels={{ app: 'web', env: 'prod' }} />
      </TestContext>
    );

    expect(screen.getByText('app: web')).toBeInTheDocument();
    expect(screen.getByText('env: prod')).toBeInTheDocument();
  });

  it('renders simplified matchExpressions across operators', () => {
    render(
      <TestContext>
        <MatchExpressions
          matchExpressions={[
            { key: 'tier', operator: 'In', values: ['frontend', 'backend'] },
            { key: 'env', operator: 'NotIn', values: ['dev'] },
            { key: 'canary', operator: 'Exists', values: [] },
            { key: 'deprecated', operator: 'DoesNotExist', values: [] },
          ]}
        />
      </TestContext>
    );

    expect(screen.getByText('tier in (backend,frontend)')).toBeInTheDocument();
    expect(screen.getByText('env notin (dev)')).toBeInTheDocument();
    expect(screen.getByText('canary')).toBeInTheDocument();
    expect(screen.getByText('!deprecated')).toBeInTheDocument();
  });

  it('renders both matchLabels and matchExpressions together', () => {
    render(
      <TestContext>
        <MatchExpressions
          matchLabels={{ app: 'api' }}
          matchExpressions={[{ key: 'zone', operator: 'In', values: ['us-east-1a'] }]}
        />
      </TestContext>
    );

    expect(screen.getByText('app: api')).toBeInTheDocument();
    expect(screen.getByText('zone in (us-east-1a)')).toBeInTheDocument();
  });
});
