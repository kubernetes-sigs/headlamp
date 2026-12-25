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

import { Theme } from '@mui/material/styles';

declare module '@mui/private-theming' {
  interface DefaultTheme extends Theme {}
}

import { Activity } from './components/activity/Activity';
import * as CommonComponents from './components/common';
import * as ResourceMap from './components/resourceMap';
import type { AppTheme } from './lib/AppTheme';
import * as K8s from './lib/k8s';
import * as ApiProxy from './lib/k8s/apiProxy';
import * as Notification from './lib/notification';
import * as Router from './lib/router';
import * as Utils from './lib/util';
import { Headlamp, Plugin } from './plugin/lib';
import {
  getPluginTranslation,
  getSupportedLocales,
  isLocaleSupported,
  useTranslation,
} from './plugin/pluginI18n';
import { PluginSettingsDetailsProps } from './plugin/pluginsSlice';
import type {
  AppThemeRegistrationOptions,
  CallbackActionOptions,
  HeadlampEvent,
  PluginRunCommand,
  Relation,
} from './plugin/registry';
import Registry, {
  AppLogoProps,
  clusterAction,
  ClusterChooserProps,
  ClusterPreOpenContext,
  ClusterPreOpenHook,
  ConfigStore,
  DefaultAppBarAction,
  DefaultCreateProject,
  DefaultDetailsViewSection,
  DefaultHeadlampEvents,
  DefaultSidebars,
  DetailsViewDefaultHeaderActions,
  DetailsViewSectionProps,
  getHeadlampAPIHeaders,
  PluginManager,
  registerAddClusterProvider,
  registerAppBarAction,
  registerAppLogo,
  registerAppTheme,
  registerClusterChooser,
  registerClusterEmptyState,
  registerClusterProviderDeleteHandler,
  registerClusterProviderDialog,
  registerClusterProviderMenuItem,
  registerClusterProviderPreOpen,
  registerClusterStatus,
  registerCustomCreateProject,
  registerDetailsViewHeaderAction,
  registerDetailsViewHeaderActionsProcessor,
  registerDetailsViewSection,
  registerDetailsViewSectionsProcessor,
  registerGetTokenFunction,
  registerHeadlampEventCallback,
  registerHomeSidebarEntryFilter,
  registerKindIcon,
  registerKubeObjectGlance,
  registerMapSource,
  registerOverviewChartsProcessor,
  registerPluginSettings,
  registerProjectApiResource,
  registerProjectDeleteButton,
  registerProjectDetailsTab,
  registerProjectGrouping,
  registerProjectHeaderAction,
  registerProjectOverviewSection,
  registerResourceActionProvider,
  registerResourceRelationProvider,
  registerResourceTableColumnsProcessor,
  registerRoute,
  registerRouteFilter,
  registerSidebarEntry,
  registerSidebarEntryFilter,
  registerUIPanel,
  runCommand,
} from './plugin/registry';
import type { ClusterDeleteHandler, ClusterEmptyStateProps } from './redux/clusterProviderSlice';
import { PluginSettingsAPI as Settings } from './settings/pluginSettings';
export type { ApiResource } from './plugin/registry';
export type { ResourceAction, ResourceActionProvider } from './plugin/registry';
export type { PluginSettingsValidatedOptions } from './settings/pluginSettings';
export type {
  PluginSettingsSchema,
  PluginSettingsValidationError,
  PluginSettingsValidationResult,
  PluginSettingsValueResult,
  PluginSettingsValidator,
} from './settings/pluginSettingsValidation';

// We export k8s (lowercase) since someone may use it as we do in the Headlamp source code.
export {
  ApiProxy,
  K8s,
  K8s as k8s,
  CommonComponents,
  ResourceMap,
  Utils,
  Router,
  Plugin,
  Registry,
  Headlamp,
  Notification,
  DefaultAppBarAction,
  DefaultCreateProject,
  DefaultDetailsViewSection,
  DefaultHeadlampEvents,
  DetailsViewDefaultHeaderActions,
  getHeadlampAPIHeaders,
  registerAppLogo,
  registerAppBarAction,
  registerClusterChooser,
  registerClusterEmptyState,
  registerDetailsViewHeaderAction,
  registerDetailsViewSection,
  registerDetailsViewSectionsProcessor,
  registerRoute,
  registerRouteFilter,
  registerSidebarEntry,
  registerSidebarEntryFilter,
  registerHomeSidebarEntryFilter,
  registerDetailsViewHeaderActionsProcessor,
  registerGetTokenFunction,
  registerResourceTableColumnsProcessor,
  registerOverviewChartsProcessor,
  registerPluginSettings,
  clusterAction,
  runCommand,
  registerAddClusterProvider,
  registerClusterProviderDeleteHandler,
  registerClusterProviderDialog,
  registerClusterProviderMenuItem,
  registerClusterProviderPreOpen,
  registerHeadlampEventCallback,
  ConfigStore,
  registerKindIcon,
  registerMapSource,
  registerResourceRelationProvider,
  registerResourceActionProvider,
  PluginManager,
  registerUIPanel,
  registerAppTheme,
  registerKubeObjectGlance,
  useTranslation,
  getPluginTranslation,
  isLocaleSupported,
  getSupportedLocales,
  registerCustomCreateProject,
  registerProjectDetailsTab,
  registerProjectGrouping,
  registerProjectOverviewSection,
  registerProjectHeaderAction,
  registerClusterStatus,
  registerProjectApiResource,
  registerProjectDeleteButton,
  Activity,
  Settings,
};

export type {
  AppLogoProps,
  AppTheme,
  AppThemeRegistrationOptions,
  PluginSettingsDetailsProps,
  CallbackActionOptions,
  ClusterChooserProps,
  ClusterDeleteHandler,
  ClusterEmptyStateProps,
  ClusterPreOpenContext,
  ClusterPreOpenHook,
  DetailsViewSectionProps,
  DefaultSidebars,
  HeadlampEvent,
  PluginRunCommand,
  Relation,
};
