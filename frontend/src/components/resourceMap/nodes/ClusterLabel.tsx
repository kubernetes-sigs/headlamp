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
import Box from '@mui/material/Box';
import { useClusterPresentation } from '../../../helpers/useClusterPresentation';

/**
 * Returns a function that turns a cluster key into the name shown in the cluster chooser.
 * If several clusters share a name, the details that tell them apart are added.
 */
export function useClusterName() {
  const { clusters, getLabel } = useClusterPresentation();

  return (cluster: string) => {
    const { name, text } = getLabel(cluster);
    const isShared = clusters.some(it => it.name !== cluster && getLabel(it).name === name);
    return isShared ? text : name;
  };
}

/** Shows which cluster a node or a group on the Map belongs to. */
export function ClusterLabel({ cluster }: { cluster: string }) {
  const getClusterName = useClusterName();

  return (
    <Box
      component="span"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.5,
        minWidth: 0,
        fontSize: 14,
        opacity: 0.8,
      }}
    >
      <Icon icon="mdi:hexagon-multiple-outline" style={{ flexShrink: 0 }} />
      <Box
        component="span"
        sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      >
        {getClusterName(cluster)}
      </Box>
    </Box>
  );
}
