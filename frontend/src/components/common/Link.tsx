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

import MuiLink from '@mui/material/Link';
import { useQueryClient } from '@tanstack/react-query';
import { parsePath } from 'history';
import React, { useEffect, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { formatClusterPathParam, getCluster, getSelectedClusters } from '../../lib/cluster';
import { kubeObjectQueryKey, useEndpoints } from '../../lib/k8s/api/v2/hooks';
import type { KubeObject } from '../../lib/k8s/KubeObject';
import type { RouteURLProps } from '../../lib/router/createRouteURL';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { useTypedSelector } from '../../redux/hooks';
import { Activity } from '../activity/Activity';
import { canRenderDetails } from '../resourceMap/details/supportedKinds';
import { KubeIcon } from '../resourceMap/kubeIcon/KubeIcon';
import { LightTooltip } from './Tooltip';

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

export interface LinkBaseProps {
  /** The tooltip to display on hover. If true, the tooltip will be the link's text. */
  tooltip?: string | boolean;
}

export interface LinkProps extends LinkBaseProps {
  /** A key in the default routes object (given by router.tsx's getDefaultRoutes). */
  routeName: string;
  /** An object with corresponding params for the pattern to use. */
  params?: RouteURLProps;
  /** Query parameters as a string or object. Objects are converted via URLSearchParams. */
  search?: string | Record<string, string>;
  /** Cluster name of the resource. Set this parameter to not override selected clusters param */
  activeCluster?: string;
  /** State to persist to the location. */
  state?: {
    [prop: string]: any;
  };
}

export interface LinkObjectProps extends LinkBaseProps {
  kubeObject?: KubeObject | null;
  [prop: string]: any;
}

interface KubeObjectLinkProps {
  children?: React.ReactNode;
  kubeObject: KubeObject;
  /** if onClick callback is provided navigation is disabled */
  onClick?: (e?: any) => void;
  [prop: string]: any;
}

const KubeObjectLink = React.forwardRef<HTMLAnchorElement, KubeObjectLinkProps>((props, ref) => {
  const { kubeObject, onClick, ...otherProps } = props;

  const client = useQueryClient();
  const { namespace, name } = kubeObject.metadata;
  const { endpoint } = useEndpoints(kubeObject._class().apiEndpoint.apiInfo, kubeObject.cluster);

  return (
    <MuiLink
      ref={ref}
      onClick={e => {
        const key = kubeObjectQueryKey({
          cluster: kubeObject.cluster,
          endpoint,
          namespace,
          name,
        });
        // prepopulate the query cache with existing object
        if (kubeObject._class().kind !== 'Secret' || !('dataCount' in kubeObject.jsonData)) {
          client.setQueryData(key, kubeObject);
        }
        // and invalidate it (mark as stale)
        // so that the latest version will be downloaded in the background
        client.invalidateQueries({ queryKey: key });

        if (onClick) {
          e.preventDefault();
          onClick(e);
        }
      }}
      component={RouterLink}
      to={parsePath(kubeObject.getDetailsLink())}
      {...otherProps}
    >
      {props.children || kubeObject.getName()}
    </MuiLink>
  );
});

interface PureLinkProps extends LinkBaseProps {
  children?: React.ReactNode;
  kubeObject?: KubeObject | null;
  /** if onClick callback is provided navigation is disabled */
  onClick?: (e?: any) => void;
  [prop: string]: any;
}

const PureLink = React.forwardRef<HTMLAnchorElement, PureLinkProps>((props, ref) => {
  if (props.kubeObject) {
    const { kubeObject, ...otherProps } = props;
    return <KubeObjectLink ref={ref} kubeObject={kubeObject} {...otherProps} />;
  }
  const {
    routeName,
    params = {},
    search,
    state,
    // eslint-disable-next-line no-unused-vars -- make sure not to pass it to the link
    kubeObject,
    activeCluster,
    ...otherProps
  } = props as LinkObjectProps;

  const settingsRoute =
    routeName === 'settingsCluster' || routeName === 'settingsClusterHomeContext';
  const explicitSettingsCluster = params.cluster ?? activeCluster;
  const finalParams = activeCluster
    ? {
        ...params,
        cluster: settingsRoute ? explicitSettingsCluster : undefined,
        clusterPathParam: formatClusterPathParam(getSelectedClusters(), activeCluster),
      }
    : params;

  const searchString = typeof search === 'object' ? new URLSearchParams(search).toString() : search;
  const destination = parsePath(createRouteURL(routeName, finalParams));
  const mergedSearch =
    destination.search && searchString ? new URLSearchParams(destination.search) : undefined;
  if (mergedSearch) {
    const supplied = new URLSearchParams(searchString);
    for (const key of new Set(supplied.keys())) {
      if (key !== 'c' || !settingsRoute || explicitSettingsCluster === undefined) {
        mergedSearch.delete(key);
        supplied.getAll(key).forEach(value => mergedSearch.append(key, value));
      }
    }
  }
  const settingsSearch =
    settingsRoute && explicitSettingsCluster !== undefined
      ? new URLSearchParams(mergedSearch ?? searchString ?? destination.search)
      : undefined;
  if (settingsSearch) settingsSearch.set('c', explicitSettingsCluster);

  return (
    <MuiLink
      ref={ref}
      component={RouterLink}
      to={{
        ...destination,
        search: settingsSearch
          ? `?${settingsSearch}`
          : mergedSearch
          ? `?${mergedSearch}`
          : searchString || destination.search,
        state,
      }}
      {...otherProps}
      onClick={e => {
        if (otherProps.onClick) {
          e.preventDefault();
          otherProps.onClick(e);
        }
      }}
    >
      {props.children}
    </MuiLink>
  );
});

export default function Link(props: React.PropsWithChildren<LinkProps | LinkObjectProps>) {
  const drawerEnabled = useTypedSelector(state => state?.drawerMode?.isDetailDrawerEnabled);
  const drawerLocation = useTypedSelector(
    state => state?.drawerMode?.detailsDrawerLocation ?? 'split-right'
  );

  const { tooltip, ...propsRest } = props as LinkObjectProps;

  const kind = 'kubeObject' in props ? props.kubeObject?._class().kind : props?.routeName;
  const cluster =
    'kubeObject' in props && props.kubeObject?.cluster
      ? props.kubeObject?.cluster
      : props.activeCluster ?? getCluster() ?? '';

  // When a class overrides detailsRoute (e.g. a plugin's custom resource class),
  // the drawer's kindComponentMap won't have the right component for it,
  // so we skip the drawer and let normal link navigation handle it.
  const hasCustomDetailsRoute =
    'kubeObject' in props &&
    props.kubeObject &&
    props.kubeObject._class().detailsRoute !== props.kubeObject._class().kind;

  const openDrawer =
    drawerEnabled && !hasCustomDetailsRoute && canRenderDetails(kind)
      ? () => {
          // Object information can be provided throught kubeObject or route parameters
          const name = 'kubeObject' in props ? props.kubeObject?.getName() : props.params?.name;
          const namespace =
            'kubeObject' in props ? props.kubeObject?.getNamespace() : props.params?.namespace;

          const selectedResource =
            kind === 'customresource'
              ? {
                  // Custom resource links don't follow the same convention
                  // so we need to create a different object
                  kind,
                  metadata: {
                    name: props.params?.crName,
                    namespace,
                  },
                  cluster,
                  customResourceDefinition: props.params?.crd,
                }
              : { kind, metadata: { name, namespace }, cluster };

          Activity.launch({
            // Resources with the same name can live in other namespaces, and all custom
            // resources share one kind, so both are part of the drawer id.
            id: [
              'details',
              selectedResource.kind,
              selectedResource.customResourceDefinition,
              selectedResource.cluster,
              selectedResource.metadata.namespace,
              selectedResource.metadata.name,
            ].join('/'),
            kind: 'details',
            title: selectedResource.kind + ' ' + selectedResource.metadata.name,
            hideTitleInHeader: true,
            location: drawerLocation,
            cluster: selectedResource.cluster,
            temporary: true,
            content: (
              <KubeObjectDetailsLoader
                resource={{
                  kind: selectedResource.kind,
                  metadata: {
                    name: selectedResource.metadata.name,
                    namespace: selectedResource.metadata.namespace,
                  },
                  cluster: selectedResource.cluster,
                }}
                customResourceDefinition={selectedResource.customResourceDefinition}
              />
            ),
            icon: <KubeIcon kind={selectedResource.kind} width="100%" height="100%" />,
          });
        }
      : undefined;

  const handleClick = openDrawer
    ? (e: any) => {
        openDrawer();
        propsRest.onClick?.(e);
      }
    : propsRest.onClick;

  const link = <PureLink {...propsRest} onClick={handleClick} />;

  if (tooltip) {
    let tooltipText = '';
    if (typeof tooltip === 'string') {
      tooltipText = tooltip;
    } else if ((props as LinkObjectProps).kubeObject) {
      tooltipText = (props as LinkObjectProps).kubeObject?.getName() ?? '';
    } else if (typeof props.children === 'string') {
      tooltipText = props.children;
    }

    if (!!tooltipText) {
      return (
        <LightTooltip title={tooltipText} interactive>
          {link}
        </LightTooltip>
      );
    }
  }

  return link;
}
