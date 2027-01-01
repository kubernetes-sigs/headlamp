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

import { useQueries } from '@tanstack/react-query';
import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Namespace from '../../lib/k8s/namespace';
import { ProjectDefinition } from '../../redux/projectsSlice';
import ActionButton, { ButtonStyle } from '../common/ActionButton';
import { ProjectDeleteDialog } from './ProjectDeleteDialog';
import { projectIncludesNamespace } from './projectGrouping';
import { PROJECT_ID_LABEL } from './projectUtils';

interface ProjectDeleteButtonProps {
  project: ProjectDefinition;
  buttonStyle?: ButtonStyle;
}

function useAllNamespacesAuthorized(
  namespaces: Namespace[],
  authVerb: 'update' | 'delete',
  enabled = true
) {
  const authQueries = useQueries({
    queries: namespaces.map(namespace => ({
      queryKey: ['projectDelete:auth', authVerb, namespace.cluster, namespace.metadata.name],
      queryFn: () => namespace.getAuthorization(authVerb),
      enabled,
      staleTime: 0,
      refetchOnMount: 'always' as const,
    })),
  });

  const hasPendingChecks = authQueries.some(
    query => query.isLoading || query.isFetching || query.status === 'pending'
  );
  const hasFailedChecks = authQueries.some(query => query.isError);

  // React Query keeps the last result while it checks again.
  const lastKnownAuthorized =
    namespaces.length > 0 &&
    !hasFailedChecks &&
    authQueries.every(query => query.data?.status?.allowed === true);

  return {
    allAuthorized: enabled && !hasPendingChecks && lastKnownAuthorized,
    lastKnownAuthorized,
    isLoading: enabled && hasPendingChecks,
  };
}

export function ProjectDeleteButton({ project, buttonStyle }: ProjectDeleteButtonProps) {
  const { t } = useTranslation();
  const [openDialog, setOpenDialog] = useState(false);
  const clusters = useMemo(
    () =>
      project.namespaceRefs?.length
        ? Array.from(new Set(project.namespaceRefs.map(namespace => namespace.cluster)))
        : project.clusters,
    [project]
  );
  const namespaceList = Namespace.useList({
    clusters,
    labelSelector: `${PROJECT_ID_LABEL}=${project.id}`,
  });
  const namespaces = namespaceList.items ?? [];

  const projectNamespaces = namespaces.filter(ns =>
    projectIncludesNamespace(project, {
      name: ns.metadata.name,
      cluster: ns.cluster,
    })
  );

  const hasEveryExpectedNamespace = project.namespaceRefs?.length
    ? project.namespaceRefs.every(expected =>
        projectNamespaces.some(
          namespace =>
            namespace.cluster === expected.cluster && namespace.metadata.name === expected.name
        )
      )
    : project.namespaces.every(expected =>
        projectNamespaces.some(namespace => namespace.metadata.name === expected)
      );

  const hasLoadedNamespaceList =
    project.namespaces.length > 0 &&
    namespaceList.isSuccess &&
    !namespaceList.isLoading &&
    !namespaceList.isError &&
    !namespaceList.isPartial &&
    hasEveryExpectedNamespace;
  const hasCompleteNamespaceList =
    hasLoadedNamespaceList &&
    project.namespaceDiscoveryComplete !== false &&
    !namespaceList.isFetching;

  const updateAuthorization = useAllNamespacesAuthorized(
    projectNamespaces,
    'update',
    hasCompleteNamespaceList
  );
  const deleteAuthorization = useAllNamespacesAuthorized(
    projectNamespaces,
    'delete',
    hasCompleteNamespaceList &&
      openDialog &&
      !updateAuthorization.isLoading &&
      updateAuthorization.allAuthorized
  );

  // Keep an open dialog, and its checkbox, while the list and authorization
  // refresh. Deleting stays disabled until they are confirmed again.
  const keepDialogOpen =
    openDialog && hasLoadedNamespaceList && updateAuthorization.lastKnownAuthorized;
  const canDeleteNamespaces = keepDialogOpen && deleteAuthorization.lastKnownAuthorized;

  // Project deletion affects every namespace, so only expose the action after
  // all target namespaces are loaded and update authorization is confirmed.
  if (!updateAuthorization.allAuthorized && !keepDialogOpen) {
    return null;
  }

  return (
    <>
      <ActionButton
        description={t('Delete project')}
        buttonStyle={buttonStyle}
        onClick={() => setOpenDialog(true)}
        icon="mdi:delete"
      />
      <ProjectDeleteDialog
        key={canDeleteNamespaces ? 'can-delete-namespaces' : 'cannot-delete-namespaces'}
        open={openDialog}
        project={project}
        onClose={() => setOpenDialog(false)}
        namespaces={projectNamespaces}
        canDeleteNamespaces={canDeleteNamespaces}
        isRefreshing={
          !updateAuthorization.allAuthorized ||
          (canDeleteNamespaces && !deleteAuthorization.allAuthorized)
        }
      />
    </>
  );
}
