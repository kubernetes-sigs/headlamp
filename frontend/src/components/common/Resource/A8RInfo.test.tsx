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
import A8RInfo, { getA8RMetadata } from './A8RInfo';

describe('getA8RMetadata', () => {
  it('returns empty array when annotations is undefined or empty', () => {
    expect(getA8RMetadata()).toEqual([]);
    expect(getA8RMetadata({})).toEqual([]);
  });

  it('filters out non-a8r annotations', () => {
    const annotations = {
      'app.kubernetes.io/name': 'my-app',
      'deployment.kubernetes.io/revision': '1',
      version: '1.0.0',
    };
    expect(getA8RMetadata(annotations)).toEqual([]);
  });

  it('filters out unknown a8r.io keys', () => {
    const annotations = {
      'a8r.io/unknown-key': 'value',
      'a8r.io/random': 'something',
    };
    expect(getA8RMetadata(annotations)).toEqual([]);
  });

  it('parses valid a8r annotations with corresponding icon and labelKey', () => {
    const annotations = {
      'a8r.io/description': 'Sample service',
      'a8r.io/owner': 'Team Alpha',
      'a8r.io/chat': 'https://slack.example.com/team-alpha',
    };

    const result = getA8RMetadata(annotations);
    expect(result).toHaveLength(3);

    expect(result[0]).toEqual({
      key: 'description',
      labelKey: 'Description',
      value: 'Sample service',
      icon: 'mdi:information-outline',
      isLink: false,
    });

    expect(result[1]).toEqual({
      key: 'owner',
      labelKey: 'Owner',
      value: 'Team Alpha',
      icon: 'mdi:account',
      isLink: false,
    });

    expect(result[2]).toEqual({
      key: 'chat',
      labelKey: 'Chat',
      value: 'https://slack.example.com/team-alpha',
      icon: 'mdi:chat',
      isLink: true,
    });
  });

  it('identifies valid HTTP and HTTPS URLs as links', () => {
    const annotations = {
      'a8r.io/repository': 'https://github.com/headlamp-k8s/headlamp',
      'a8r.io/documentation': 'http://headlamp.dev/docs',
      'a8r.io/bugs': 'not-a-valid-url',
      'a8r.io/support': 'ftp://files.example.com/support',
    };

    const result = getA8RMetadata(annotations);
    const repo = result.find(i => i.key === 'repository');
    const doc = result.find(i => i.key === 'documentation');
    const bugs = result.find(i => i.key === 'bugs');
    const support = result.find(i => i.key === 'support');

    expect(repo?.isLink).toBe(true);
    expect(doc?.isLink).toBe(true);
    expect(bugs?.isLink).toBe(false);
    expect(support?.isLink).toBe(false);
  });

  it('sorts metadata items by PREFERRED_ORDER', () => {
    const annotations = {
      'a8r.io/uptime': 'https://status.example.com',
      'a8r.io/dependencies': 'db, redis',
      'a8r.io/owner': 'Infrastructure',
      'a8r.io/description': 'Web API gateway',
    };

    const result = getA8RMetadata(annotations);
    const keys = result.map(i => i.key);
    expect(keys).toEqual(['description', 'owner', 'dependencies', 'uptime']);
  });
});

describe('A8RInfo component', () => {
  it('renders null when annotations is undefined', () => {
    const { container } = render(
      <TestContext>
        <A8RInfo />
      </TestContext>
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders null when annotations is empty or has no a8r keys', () => {
    const { container } = render(
      <TestContext>
        <A8RInfo annotations={{ 'other.annotation/key': 'value' }} />
      </TestContext>
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders text values for non-link metadata', () => {
    render(
      <TestContext>
        <A8RInfo
          annotations={{
            'a8r.io/description': 'A payments microservice',
            'a8r.io/owner': 'Finance Eng',
          }}
        />
      </TestContext>
    );

    expect(screen.getByText('A payments microservice')).toBeInTheDocument();
    expect(screen.getByText('Finance Eng')).toBeInTheDocument();
  });

  it('renders anchor links for URL metadata', () => {
    render(
      <TestContext>
        <A8RInfo
          annotations={{
            'a8r.io/repository': 'https://github.com/kubernetes-sigs/headlamp',
          }}
        />
      </TestContext>
    );

    const link = screen.getByRole('link', {
      name: 'https://github.com/kubernetes-sigs/headlamp',
    });
    expect(link).toBeInTheDocument();
    expect(link).toHaveAttribute('href', 'https://github.com/kubernetes-sigs/headlamp');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('renders all items in preferred display order', () => {
    const { container } = render(
      <TestContext>
        <A8RInfo
          annotations={{
            'a8r.io/logs': 'https://grafana.example.com',
            'a8r.io/description': 'API Gateway',
            'a8r.io/owner': 'Core Team',
          }}
        />
      </TestContext>
    );

    expect(screen.getByText('API Gateway')).toBeInTheDocument();
    expect(screen.getByText('Core Team')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://grafana.example.com' })).toBeInTheDocument();

    const labels = Array.from(container.querySelectorAll('strong')).map(el => el.textContent);
    expect(labels).toEqual(['Description:', 'Owner:', 'Logs:']);
  });
});
