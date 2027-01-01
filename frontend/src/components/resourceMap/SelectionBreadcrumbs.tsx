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

import Box from '@mui/material/Box';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import { useTranslation } from 'react-i18next';
import { LightTooltip } from '../common/Tooltip';
import { getMainNode } from './graph/graphGrouping';
import { GraphNode } from './graph/graphModel';
import { KubeIcon } from './kubeIcon/KubeIcon';
import { ClusterLabel, useClusterName } from './nodes/ClusterLabel';

/**
 * Find a path in graph from root to the selected node
 */
function findSelectionPath(graph: GraphNode, selectedNodeId?: string) {
  function dfs(node: GraphNode, path: GraphNode[]): GraphNode[] | null {
    path.push(node);

    if (node.id === selectedNodeId) {
      return path;
    }

    if (node.nodes) {
      for (const child of node.nodes) {
        const result = dfs(child, path);
        if (result) {
          return result;
        }
      }
    }

    path.pop();
    return null;
  }

  const result = dfs(graph, []);
  return result || [];
}

export interface SelectionBreadcrumbsProps {
  /** The graph in which to search the selected node */
  graph: GraphNode;
  /** The ID of the selected node */
  selectedNodeId?: string;
  /** Callback when a node is clicked */
  onNodeClick: (id: string) => void;
}

export function SelectionBreadcrumbs({
  graph,
  selectedNodeId,
  onNodeClick,
}: SelectionBreadcrumbsProps) {
  const { t } = useTranslation();
  const getClusterName = useClusterName();
  const path = findSelectionPath(graph, selectedNodeId);

  return (
    <Breadcrumbs maxItems={4}>
      {path.map((it, i) => {
        const getLabel = (node: GraphNode) => {
          if (node.id === 'root') {
            return t('translation|Home');
          }
          if (node.label) {
            return node.label;
          }
          if (node.kubeObject) {
            return node.kubeObject.metadata.name;
          }

          const maybeMainNode = node.nodes ? getMainNode(node.nodes) : undefined;
          if (maybeMainNode) {
            return maybeMainNode.kubeObject?.metadata.name;
          }

          return '';
        };

        const kubeObject = it.kubeObject;
        const apiGroup =
          kubeObject?.jsonData?.apiVersion && kubeObject.jsonData.apiVersion.includes('/')
            ? kubeObject.jsonData.apiVersion.split('/')[0]
            : 'core';
        const icon = kubeObject?.kind ? (
          <KubeIcon kind={kubeObject.kind} apiGroup={apiGroup} width="24px" height="24px" />
        ) : null;

        const subtitle = it.subtitle ?? it?.kubeObject?.kind;
        const subtitleElement = subtitle ? <Box sx={{ opacity: 0.7 }}>{subtitle}</Box> : null;
        const label = getLabel(it);
        const clusterElement = it.cluster ? <ClusterLabel cluster={it.cluster} /> : null;
        // Include the subtitle so the tooltip (and the aria-label the tooltip
        // sets on its child) announces both the subtitle and the label, rather
        // than relabeling the child with the label alone.
        const tooltipTitle = [subtitle, label, it.cluster && getClusterName(it.cluster)]
          .filter(Boolean)
          .join(' ');

        return i === path.length - 1 ? (
          <LightTooltip title={tooltipTitle} key={it.id}>
            <Box
              sx={{
                display: 'flex',
                gap: 0.5,
                maxWidth: it.cluster ? '400px' : '200px',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
              }}
            >
              {icon} {subtitleElement}{' '}
              <Box
                sx={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {label}
              </Box>
              {clusterElement}
            </Box>
          </LightTooltip>
        ) : (
          <LightTooltip title={tooltipTitle} key={it.id}>
            <Link
              onClick={() => onNodeClick(it.id)}
              sx={{
                display: 'flex',
                gap: 0.5,
                textTransform: 'unset',
                maxWidth: it.cluster ? '400px' : '200px',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                cursor: 'pointer',
              }}
            >
              {icon} {subtitleElement}{' '}
              <Box
                sx={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {label}
              </Box>
              {clusterElement}
            </Link>
          </LightTooltip>
        );
      })}
    </Breadcrumbs>
  );
}
