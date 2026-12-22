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

import type { FitAddon as FitAddonClass } from '@xterm/addon-fit';
import type { SearchAddon as SearchAddonClass } from '@xterm/addon-search';
import type { Terminal as XTerminalClass } from '@xterm/xterm';

export interface XtermCoreModules {
  Terminal: typeof XTerminalClass;
  FitAddon: typeof FitAddonClass;
}

export interface XtermWithSearchModules extends XtermCoreModules {
  SearchAddon: typeof SearchAddonClass;
}

let cachedCore: XtermCoreModules | null = null;
let corePromise: Promise<XtermCoreModules> | null = null;
let cachedSearch: typeof SearchAddonClass | null = null;
let searchPromise: Promise<typeof SearchAddonClass> | null = null;

export function getLoadedXtermCore(): XtermCoreModules | null {
  return cachedCore;
}

export function loadXtermCore(): Promise<XtermCoreModules> {
  if (cachedCore) {
    return Promise.resolve(cachedCore);
  }
  if (!corePromise) {
    corePromise = Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/xterm/css/xterm.css'),
    ]).then(
      ([{ Terminal }, { FitAddon }]) => {
        cachedCore = { Terminal, FitAddon };
        return cachedCore;
      },
      err => {
        corePromise = null;
        throw err;
      }
    );
  }
  return corePromise;
}

export function getLoadedXtermWithSearch(): XtermWithSearchModules | null {
  if (!cachedCore || !cachedSearch) {
    return null;
  }
  return { ...cachedCore, SearchAddon: cachedSearch };
}

export function loadXtermWithSearch(): Promise<XtermWithSearchModules> {
  const loaded = getLoadedXtermWithSearch();
  if (loaded) {
    return Promise.resolve(loaded);
  }
  if (!searchPromise) {
    searchPromise = import('@xterm/addon-search').then(
      ({ SearchAddon }) => {
        cachedSearch = SearchAddon;
        return SearchAddon;
      },
      err => {
        searchPromise = null;
        throw err;
      }
    );
  }
  return Promise.all([loadXtermCore(), searchPromise]).then(([core, SearchAddon]) => ({
    ...core,
    SearchAddon,
  }));
}
