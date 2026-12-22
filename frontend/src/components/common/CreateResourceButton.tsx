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
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useSelectedClusters } from '../../lib/k8s';
import { KubeObjectClass } from '../../lib/k8s/cluster';
import { SelectedClustersContext } from '../../lib/k8s/SelectedClustersContext';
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
    // Form fields such as the namespace picker use the selected clusters for their lists.
    // The provider is rendered here and not in the activity content, because the store
    // freezes that content and React needs to write to the context object.
    <SelectedClustersContext.Provider value={cluster ? [cluster] : undefined}>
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
    </SelectedClustersContext.Provider>
  );
}

/** Action button that opens an Activity panel with an EditorDialog for
 *  creating a Kubernetes resource. Shows a form tab when the resource kind
 *  has a matching entry in {@link RESOURCE_DEFINITIONS}. */
export function CreateResourceButton(props: CreateResourceButtonProps) {
  const { resourceClass, resourceName, cluster, variant = 'icon' } = props;
  const { t } = useTranslation(['glossary', 'translation']);
  const clusters = useSelectedClusters();
  const targetCluster = cluster ?? clusters[0];

  const name = resourceName ?? resourceClass.kind;
  // Reopening an activity restores its draft, so keep one per resource and cluster.
  const activityId = `create-resource-${resourceClass.apiName}:${targetCluster ?? ''}`;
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
          cluster={targetCluster}
          onClose={() => Activity.close(activityId)}
        />
      ),
    });
  };

  return (
    <AuthVisible item={resourceClass} authVerb="create" cluster={targetCluster}>
      {variant === 'labeled' ? (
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
      )}
    </AuthVisible>
  );
}
