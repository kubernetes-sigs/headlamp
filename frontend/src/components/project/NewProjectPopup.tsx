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

import { Icon } from '@iconify/react';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  TextField,
  Typography,
  useTheme,
} from '@mui/material';
import { uniq } from 'lodash';
import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useHistory } from 'react-router';
import { connectCluster } from '../../helpers/clusterAutoConnect';
import { useClustersConf } from '../../lib/k8s';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import { isUnverifiedNamespace } from '../../lib/k8s/api/v2/useKubeObjectList';
import { KubeObjectInterface } from '../../lib/k8s/KubeObject';
import Namespace from '../../lib/k8s/namespace';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { EventStatus, HeadlampEventType, useEventCallback } from '../../redux/headlampEventSlice';
import { useTypedSelector } from '../../redux/hooks';
import { DefaultCreateProject } from '../../redux/projectsSlice';
import { useDiscoveryPendingClusters } from '../App/AllowedNamespacesSelectorGate';
import {
  getNamespaceLookupState,
  PROJECT_ID_LABEL,
  toKubernetesName,
  useStatelessClustersUnavailable,
} from './projectUtils';

const EMPTY_NAMESPACES: Namespace[] = [];

/** Identifies a namespace labelled for a project, as the create dialog writes it. */
function projectWriteKey(projectId: string, cluster: string, namespace: string) {
  return `${projectId}/${cluster}/${namespace}`;
}

/**
 * Keeps track of the namespaces the create dialog labels for the project being defined.
 *
 * The watched namespace list picks up those labels, so validating against it would report the
 * project being created as an existing one. `otherNamespaces` leaves the dialog's own writes
 * for the current project and namespace out. Any other row still counts: the same namespace
 * labelled for another project, this project's rows when a different name or namespace is
 * entered, or a cluster this dialog did not write to. A row is the dialog's own only while it
 * carries the exact label the dialog wrote, so a namespace someone moves to another project
 * counts again, even when both labels normalise to the same name.
 */
function useOwnProjectWrites(
  projectId: string,
  namespace: string,
  clusters: string[],
  namespaces: Namespace[] | null | undefined
) {
  // Label written per key (see projectWriteKey) once the API server confirmed the write, in
  // this or an earlier attempt
  const [acknowledged, setAcknowledged] = useState(() => new Map<string, string>());
  // Label being written per key in the attempt in progress, hidden before the watch reports
  // the rows back
  const [inFlight, setInFlight] = useState(() => new Map<string, string>());
  // Label written per key that the namespace list has not reported yet. Once the list shows
  // the namespace, the list is the source of truth, so a later deletion is not skipped.
  const [unlisted, setUnlisted] = useState(() => new Map<string, string>());
  // Definitions (project, namespace and clusters) already announced with a CREATE_PROJECT event
  const announced = useRef(new Set<string>());

  // Once the list reports a write, the list is the source of truth for it. This adjusts state
  // while rendering (rather than in an effect) and stops once no listed key remains.
  const listedKeys = useMemo(
    () =>
      new Set(
        (namespaces ?? []).map(ns => projectWriteKey(projectId, ns.cluster, ns.metadata.name))
      ),
    [namespaces, projectId]
  );
  if ([...unlisted.keys()].some(key => listedKeys.has(key))) {
    setUnlisted(new Map([...unlisted].filter(([key]) => !listedKeys.has(key))));
  }

  const keys = useMemo(
    () => clusters.map(cluster => projectWriteKey(projectId, cluster, namespace)),
    [projectId, namespace, clusters]
  );
  const definition = `${projectId}/${namespace}/${[...clusters].sort().join(',')}`;

  const otherNamespaces = useMemo(() => {
    if (!namespaces) return EMPTY_NAMESPACES;
    if (acknowledged.size === 0 && inFlight.size === 0) return namespaces;
    return namespaces.filter(ns => {
      const label = ns.metadata.labels?.[PROJECT_ID_LABEL];
      if (!label || ns.metadata.name !== namespace) {
        return true;
      }
      const key = projectWriteKey(projectId, ns.cluster, ns.metadata.name);
      return acknowledged.get(key) !== label && inFlight.get(key) !== label;
    });
  }, [namespaces, acknowledged, inFlight, projectId, namespace]);

  /** Starts an attempt to write the current definition, labelling the namespaces with `label` */
  const begin = (label: string) => {
    // A retry of a creation that failed half way is not a new project, but a changed
    // definition (e.g. a different set of clusters) is announced again
    const isNewDefinition = !announced.current.has(definition);
    announced.current.add(definition);
    setInFlight(new Map(keys.map(key => [key, label])));

    return {
      isNewDefinition,
      /** Records that the namespace is labelled in the cluster */
      markWritten: (cluster: string) => {
        const key = projectWriteKey(projectId, cluster, namespace);
        setAcknowledged(prev => (prev.get(key) === label ? prev : new Map(prev).set(key, label)));
        setUnlisted(prev => (prev.get(key) === label ? prev : new Map(prev).set(key, label)));
      },
      /** Ends the attempt: rows in clusters that were never written are not ours */
      end: () => setInFlight(new Map()),
    };
  };

  return {
    otherNamespaces,
    begin,
    /**
     * Whether an earlier attempt labelled the namespace in the cluster with `label` and the
     * namespace list has not reported it since. A namespace the list showed and then lost was
     * deleted, so it is not treated as written.
     */
    wasWritten: (cluster: string, label: string) =>
      unlisted.get(projectWriteKey(projectId, cluster, namespace)) === label,
  };
}

/**
 * The namespace name for what the user picked or typed. A valid name is used as it is: it may
 * be an existing namespace, and toKubernetesName changes some valid names (`team--dev` becomes
 * `team-dev`, a different namespace). Anything else is turned into a valid name.
 */
function toNamespaceName(text: string) {
  return Namespace.isValidNamespaceFormat(text) ? text : toKubernetesName(text);
}

/**
 * A styled button for selecting a project type.
 */
function ProjectTypeButton({
  icon,
  title,
  description,
  index,
  onClick,
}: {
  index: number;
  icon: ReactNode;
  title: ReactNode;
  description: ReactNode;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
}) {
  return (
    <Button
      onClick={onClick}
      sx={{
        display: 'flex',
        justifyContent: 'flex-start',
        gap: 2,
        textAlign: 'start',
        border: '1px solid',
        borderColor: 'divider',
        alignItems: 'flex-start',
        padding: 3,
        py: 2,
        animationName: 'reveal',
        animationDuration: '0.25s',
        animationFillMode: 'both',
        animationDelay: 0.1 + index * 0.05 + 's',
        flex: '1',
        '@keyframes reveal': {
          from: {
            opacity: 0,
            transform: 'translateY(10px)',
          },
          to: {
            opacity: 1,
            transform: 'translateY(0)',
          },
        },
      }}
    >
      <Box sx={{ width: '52px', height: '52px', alignSelf: 'center' }}>{icon}</Box>
      <Box>
        <Typography variant="h6" component="span" sx={{ display: 'flex' }}>
          {title}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {description}
        </Typography>
      </Box>
    </Button>
  );
}

/**
 * Popup content for creating a new Project from existing or new namespace
 */
function ProjectFromExistingNamespace({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const history = useHistory();
  const dispatchCreateProjectEvent = useEventCallback(HeadlampEventType.CREATE_PROJECT);

  const [projectName, setProjectName] = useState('');
  const [selectedClusters, setSelectedClusters] = useState<string[]>([]);
  const [selectedNamespace, setSelectedNamespace] = useState<string>();
  const [typedNamespace, setTypedNamespace] = useState('');

  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<ApiError>();

  const clusters = Object.values(useClustersConf() ?? {});
  const pendingClusters = useDiscoveryPendingClusters();
  const queriedClusters = useMemo(
    () => selectedClusters.filter(cluster => !pendingClusters.includes(cluster)),
    [selectedClusters, pendingClusters]
  );
  const namespaceList = Namespace.useList({
    clusters: queriedClusters,
  });
  const namespaces = namespaceList.items;

  const projectId = toKubernetesName(projectName);
  const effectiveNamespace = selectedNamespace || toNamespaceName(typedNamespace);
  const {
    otherNamespaces,
    begin: beginWrites,
    wasWritten,
  } = useOwnProjectWrites(projectId, effectiveNamespace, selectedClusters, namespaces);

  const existingProjectNames = useMemo(() => {
    const result = new Set<string>();
    for (const ns of otherNamespaces) {
      const labelValue = ns.metadata.labels?.[PROJECT_ID_LABEL];
      if (!labelValue) {
        continue;
      }
      result.add(labelValue);
      const normalized = toKubernetesName(labelValue);
      if (normalized) {
        result.add(normalized);
      }
    }
    return result;
  }, [otherNamespaces]);

  // Check if project name already exists (using normalized form to match existing entries)
  const projectNameExists = projectName.length > 0 && existingProjectNames.has(projectId);
  const namespaceToProjectMap = useMemo(() => {
    const map = new Map<string, string>();
    otherNamespaces.forEach(ns => {
      const projectId = ns.metadata?.labels?.[PROJECT_ID_LABEL];
      if (projectId) {
        map.set(ns.metadata.name, projectId);
      }
    });
    return map;
  }, [otherNamespaces]);

  const isNamespaceAlreadyAssigned = effectiveNamespace
    ? namespaceToProjectMap.has(effectiveNamespace)
    : false;

  // Placeholders for namespaces the user cannot get have unknown labels, so labelling one
  // could silently move it out of the project it already belongs to.
  const unverifiedNamespaceNames = useMemo(
    () =>
      new Set(
        (namespaces ?? []).filter(ns => isUnverifiedNamespace(ns)).map(ns => ns.metadata.name)
      ),
    [namespaces]
  );
  const isNamespaceUnverified = unverifiedNamespaceNames.has(effectiveNamespace);
  // Every selected cluster must have listed its namespaces successfully and completely: a
  // namespace missing from the list may already carry this project ID, and labelling another
  // namespace would then silently join that project instead of creating a new one. A cluster
  // still waiting for namespace discovery is not queried yet, and browser-stored clusters that
  // could not be loaded are not known at all.
  const areStatelessClustersUnavailable = useStatelessClustersUnavailable();
  const namespaceLookupState =
    unverifiedNamespaceNames.size > 0 || areStatelessClustersUnavailable
      ? 'failed'
      : queriedClusters.length < selectedClusters.length
      ? 'pending'
      : getNamespaceLookupState(namespaceList);
  const isProjectNameUnverifiable = namespaceLookupState === 'failed';

  const isReadyToCreate =
    selectedClusters.length &&
    (selectedNamespace || typedNamespace) &&
    projectName &&
    projectId !== '' &&
    effectiveNamespace !== '' &&
    !projectNameExists &&
    !isNamespaceAlreadyAssigned &&
    !isNamespaceUnverified &&
    namespaceLookupState === 'complete';

  useEffect(() => {
    if (selectedNamespace && namespaceToProjectMap.has(selectedNamespace)) {
      setSelectedNamespace(undefined);
    }
  }, [selectedNamespace, namespaceToProjectMap]);

  /**
   * Creates or updates namespaces for the project
   */
  const handleCreate = async () => {
    if (!isReadyToCreate || isCreating) return;

    const attempt = beginWrites(projectName);
    if (attempt.isNewDefinition) {
      dispatchCreateProjectEvent({
        project: {
          id: projectName,
          namespaces: effectiveNamespace ? [effectiveNamespace] : [],
          clusters: selectedClusters,
        },
        status: EventStatus.CONFIRMED,
      });
    }

    setIsCreating(true);
    setError(undefined);
    try {
      const existingNamespaces =
        namespaces?.filter(it => it.metadata.name === effectiveNamespace) ?? [];
      const clustersWithExistingNamespace = existingNamespaces.map(it => it.cluster);
      // Create new namespace in all selected clusters that don't already have it, except where
      // an earlier attempt created it and the list has not reported it yet
      const clustersWithoutNamespace = selectedClusters.filter(
        it => !clustersWithExistingNamespace.includes(it) && !wasWritten(it, projectName)
      );
      // Namespaces that already carry the label, e.g. from an earlier attempt, are done
      const namespacesToPatch: Namespace[] = [];
      for (const it of existingNamespaces) {
        if (it.metadata.labels?.[PROJECT_ID_LABEL] === projectName) {
          attempt.markWritten(it.cluster);
        } else {
          namespacesToPatch.push(it);
        }
      }

      if (namespacesToPatch.length > 0) {
        // Update all existing namespaces with the same name across selected clusters
        const results = await Promise.allSettled(
          namespacesToPatch.map(namespace =>
            namespace
              .patch({
                metadata: {
                  labels: {
                    [PROJECT_ID_LABEL]: projectName,
                  },
                },
              })
              .then(() => attempt.markWritten(namespace.cluster))
          )
        );
        const failed = results.find(it => it.status === 'rejected');
        if (failed) throw failed.reason;
      }

      for (const cluster of clustersWithoutNamespace) {
        const namespace = {
          kind: 'Namespace',
          apiVersion: 'v1',
          metadata: {
            name: effectiveNamespace,
            labels: {
              [PROJECT_ID_LABEL]: projectName,
            },
          } as any,
        } as KubeObjectInterface;
        // Create only: a namespace this dialog did not list may exist with labels it cannot
        // see, and replacing it (as apply does on a conflict) would drop them.
        await Namespace.apiEndpoint.post(namespace, {}, cluster);
        attempt.markWritten(cluster);
      }

      history.push(createRouteURL('projectDetails', { name: projectName }));
    } catch (e: any) {
      setError(e);
    } finally {
      attempt.end();
      setIsCreating(false);
    }
  };

  return (
    <>
      <DialogTitle sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
        <Icon icon="mdi:folder-add" />
        {t('Create new project')}
      </DialogTitle>
      <DialogContent
        sx={{
          p: 3,
          minWidth: '25rem',
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
          minHeight: '20rem',
        }}
      >
        <Typography variant="body2" color="text.secondary" sx={{ maxWidth: '25rem' }}>
          <Trans>
            To create a new project pick which clusters you want to include and then select existing
            or create a new namespace
          </Trans>
        </Typography>
        <TextField
          label={t('translation|Project Name')}
          value={projectName}
          onChange={event => {
            const inputValue = event.target.value.toLowerCase();
            setProjectName(inputValue);
          }}
          onBlur={event => {
            // Convert to Kubernetes name when user finishes typing (loses focus)
            const converted = toKubernetesName(event.target.value);
            setProjectName(converted);
          }}
          onKeyDown={event => {
            // Convert spaces to dashes immediately when space is pressed
            if (event.key === ' ') {
              event.preventDefault();
              const target = event.target as HTMLInputElement;
              const start = target.selectionStart || 0;
              const end = target.selectionEnd || 0;
              const currentValue = projectName;
              const newValue = currentValue.substring(0, start) + '-' + currentValue.substring(end);
              setProjectName(newValue);
              // Set cursor position after the inserted dash
              setTimeout(() => {
                target.setSelectionRange(start + 1, start + 1);
              }, 0);
            }
          }}
          error={projectNameExists || isProjectNameUnverifiable}
          helperText={
            projectNameExists
              ? t('A project with this name already exists')
              : isProjectNameUnverifiable
              ? t(
                  "Not every namespace could be read, so the project name can't be checked for duplicates"
                )
              : t('translation|Enter a name for your new project.')
          }
          autoComplete="off"
          fullWidth
          disabled={isCreating}
        />
        <Autocomplete
          fullWidth
          multiple
          options={clusters.map(it => it.name)}
          value={selectedClusters}
          onChange={async (e, newValue) => {
            setSelectedClusters(newValue);
            await Promise.all(newValue.map(clusterName => connectCluster(clusterName)));
          }}
          renderInput={params => (
            <TextField
              {...params}
              label={t('Clusters')}
              variant="outlined"
              size="small"
              helperText={t('Select one or more clusters for this project')}
            />
          )}
          noOptionsText={t('No available clusters')}
          disabled={clusters.length === 0 || isCreating}
        />
        <Autocomplete
          fullWidth
          freeSolo
          options={uniq(namespaces?.map(it => it.metadata.name)) ?? []}
          value={selectedNamespace}
          onChange={(event, newValue) => {
            // Free text confirmed with Enter arrives as typed: keep a valid name as it is and
            // normalise the rest, so the selection is what gets created
            setSelectedNamespace(newValue ? toNamespaceName(newValue) || undefined : undefined);
          }}
          onInputChange={(e, v, reason) => {
            setTypedNamespace(v);
            // Typing over a picked option replaces it: what is created is what the user sees
            if (reason !== 'reset' && v !== selectedNamespace) {
              setSelectedNamespace(undefined);
            }
          }}
          getOptionDisabled={option =>
            namespaceToProjectMap.has(option) || unverifiedNamespaceNames.has(option)
          }
          disabled={isCreating}
          renderInput={params => (
            <TextField
              {...params}
              label={t('Namespace')}
              placeholder={t('Type or select a namespace')}
              error={isNamespaceUnverified}
              helperText={
                isNamespaceUnverified
                  ? t(
                      "You don't have permission to check whether this namespace already belongs to a project"
                    )
                  : t('Select existing or type to create a new namespace')
              }
              variant="outlined"
              size="small"
            />
          )}
          noOptionsText={t('No available namespaces - you can type a custom name')}
        />
        {error && (
          <Alert severity="error" sx={{ maxWidth: '25rem' }}>
            {error?.message}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button variant="contained" color="secondary" onClick={onBack}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          variant="contained"
          onClick={handleCreate}
          disabled={isCreating || !isReadyToCreate}
        >
          {isCreating ? <Trans>Creating</Trans> : <Trans>Create</Trans>}
        </Button>
      </DialogActions>
    </>
  );
}

/**
 * A dialog for creating a new project.
 * It provides several options for creating a project, such as from a namespace,
 * auto-detection, from YAML, or a custom project.
 */
export function NewProjectPopup({ open, onClose }: { open: boolean; onClose: () => void }) {
  const history = useHistory();
  const theme = useTheme();
  const { t } = useTranslation();
  const customCreateProject = Object.values(
    useTypedSelector(state => state.projects.customCreateProject)
  );
  const customNewProject = customCreateProject.find(
    it => it.id === DefaultCreateProject.NEW_PROJECT
  );
  const customProjectFromYaml = customCreateProject.find(
    it => it.id === DefaultCreateProject.FROM_YAML
  );
  const additionalCreateProjects = customCreateProject.filter(
    it => it.id !== DefaultCreateProject.NEW_PROJECT && it.id !== DefaultCreateProject.FROM_YAML
  );

  const [projectStep, setProjectStep] = useState<string | undefined>();
  const selectedCustomProject = customCreateProject.find(it => it.id === projectStep);

  const handleBack = useCallback(() => {
    setProjectStep(undefined);
  }, []);

  // Keep track of buttons
  let index = 0;

  return (
    <Dialog open={open} maxWidth={false} onClose={onClose}>
      {projectStep === undefined && (
        <>
          <DialogTitle component="h1" sx={{ display: 'flex' }}>
            {t('Create a Project')}
          </DialogTitle>
          <DialogContent sx={{ maxWidth: '540px' }}>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
              <Trans>
                Project is a collection of Kubernetes resources. You can use projects to organize
                your resources, for example, by environment, team, or application.
              </Trans>
            </Typography>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {customNewProject ? (
                <ProjectTypeButton
                  index={index++}
                  icon={
                    typeof customNewProject.icon === 'string' ? (
                      <Icon
                        icon={customNewProject.icon}
                        width="100%"
                        height="100%"
                        color={theme.palette.text.secondary}
                      />
                    ) : (
                      <customNewProject.icon />
                    )
                  }
                  title={customNewProject.name}
                  description={customNewProject.description}
                  onClick={() => setProjectStep(customNewProject.id)}
                />
              ) : (
                <ProjectTypeButton
                  index={index++}
                  icon={
                    <Icon
                      icon="mdi:folder-add"
                      width="100%"
                      height="100%"
                      color={theme.palette.text.secondary}
                    />
                  }
                  title={<Trans>New Project</Trans>}
                  description={<Trans>Create a new project</Trans>}
                  onClick={() => setProjectStep(DefaultCreateProject.NEW_PROJECT)}
                />
              )}

              {customProjectFromYaml ? (
                <ProjectTypeButton
                  index={index++}
                  icon={
                    typeof customProjectFromYaml.icon === 'string' ? (
                      <Icon
                        icon={customProjectFromYaml.icon}
                        width="100%"
                        height="100%"
                        color={theme.palette.text.secondary}
                      />
                    ) : (
                      <customProjectFromYaml.icon />
                    )
                  }
                  title={customProjectFromYaml.name}
                  description={customProjectFromYaml.description}
                  onClick={() => setProjectStep(customProjectFromYaml.id)}
                />
              ) : (
                <ProjectTypeButton
                  index={index++}
                  icon={
                    <Icon
                      icon="mdi:file-document-add"
                      width="100%"
                      height="100%"
                      color={theme.palette.text.secondary}
                    />
                  }
                  title={<Trans>New Project from YAML</Trans>}
                  description={<Trans>Deploy a new application from YAML</Trans>}
                  onClick={() => {
                    onClose();
                    history.push(createRouteURL('projectCreateYaml'));
                  }}
                />
              )}

              {additionalCreateProjects.map(it => (
                <ProjectTypeButton
                  key={it.id}
                  index={index++}
                  icon={
                    typeof it.icon === 'string' ? (
                      <Icon
                        icon={it.icon}
                        width="100%"
                        height="100%"
                        color={theme.palette.text.secondary}
                      />
                    ) : (
                      <it.icon />
                    )
                  }
                  title={it.name}
                  description={it.description}
                  onClick={() => setProjectStep(it.id)}
                />
              ))}
            </Box>
          </DialogContent>
          <DialogActions>
            <Button variant="contained" color="secondary" onClick={onClose}>
              {t('Cancel')}
            </Button>
          </DialogActions>
        </>
      )}
      {projectStep === DefaultCreateProject.NEW_PROJECT && !selectedCustomProject && (
        <ProjectFromExistingNamespace onBack={handleBack} />
      )}
      {selectedCustomProject && <selectedCustomProject.component onBack={handleBack} />}
    </Dialog>
  );
}
