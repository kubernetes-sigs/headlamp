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

import React, { useEffect, useState } from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import { useTypedSelector } from '../../redux/hooks';
import { Activity } from '../activity/Activity';
import { canRenderDetails } from '../resourceMap/details/supportedKinds';
import { KubeIcon } from '../resourceMap/kubeIcon/KubeIcon';

type KubeObjectDetailsProps = {
  resource: {
    kind: string;
    cluster?: string;
    metadata: { name: string; namespace?: string };
  };
  customResourceDefinition?: string;
};

function KubeObjectDetailsLoader(props: KubeObjectDetailsProps) {
  const [Details, setDetails] = useState<React.ElementType<KubeObjectDetailsProps> | null>(null);

  useEffect(() => {
    let mounted = true;

    void import('../resourceMap/details/KubeNodeDetails').then(({ KubeObjectDetails }) => {
      if (mounted) {
        setDetails(() => KubeObjectDetails);
      }
    });

    return () => {
      mounted = false;
    };
  }, []);

  return Details ? <Details {...props} /> : null;
}

type DetailsResource = KubeObjectDetailsProps['resource'] & {
  customResourceDefinition?: string;
};

const detailsParam = 'details';

function activityId({ kind, cluster, metadata, customResourceDefinition }: DetailsResource) {
  return [
    'details',
    kind,
    customResourceDefinition,
    cluster,
    metadata.namespace,
    metadata.name,
  ].join('/');
}

export function focusDetailsDrawer(resource: DetailsResource) {
  Activity.update(activityId(resource), { minimized: false });
}

export function detailsDrawerSearch(search: string, resource?: DetailsResource) {
  const params = new URLSearchParams(search);
  if (resource) {
    params.set(
      detailsParam,
      JSON.stringify([
        resource.kind,
        resource.cluster ?? '',
        resource.metadata.namespace ?? '',
        resource.metadata.name,
        resource.customResourceDefinition ?? '',
      ])
    );
  } else {
    params.delete(detailsParam);
  }
  return params.size ? `?${params}` : '';
}

function readResource(value: string | null): DetailsResource | undefined {
  if (!value) return;
  try {
    const parts: unknown = JSON.parse(value);
    if (
      !Array.isArray(parts) ||
      parts.length !== 5 ||
      !parts.every(part => typeof part === 'string')
    ) {
      return;
    }

    const [kind, cluster, namespace, name, customResourceDefinition] = parts;
    if (
      !name ||
      !canRenderDetails(kind) ||
      (kind === 'customresource' && !customResourceDefinition)
    ) {
      return;
    }
    return {
      kind,
      cluster,
      metadata: { name, namespace: namespace || undefined },
      customResourceDefinition: customResourceDefinition || undefined,
    };
  } catch {
    return;
  }
}

/** Reopens a details drawer from a shared URL and follows browser history. */
export default function DetailsDrawerRoute() {
  const location = useLocation();
  const history = useHistory();
  const drawerEnabled = useTypedSelector(state => state?.drawerMode?.isDetailDrawerEnabled);
  const drawerLocation = useTypedSelector(
    state => state?.drawerMode?.detailsDrawerLocation ?? 'split-right'
  );
  const details = new URLSearchParams(location.search).get(detailsParam);

  useEffect(() => {
    if (!drawerEnabled) return;

    const resource = readResource(details);
    if (!resource) return;

    const { kind, cluster, metadata, customResourceDefinition } = resource;
    const backgroundPath = history.location.pathname;
    const id = activityId(resource);
    Activity.launch({
      id,
      kind: 'details',
      title: `${kind} ${metadata.name}`,
      hideTitleInHeader: true,
      location: drawerLocation,
      cluster,
      temporary: true,
      content: (
        <KubeObjectDetailsLoader
          resource={{ kind, cluster, metadata }}
          customResourceDefinition={customResourceDefinition}
        />
      ),
      icon: <KubeIcon kind={kind} width="100%" height="100%" />,
      onCloseRequest: () => {
        const current = history.location;
        if (new URLSearchParams(current.search).get(detailsParam) === details) {
          history.replace({ ...current, search: detailsDrawerSearch(current.search) });
        }
        Activity.close(id);
      },
    });

    return () => {
      const current = history.location;
      const nextDetails = new URLSearchParams(current.search).get(detailsParam);
      if (current.pathname !== backgroundPath) {
        Activity.update(id, { minimized: true });
      } else if (nextDetails === details || !readResource(nextDetails)) {
        Activity.close(id);
      }
    };
  }, [details, drawerEnabled, drawerLocation, history]);

  return null;
}
