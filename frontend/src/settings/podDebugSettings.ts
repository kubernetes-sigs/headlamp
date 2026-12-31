/*
 * Copyright 2026 The Kubernetes Authors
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

import type { AdminSettingsState } from './adminSettingsSlice';
import { hasConfiguredClusterSettingsSources } from './fetchClusterSettings';
import { isSettingClusterDefined } from './settingsResolution';

const POD_DEBUG_SETTING_PATHS = [
  'clusters.*.podDebugTerminal.isEnabled',
  'clusters.*.podDebugTerminal.debugImage',
];

export function arePodDebugSettingsReady(admin: AdminSettingsState, cluster: string): boolean {
  return (
    admin.defaults !== null &&
    (admin.clusterSettingsReady[cluster] === true ||
      !hasConfiguredClusterSettingsSources(admin.sources, cluster) ||
      !POD_DEBUG_SETTING_PATHS.some(path => isSettingClusterDefined(admin, path, cluster)))
  );
}
