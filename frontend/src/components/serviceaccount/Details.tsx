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

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { ResourceClasses } from '../../lib/k8s';
import ClusterRoleBinding from '../../lib/k8s/clusterRoleBinding';
import RoleBinding from '../../lib/k8s/roleBinding';
import ServiceAccount from '../../lib/k8s/serviceAccount';
import { ClusterGroupErrorMessage } from '../cluster/ClusterGroupErrorMessage';
import Link from '../common/Link';
import { DetailsGrid } from '../common/Resource';
import { hasCompleteListSnapshot } from '../common/Resource/hasListSnapshot';
import { SectionBox } from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

function SecretLinks(props: { items?: { name: string }[]; namespace: string; cluster?: string }) {
  const { items, namespace, cluster } = props;
  if (!items?.length) return null;
  return (
    <React.Fragment>
      {items.map(({ name }, index) => (
        <React.Fragment key={`${name}__${index}`}>
          <Link routeName="secret" params={{ namespace, name }} activeCluster={cluster}>
            {name}
          </Link>
          {index !== items.length - 1 && ', '}
        </React.Fragment>
      ))}
    </React.Fragment>
  );
}

/**
 * Renders the role referenced by a (Cluster)RoleBinding as a link to the Role/ClusterRole
 * detail page, falling back to plain text when the resource class is not available.
 */
function RoleRefLink(props: { binding: RoleBinding | ClusterRoleBinding }) {
  const { binding } = props;
  const roleRef = binding.roleRef;
  if (!roleRef) {
    return null;
  }

  const label = `${roleRef.kind}: ${roleRef.name}`;
  const roleClass = ResourceClasses[roleRef.kind as keyof typeof ResourceClasses];
  if (!roleClass) {
    return <>{label}</>;
  }

  // A RoleBinding may reference either a Role or a ClusterRole. Only pass a namespace
  // when the referenced role is itself namespaced — a RoleBinding's own namespace must
  // not be attached to a ClusterRole link, or it resolves as a namespaced Role instead.
  const params = roleClass.isNamespaced
    ? { name: roleRef.name, namespace: binding.metadata.namespace }
    : { name: roleRef.name };

  return (
    <Link routeName={roleClass.detailsRoute} activeCluster={binding.cluster} params={params}>
      {label}
    </Link>
  );
}

type BindingSubject = NonNullable<(RoleBinding | ClusterRoleBinding)['subjects']>[number];

/**
 * Returns the subjects of a (Cluster)RoleBinding that grant its role to the given
 * ServiceAccount: the account itself, its username (`system:serviceaccount:<namespace>:<name>`)
 * as a User, or one of the groups Kubernetes puts every service account in
 * (`system:serviceaccounts` and `system:serviceaccounts:<namespace>`).
 *
 * @see https://kubernetes.io/docs/reference/access-authn-authz/rbac/#service-account-permissions
 */
export function getServiceAccountSubjects(
  binding: RoleBinding | ClusterRoleBinding,
  name: string,
  namespace: string
): BindingSubject[] {
  return (binding.subjects ?? []).filter(subject => {
    if (subject.kind === 'ServiceAccount') {
      return (
        subject.name === name &&
        // A subject that omits namespace implicitly refers to the binding's own namespace
        // (Kubernetes semantics for RoleBindings). For ClusterRoleBindings,
        // binding.metadata.namespace is undefined, so omitting namespace produces no match.
        (subject.namespace ?? binding.metadata.namespace) === namespace
      );
    }
    if (subject.kind === 'User') {
      return subject.name === `system:serviceaccount:${namespace}:${name}`;
    }
    if (subject.kind === 'Group') {
      // A service account token authenticates in these three groups, so a binding to any
      // of them grants the account its role (system:authenticated covers every user).
      return (
        subject.name === 'system:authenticated' ||
        subject.name === 'system:serviceaccounts' ||
        subject.name === `system:serviceaccounts:${namespace}`
      );
    }
    return false;
  });
}

/**
 * Lists the RoleBindings and ClusterRoleBindings whose subjects reference this
 * ServiceAccount (directly, by its username or through its service account groups), so the
 * permissions granted to the account are discoverable from its detail page. Each row links to
 * the binding and to its Role/ClusterRole, and shows the subject that matched.
 */
function ServiceAccountBindings(props: { serviceAccount: ServiceAccount }) {
  const { serviceAccount } = props;
  const { t } = useTranslation('glossary');
  const name = serviceAccount.metadata.name;
  const namespace = serviceAccount.metadata.namespace ?? '';

  // Fetched cluster-wide (no namespace scope): a RoleBinding can live in any namespace while
  // still referencing a ServiceAccount from another namespace via its subject, so scoping the
  // list to the ServiceAccount's own namespace would miss cross-namespace RoleBindings.
  const roleBindingsQuery = RoleBinding.useList({
    cluster: serviceAccount.cluster,
  });
  const {
    items: roleBindings,
    isLoading: roleBindingsLoading,
    isError: roleBindingsError,
    errors: roleBindingErrors,
    watchErrors: roleBindingWatchErrors,
  } = roleBindingsQuery;
  const clusterRoleBindingsQuery = ClusterRoleBinding.useList({ cluster: serviceAccount.cluster });
  const {
    items: clusterRoleBindings,
    isLoading: clusterRoleBindingsLoading,
    isError: clusterRoleBindingsError,
    errors: clusterRoleBindingErrors,
    watchErrors: clusterRoleBindingWatchErrors,
  } = clusterRoleBindingsQuery;

  const bindings = React.useMemo(() => {
    const all = [...(roleBindings ?? []), ...(clusterRoleBindings ?? [])];
    return all.filter(binding => getServiceAccountSubjects(binding, name, namespace).length > 0);
  }, [roleBindings, clusterRoleBindings, name, namespace]);

  const isLoading = roleBindingsLoading || clusterRoleBindingsLoading;
  // Surface an error when we have no results to show and at least one of the list calls failed —
  // useKubeObjectList returns items: [] on error, so an empty result after a failure could
  // otherwise be misreported as "no bindings" when the listing was really just incomplete. If we
  // do have any results (even partial/stale), prefer showing them rather than an error.
  const hasError =
    ((roleBindingsError && !hasCompleteListSnapshot(roleBindingsQuery)) ||
      (clusterRoleBindingsError && !hasCompleteListSnapshot(clusterRoleBindingsQuery))) &&
    bindings.length === 0;

  // Show the loading state until both lists have finished their initial fetch, then render the
  // (possibly empty) results. When a list errors with no results, pass null data alongside an
  // errorMessage so the table surfaces an explicit "cannot list" state instead of a misleading
  // empty message; partial results from a succeeding list stay visible.
  const data = isLoading || hasError ? null : bindings;

  return (
    <SectionBox title={t('Role Bindings')}>
      <ClusterGroupErrorMessage
        errors={
          hasError ? undefined : [...(roleBindingErrors ?? []), ...(clusterRoleBindingErrors ?? [])]
        }
        watchErrors={[...(roleBindingWatchErrors ?? []), ...(clusterRoleBindingWatchErrors ?? [])]}
      />
      <SimpleTable
        data={data}
        emptyMessage={t('No role bindings reference this service account.')}
        errorMessage={
          hasError ? t('Unable to list the role bindings for this service account.') : undefined
        }
        columns={[
          {
            label: t('translation|Name'),
            getter: (binding: RoleBinding | ClusterRoleBinding) => (
              <Link kubeObject={binding}>{binding.metadata.name}</Link>
            ),
          },
          {
            label: t('Kind'),
            getter: (binding: RoleBinding | ClusterRoleBinding) => binding.kind,
          },
          {
            label: t('Role'),
            getter: (binding: RoleBinding | ClusterRoleBinding) => (
              <RoleRefLink binding={binding} />
            ),
          },
          {
            label: t('Subject'),
            getter: (binding: RoleBinding | ClusterRoleBinding) =>
              getServiceAccountSubjects(binding, name, namespace)
                .map(subject => `${subject.kind}: ${subject.name}`)
                .join(', '),
          },
          {
            label: t('Namespace'),
            getter: (binding: RoleBinding | ClusterRoleBinding) =>
              binding.metadata.namespace || '-',
          },
        ]}
        reflectInURL="roleBindings"
      />
    </SectionBox>
  );
}

export default function ServiceAccountDetails(props: {
  name?: string;
  namespace?: string;
  cluster?: string;
}) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;
  const { t } = useTranslation('glossary');

  return (
    <DetailsGrid
      resourceType={ServiceAccount}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      extraInfo={item =>
        item && [
          {
            name: t('Secrets'),
            value: (
              <SecretLinks items={item.secrets} namespace={namespace} cluster={item.cluster} />
            ),
            hide: !item.secrets?.length,
          },
          {
            name: t('Image Pull Secrets'),
            value: (
              <SecretLinks
                items={item.imagePullSecrets}
                namespace={namespace}
                cluster={item.cluster}
              />
            ),
            hide: !item.imagePullSecrets?.length,
          },
          {
            name: t('Automount Service Account Token'),
            value:
              item.automountServiceAccountToken === undefined
                ? ''
                : item.automountServiceAccountToken
                ? t('translation|Yes')
                : t('translation|No'),
            hide: item.automountServiceAccountToken === undefined,
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'headlamp.serviceaccount-role-bindings',
            section: <ServiceAccountBindings serviceAccount={item} />,
          },
        ]
      }
    />
  );
}
