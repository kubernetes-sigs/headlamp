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

import React, { PropsWithChildren, ReactElement, ReactNode } from 'react';
import { KubeObject, KubeObjectClass } from '../../../lib/k8s/KubeObject';
import { BackLinkProps } from '../BackLink';
import { CreateResourceButton } from '../CreateResourceButton';
import SectionBox from '../SectionBox';
import SectionFilterHeader, { SectionFilterHeaderProps } from '../SectionFilterHeader';
import { EmptyStateActions } from './EmptyStateActions';
import ResourceTable, { ResourceTableProps } from './ResourceTable';

export interface ResourceListViewProps<Item extends KubeObject>
  extends PropsWithChildren<Omit<ResourceTableProps<Item>, 'data' | 'noNamespaceFilter'>> {
  title: ReactNode;
  //** The location to go back to. If provided as an empty string, the browser's history will be used. If not provided (default)), then no back button is used. */
  backLink?: BackLinkProps['to'] | boolean;
  headerProps?: Omit<SectionFilterHeaderProps, 'title'>;
  data: Item[] | null;
}

export interface ResourceListViewWithResourceClassProps<ItemClass extends KubeObjectClass>
  extends PropsWithChildren<
    Omit<ResourceTableProps<InstanceType<ItemClass>>, 'data' | 'noNamespaceFilter'>
  > {
  title: ReactNode;
  //** The location to go back to. If provided as an empty string, the browser's history will be used. If not provided (default)), then no back button is used. */
  backLink?: BackLinkProps['to'] | boolean;
  headerProps?: Omit<SectionFilterHeaderProps, 'title'>;
  resourceClass: ItemClass;
  /**
   * The clusters to list from. Defaults to every selected cluster; a resource
   * served by only some of them passes the subset that serves it, so the others
   * are not queried. An empty list queries no cluster and shows an empty table.
   * The create action targets the first of them, and is left out when there is none.
   */
  clusters?: string[];
  /** How often to refetch the list, in milliseconds. Disables watching when set. */
  refetchInterval?: number;
}

export default function ResourceListView<ItemClass extends KubeObjectClass>(
  props: ResourceListViewWithResourceClassProps<ItemClass>
): ReactElement;
export default function ResourceListView<Item extends KubeObject<any>>(
  props: ResourceListViewProps<Item>
): ReactElement;
export default function ResourceListView(
  props: ResourceListViewProps<any> | ResourceListViewWithResourceClassProps<any>
) {
  const { title, children, backLink, headerProps, ...tableProps } = props;
  const withNamespaceFilter = 'resourceClass' in props && props.resourceClass?.isNamespaced;
  const resourceClass = (props as ResourceListViewWithResourceClassProps<any>)
    .resourceClass as KubeObjectClass;
  const clusters = (props as ResourceListViewWithResourceClassProps<any>).clusters;
  const createActions =
    resourceClass && clusters?.length !== 0
      ? [<CreateResourceButton resourceClass={resourceClass} cluster={clusters?.[0]} />]
      : undefined;

  // A headerProps object with the noNamespaceFilter key present (even set to undefined,
  // as several renderers like Pod/Job do via `{ noNamespaceFilter, ...}` with an
  // undefined local variable) is an explicit override, matching how {...headerProps}
  // used to win over the derived header prop. Otherwise fall back to the resourceClass
  // signal, matching the header's previous default.
  const hasNoNamespaceFilterOverride =
    headerProps !== undefined &&
    Object.prototype.hasOwnProperty.call(headerProps, 'noNamespaceFilter');
  const noNamespaceFilter = hasNoNamespaceFilterOverride
    ? headerProps?.noNamespaceFilter === true
    : !withNamespaceFilter;

  // Default the empty-state actions to Refresh on top-level resource list
  // views. Create is left to the header, which already offers it right above
  // the table (or leaves it out on purpose), so it is not repeated here.
  //
  // Top-level lists are identified by a `resourceClass` prop or, for lists that
  // fetch their own items and pass `data` (Pods, Jobs, Secrets...), by the
  // Create button they put in the header. Other lists, such as the ones embedded
  // in Details pages, get no default but can pass `emptyActions` explicitly.
  // Passing `emptyActions={null}` opts out of the default.
  const hasHeaderCreateButton = !!headerProps?.titleSideActions?.some(
    action => React.isValidElement(action) && action.type === CreateResourceButton
  );
  const emptyActions =
    tableProps.emptyActions === undefined && (resourceClass || hasHeaderCreateButton) ? (
      <EmptyStateActions />
    ) : (
      tableProps.emptyActions
    );

  return (
    <SectionBox
      backLink={backLink}
      title={
        typeof title === 'string' ? (
          <SectionFilterHeader
            title={title}
            titleSideActions={headerProps?.titleSideActions || createActions}
            {...headerProps}
            noNamespaceFilter={noNamespaceFilter}
          />
        ) : (
          title
        )
      }
    >
      <ResourceTable
        {...tableProps}
        emptyActions={emptyActions}
        noNamespaceFilter={noNamespaceFilter}
        enableRowActions={tableProps.enableRowActions ?? true}
        enableRowSelection={tableProps.enableRowSelection ?? true}
      />
      {children}
    </SectionBox>
  );
}
