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
import Button from '@mui/material/Button';
import Divider from '@mui/material/Divider';
import ListItemText from '@mui/material/ListItemText';
import ListSubheader from '@mui/material/ListSubheader';
import MenuItem from '@mui/material/MenuItem';
import MenuList from '@mui/material/MenuList';
import Popover from '@mui/material/Popover';
import { useTheme } from '@mui/material/styles';
import TextField from '@mui/material/TextField';
import useMediaQuery from '@mui/material/useMediaQuery';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useHistory } from 'react-router-dom';
import { getClusterAppearanceFromMeta } from '../../helpers/clusterAppearance';
import {
  ClusterLabel,
  getClusterDisplayName,
  getClusterSearchText,
} from '../../helpers/clusterPresentation';
import { isElectron } from '../../helpers/isElectron';
import { getRecentClusters, setRecentCluster } from '../../helpers/recentClusters';
import { useClusterPresentation } from '../../helpers/useClusterPresentation';
import { formatClusterPathParam } from '../../lib/cluster';
import { useClustersConf, useSelectedClusters } from '../../lib/k8s';
import { Cluster } from '../../lib/k8s/cluster';
import { createRouteURL, generateClusterPath } from '../../lib/router/createRouteURL';
import { getClusterPrefixedPath } from '../../lib/util';
import ClusterBadge from '../Sidebar/ClusterBadge';

function ClusterListItem(props: {
  cluster: Cluster;
  /** Name and source summary to show for the cluster. */
  label: ClusterLabel;
  onClick: () => void;
  selected?: boolean;
}) {
  const { cluster, label, selected, onClick } = props;
  const { t } = useTranslation();
  const appearance = getClusterAppearanceFromMeta(cluster?.name || '');

  return (
    <MenuItem
      selected={selected}
      aria-selected={!!cluster.isCurrent}
      key={`recent_cluster_${cluster.name}`}
      onClick={onClick}
      id={cluster.name}
      role="option"
      sx={theme => ({
        borderRadius: theme.shape.borderRadius + 'px',
      })}
    >
      <ClusterBadge
        name={label.name}
        secondary={label.secondary}
        icon={appearance.icon}
        accentColor={appearance.accentColor}
      />
      {!!cluster.isCurrent && (
        <ListItemText
          secondary={t('Current', { context: 'cluster' })}
          sx={{ marginLeft: 'auto', paddingLeft: 2 }}
        />
      )}
    </MenuItem>
  );
}

export interface ChooserPopupPros {
  /** The element to which the popup will be anchored. */
  anchor: HTMLElement | null;
  /** Callback to be called when the popup is closed. */
  onClose?: (() => void) | null;
}

/** A popup that allows the user to choose a cluster.
 * @param anchor The element to which the popup will be anchored.
 * @param onClose Callback to be called when the popup is closed.
 */
function ClusterChooserPopup(props: ChooserPopupPros) {
  const { t } = useTranslation(['translation']);
  const { anchor, onClose, ...otherProps } = props;
  const [filter, setFilter] = React.useState('');
  const clusters = useClustersConf();
  const { sources, getLabel } = useClusterPresentation();
  const history = useHistory();
  const theme = useTheme();
  const isSmallScreen = useMediaQuery(theme.breakpoints.down('sm'));
  const [activeDescendantIndex, setActiveDescendantIndex] = React.useState<number>(-1);

  const focusedRef = React.useCallback((node: HTMLElement) => {
    if (node !== null) {
      node.focus();
    }
  }, []);
  const selectedClusters = useSelectedClusters();

  function handleClose() {
    setFilter('');

    if (!!onClose) {
      onClose();
    }
  }

  const [recentClusters, clustersToShow] = React.useMemo(() => {
    let allClusters = Object.values(clusters || {});
    if (filter !== '') {
      allClusters = allClusters.filter(cluster =>
        [getClusterSearchText(cluster, sources), getLabel(cluster).text]
          .join(' ')
          .toLowerCase()
          .includes(filter.toLowerCase())
      );
    }

    const recentClustersNames = !!filter ? [] : getRecentClusters();

    const clustersToShow: Cluster[] = [];
    const recentClusters: Cluster[] = [];

    allClusters.forEach(c => {
      const cluster = { ...c };
      if (selectedClusters.includes(c.name)) {
        cluster.isCurrent = true;
      }

      if (recentClustersNames.includes(c.name)) {
        recentClusters.push(cluster);
      } else {
        clustersToShow.push(cluster);
      }
    });

    recentClusters.sort((a, b) => {
      if (a.isCurrent) {
        return -1;
      } else if (b.isCurrent) {
        return 1;
      }

      return recentClustersNames.indexOf(a.name) - recentClustersNames.indexOf(b.name);
    });

    clustersToShow.sort((a, b) => {
      if (a.isCurrent) {
        return -1;
      } else if (b.isCurrent) {
        return 1;
      }

      return getClusterDisplayName(a).localeCompare(getClusterDisplayName(b));
    });

    return [recentClusters, clustersToShow];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clusters, selectedClusters.join(','), filter, sources, getLabel]);

  React.useEffect(() => {
    setActiveDescendantIndex(-1);
  }, [filter]);

  function selectCluster(cluster: Cluster) {
    handleClose();

    // In a multi-cluster view every selected cluster is current, so picking one of them
    // still has to switch to it alone.
    const isOnlyCurrentCluster =
      selectedClusters.length === 1 && selectedClusters[0] === cluster.name;
    if (!isOnlyCurrentCluster) {
      setRecentCluster(cluster);
      history.push({
        pathname: generateClusterPath(
          getClusterPrefixedPath(),
          formatClusterPathParam([cluster.name])
        ),
      });
    }
  }

  const activeDescendantProp = React.useMemo(() => {
    const cluster = getActiveDescendantCluster();

    if (!cluster) {
      return {};
    }

    return {
      'aria-activedescendant': cluster.name,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDescendantIndex]);

  function getActiveDescendantCluster() {
    const allClusters = [...recentClusters, ...clustersToShow];
    if (activeDescendantIndex === -1 || activeDescendantIndex >= allClusters.length) {
      return null;
    }

    return allClusters[activeDescendantIndex];
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    switch (e.key) {
      case 'ArrowUp': {
        setActiveDescendantIndex(idx => {
          const total = recentClusters.length + clustersToShow.length;
          if (total === 0) {
            return -1;
          }

          if (idx <= 0) {
            return total - 1;
          }

          return (idx - 1 + total) % total;
        });
        break;
      }
      case 'ArrowDown': {
        setActiveDescendantIndex(idx => {
          const total = recentClusters.length + clustersToShow.length;
          if (total === 0) {
            return -1;
          }

          return (idx + 1) % total;
        });
        break;
      }
      case 'Enter': {
        const cluster = getActiveDescendantCluster();
        if (!!cluster) {
          selectCluster(cluster);
        }
        break;
      }
    }
  }

  if (!anchor) {
    return null;
  }

  return (
    <Popover
      open={!!anchor}
      anchorEl={isSmallScreen ? null : anchor}
      onClose={handleClose}
      anchorOrigin={{
        vertical: 'top',
        horizontal: isSmallScreen ? 'center' : 'left',
      }}
      transformOrigin={{
        vertical: isSmallScreen ? 'center' : 'top',
        horizontal: isSmallScreen ? 'center' : 'left',
      }}
      aria-labelledby="chooser-dialog-title"
      aria-busy={clusters === null}
      sx={{
        marginTop: '-5px',
      }}
      {...otherProps}
    >
      <Box p={2} pb={1}>
        <TextField
          label={t('Choose cluster')}
          id="cluster-chooser-filter"
          placeholder={t('translation|Name')}
          variant="outlined"
          size="small"
          fullWidth
          InputLabelProps={{ shrink: true }}
          onChange={e => setFilter(e.target.value)}
          inputRef={focusedRef}
          onKeyDown={onKeyDown}
          InputProps={{
            'aria-owns': 'cluster-chooser-list',
            'aria-haspopup': 'listbox',
          }}
          {...activeDescendantProp}
        />
        <MenuList
          id="cluster-chooser-list"
          role="listbox"
          // A listbox is an ARIA input field, so it needs its own name: reuse
          // the filter field's label.
          aria-labelledby="cluster-chooser-filter-label"
          tabIndex={0}
          sx={{
            width: '280px',
            minWidth: '280px',
            minHeight: '200px',
            maxHeight: '50vh',
            overflowY: 'auto',
            position: 'relative',
            '& .MuiListItemIcon-root': {
              minWidth: 0,
              paddingRight: theme.spacing(2),
            },
            '& .MuiListItem-gutters': {
              paddingLeft: 0,
            },
          }}
          dense
        >
          {recentClusters.length > 0 && (
            <>
              {
                // We only show the subheader if the recent clusters list is not all the clusters we have.
                clustersToShow.length > 0 && (
                  <ListSubheader
                    disableSticky
                    role="presentation"
                    sx={{
                      paddingLeft: 0,
                      lineHeight: theme.typography.pxToRem(24),
                    }}
                  >
                    {t('Recent clusters')}
                  </ListSubheader>
                )
              }
              {recentClusters.map(cluster => (
                <ClusterListItem
                  key={`recent_cluster_${cluster.name}`}
                  cluster={cluster}
                  label={getLabel(cluster)}
                  onClick={() => selectCluster(cluster)}
                  selected={cluster.name === getActiveDescendantCluster()?.name}
                />
              ))}
            </>
          )}
          {clustersToShow.length > 0 && recentClusters.length > 0 && (
            <Divider role="presentation" />
          )}
          {clustersToShow.map(cluster => (
            <ClusterListItem
              key={`cluster_button_${cluster.name}`}
              cluster={cluster}
              label={getLabel(cluster)}
              onClick={() => selectCluster(cluster)}
              selected={cluster.name === getActiveDescendantCluster()?.name}
            />
          ))}
        </MenuList>
      </Box>
      {isElectron() && (
        <>
          <Button
            sx={theme => ({
              backgroundColor: theme.palette.sidebarBg,
              color:
                theme.palette.mode === 'dark'
                  ? theme.palette.text.primary
                  : theme.palette.primary.contrastText,
              '&:hover': {
                color: theme.palette.text.secondary,
              },
              width: '100%',
              borderTopLeftRadius: 0,
              borderTopRightRadius: 0,
              textTransform: 'none',
            })}
            onClick={() => history.push(createRouteURL('loadKubeConfig'))}
          >
            {t('translation|Add Cluster')}
          </Button>
        </>
      )}
    </Popover>
  );
}

export default ClusterChooserPopup;
