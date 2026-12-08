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

import { Icon, InlineIcon } from '@iconify/react';
import Button from '@mui/material/Button';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { getCluster } from '../../lib/cluster';
import { useSelectedClusters } from '../../lib/k8s';
import { KubeObjectClass } from '../../lib/k8s/cluster';
import { registerIdentityQueryClient } from '../../lib/queryClient';
import { Activity } from '../activity/Activity';
import ActionButton from '../common/ActionButton';
import { AuthVisible } from '../common/Resource';
import { EditorDialog } from '../common/Resource';
import { parseEditorObject, RESOURCE_DEFINITIONS, ResourceType } from './Resource/CreateButton';

/** Props for {@link CreateResourceButton}. */
export interface CreateResourceButtonProps {
  resourceClass: KubeObjectClass;
  resourceName?: string;
  /** The cluster to create the resource in. Defaults to the first selected cluster. */
  cluster?: string;
  /**
   * Optional namespaces to check create authorization against for namespaced
   * resources. When omitted or empty, authorization is checked cluster-wide.
   * When multiple namespaces are given, the button is shown if creation is
   * allowed in any of them.
   */
  namespaces?: string[];
  /**
   * Visual style. `'icon'` (default) renders a compact icon-only action
   * button suitable for toolbars; `'labeled'` renders a text+icon MUI Button
   * suitable for empty-state CTAs.
   */
  variant?: 'icon' | 'labeled';
}

/** Inner component rendered inside the Activity panel. Holds shared state so the
 *  form can update the editor YAML in-place without relaunching the activity. */
function CreateResourceActivityContent(props: {
  resourceClass: KubeObjectClass;
  name: string;
  cluster?: string;
  onClose: () => void;
}) {
  const { resourceClass, name, cluster, onClose } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  const initialItem = React.useMemo(() => resourceClass.getBaseObject(), [resourceClass]);
  const [item, setItem] = React.useState<any>(initialItem);
  const [formResource, setFormResource] = React.useState<Record<string, any>>(initialItem);
  const [errorMessage, setErrorMessage] = React.useState('');

  const [formValid, setFormValid] = React.useState(false);

  const handleFormChange = (newItem: Record<string, any>) => {
    setFormResource(newItem);
    setItem(newItem);
  };

  const handleEditorChanged = (newValue: string) => {
    setErrorMessage('');
    const parsed = parseEditorObject(newValue);
    if (parsed !== null) {
      setFormResource(parsed);
    }
  };

  const FormComponent =
    resourceClass.kind in RESOURCE_DEFINITIONS
      ? RESOURCE_DEFINITIONS[resourceClass.kind as ResourceType].form
      : undefined;

  return (
    <EditorDialog
      noDialog
      item={item}
      open
      setOpen={() => {}}
      onClose={onClose}
      cluster={cluster}
      saveLabel={t('translation|Apply')}
      errorMessage={errorMessage}
      onEditorChanged={handleEditorChanged}
      treatItemChangesAsEdits
      title={t('translation|Create {{ name }}', { name })}
      aria-label={t('translation|Create {{ name }}', { name })}
      formInvalid={FormComponent ? !formValid : false}
      formContent={
        FormComponent ? (
          <FormComponent
            resource={formResource}
            onChange={handleFormChange}
            onValidChange={setFormValid}
          />
        ) : undefined
      }
    />
  );
}

function MultiNamespaceCreateAuthGate(props: {
  resourceClass: KubeObjectClass;
  namespaces: string[];
  cluster?: string;
  children: React.ReactNode;
}) {
  const { resourceClass, namespaces, cluster, children } = props;
  const queryClient = useQueryClient();
  const authCluster = cluster ?? getCluster();

  React.useEffect(() => registerIdentityQueryClient(queryClient), [queryClient]);

  const results = useQueries({
    queries: namespaces.map(namespace => ({
      queryKey: [
        'authVisible',
        undefined,
        resourceClass.apiName,
        resourceClass.apiVersion,
        'create',
        undefined,
        namespace,
        undefined,
        authCluster,
      ],
      queryFn: () =>
        resourceClass.getAuthorization('create', { namespace }, authCluster ?? undefined),
    })),
  });

  if (!results.some(result => result.data?.status?.allowed === true)) {
    return null;
  }

  return <>{children}</>;
}

/** Action button that opens an Activity panel with an EditorDialog for
 *  creating a Kubernetes resource. Shows a form tab when the resource kind
 *  has a matching entry in {@link RESOURCE_DEFINITIONS}. */
export function CreateResourceButton(props: CreateResourceButtonProps) {
  const { resourceClass, resourceName, cluster, namespaces, variant = 'icon' } = props;
  const { t } = useTranslation(['glossary', 'translation']);
  const clusters = useSelectedClusters();
  const targetCluster = cluster ?? clusters[0];
  const uniqueNamespaces = React.useMemo(
    () =>
      resourceClass.isNamespaced && namespaces
        ? Array.from(new Set(namespaces.filter(Boolean)))
        : [],
    [resourceClass.isNamespaced, namespaces]
  );

  const name = resourceName ?? resourceClass.kind;
  const activityId = 'create-resource-' + resourceClass.apiName;
  const label = t('translation|Create {{ name }}', { name });

  const openActivity = () => {
    Activity.launch({
      id: activityId,
      title: label,
      location: 'full',
      cluster: targetCluster,
      icon: <Icon icon="mdi:plus-circle" />,
      content: (
        <CreateResourceActivityContent
          resourceClass={resourceClass}
          name={name}
          cluster={cluster}
          onClose={() => Activity.close(activityId)}
        />
      ),
    });
  };

  const button =
    variant === 'labeled' ? (
      <Button
        onClick={openActivity}
        color="primary"
        variant="outlined"
        startIcon={<InlineIcon icon="mdi:plus-circle" />}
      >
        {label}
      </Button>
    ) : (
      <ActionButton
        color="primary"
        description={label}
        icon={'mdi:plus-circle'}
        onClick={openActivity}
      />
    );

  if (uniqueNamespaces.length > 1) {
    return (
      <MultiNamespaceCreateAuthGate
        resourceClass={resourceClass}
        namespaces={uniqueNamespaces}
        cluster={cluster}
      >
        {button}
      </MultiNamespaceCreateAuthGate>
    );
  }

  return (
    <AuthVisible
      item={resourceClass}
      authVerb="create"
      cluster={cluster}
      namespace={uniqueNamespaces[0]}
    >
      {button}
    </AuthVisible>
  );
}
