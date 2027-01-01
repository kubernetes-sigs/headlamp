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

import './index';
import React from 'react';
import { describe, expect, it } from 'vitest';
import RoleList from '../../components/role/List';
import { getDefaultRoutes } from './getDefaultRoutes';

describe('default routes', () => {
  it('serves the clusterRoles list at its own path with the clusterroles tab selected', () => {
    const { roles, clusterRoles } = getDefaultRoutes();

    // With the same path as roles, the first match wins and /clusterroles has no route at all.
    expect(clusterRoles.path).toBe('/clusterroles');
    expect(clusterRoles.path).not.toBe(roles.path);
    expect(clusterRoles.name).toBe(roles.name);

    const element = (clusterRoles.component as () => React.ReactElement)();
    expect(element.type).toBe(RoleList);
    expect(element.props.defaultTab).toBe('clusterroles');
  });
});
