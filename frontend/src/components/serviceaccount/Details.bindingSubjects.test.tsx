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

import { describe, expect, it, vi } from 'vitest';
import { getServiceAccountSubjects } from './Details';

// Importing the real k8s classes here runs into the lib/k8s import cycle, so only stub what
// this page imports from there. getServiceAccountSubjects only reads plain fields.
vi.mock('../../lib/k8s', () => ({ ResourceClasses: {} }));
vi.mock('../../lib/k8s/serviceAccount', () => ({ default: {} }));
vi.mock('../../lib/k8s/roleBinding', () => ({ default: {} }));
vi.mock('../../lib/k8s/clusterRoleBinding', () => ({ default: {} }));

const RBAC_GROUP = 'rbac.authorization.k8s.io';

function binding(namespace: string | undefined, subjects?: any[]): any {
  return { metadata: { name: 'b', namespace }, subjects };
}

describe('getServiceAccountSubjects', () => {
  it('matches the ServiceAccount subject itself', () => {
    const subject = { kind: 'ServiceAccount', name: 'builder', namespace: 'team-a' };
    expect(getServiceAccountSubjects(binding('team-a', [subject]), 'builder', 'team-a')).toEqual([
      subject,
    ]);
  });

  it("uses the RoleBinding's namespace when a ServiceAccount subject omits it", () => {
    const subject = { kind: 'ServiceAccount', name: 'builder' };
    expect(getServiceAccountSubjects(binding('team-a', [subject]), 'builder', 'team-a')).toEqual([
      subject,
    ]);
    expect(getServiceAccountSubjects(binding('team-b', [subject]), 'builder', 'team-a')).toEqual(
      []
    );
    expect(getServiceAccountSubjects(binding(undefined, [subject]), 'builder', 'team-a')).toEqual(
      []
    );
  });

  it('skips other ServiceAccounts', () => {
    const subjects = [
      { kind: 'ServiceAccount', name: 'other', namespace: 'team-a' },
      { kind: 'ServiceAccount', name: 'builder', namespace: 'team-b' },
    ];
    expect(getServiceAccountSubjects(binding('team-a', subjects), 'builder', 'team-a')).toEqual([]);
  });

  it('matches the group of all service accounts', () => {
    const subject = { apiGroup: RBAC_GROUP, kind: 'Group', name: 'system:serviceaccounts' };
    expect(getServiceAccountSubjects(binding(undefined, [subject]), 'builder', 'team-a')).toEqual([
      subject,
    ]);
  });

  it('matches the group of all authenticated users', () => {
    const subject = { apiGroup: RBAC_GROUP, kind: 'Group', name: 'system:authenticated' };
    expect(getServiceAccountSubjects(binding(undefined, [subject]), 'builder', 'team-a')).toEqual([
      subject,
    ]);
  });

  it('skips the group of unauthenticated users', () => {
    const subject = { apiGroup: RBAC_GROUP, kind: 'Group', name: 'system:unauthenticated' };
    expect(getServiceAccountSubjects(binding(undefined, [subject]), 'builder', 'team-a')).toEqual(
      []
    );
  });

  it("matches the group of the service accounts in the account's namespace only", () => {
    const own = { apiGroup: RBAC_GROUP, kind: 'Group', name: 'system:serviceaccounts:team-a' };
    const other = { apiGroup: RBAC_GROUP, kind: 'Group', name: 'system:serviceaccounts:team-b' };
    expect(getServiceAccountSubjects(binding('team-a', [own, other]), 'builder', 'team-a')).toEqual(
      [own]
    );
    expect(getServiceAccountSubjects(binding('team-b', [other]), 'builder', 'team-a')).toEqual([]);
  });

  it("matches a User subject with the account's username", () => {
    const subject = {
      apiGroup: RBAC_GROUP,
      kind: 'User',
      name: 'system:serviceaccount:team-a:builder',
    };
    expect(getServiceAccountSubjects(binding('team-b', [subject]), 'builder', 'team-a')).toEqual([
      subject,
    ]);
  });

  it('skips other groups and users', () => {
    const subjects = [
      { apiGroup: RBAC_GROUP, kind: 'Group', name: 'developers' },
      { apiGroup: RBAC_GROUP, kind: 'Group', name: 'system:serviceaccount:team-a:builder' },
      { apiGroup: RBAC_GROUP, kind: 'User', name: 'system:serviceaccounts' },
      { apiGroup: RBAC_GROUP, kind: 'User', name: 'system:serviceaccount:team-a:other' },
      { apiGroup: RBAC_GROUP, kind: 'User', name: 'system:serviceaccount:team-b:builder' },
    ];
    expect(getServiceAccountSubjects(binding('team-a', subjects), 'builder', 'team-a')).toEqual([]);
  });

  it('handles a binding without subjects', () => {
    expect(getServiceAccountSubjects(binding('team-a'), 'builder', 'team-a')).toEqual([]);
  });
});
