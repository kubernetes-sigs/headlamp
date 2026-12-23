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

import i18next, { createInstance, i18n, TFunction, TOptions } from 'i18next';
import { useEffect, useRef, useState } from 'react';
import { useTranslation as useReactI18nTranslation } from 'react-i18next';
import { getAppUrl } from '../helpers/getAppUrl';
import type { PluginPackageHeadlampConfig } from './pluginsSlice';

export interface PluginTranslations {
  [locale: string]: {
    [key: string]: string;
  };
}

export interface PluginI18nInfo {
  name: string;
  translations: PluginTranslations;
}

export interface UseTranslationResult {
  /** Translation function */
  t: TFunction;
  /** i18next instance for the plugin */
  i18n: i18n | null;
  /** Whether translations are ready */
  ready: boolean;
}

export interface PluginPackageInfo {
  name: string;
  headlamp?: PluginPackageHeadlampConfig;
  [key: string]: unknown;
}

/** Plugin-specific i18next instances, keyed by package name. */
const pluginI18nInstances: { [pluginName: string]: i18n } = Object.create(null);
/** Plugin resource directories, keyed by package name. */
const pluginPaths: { [pluginName: string]: string } = Object.create(null);
/** Locales each plugin declares, keyed by package name. */
const pluginSupportedLocales: { [pluginName: string]: string[] } = Object.create(null);

/**
 * Other names plugins use for the app's Chinese locales. Listed rather than
 * inferred, so that `pt`, `pt-BR` and `pt-PT` stay distinct.
 */
const pluginLocaleAliases: { [appLocale: string]: string } = {
  zh: 'zh-Hans',
  'zh-TW': 'zh-Hant',
};

/**
 * In-flight locale loads, keyed by `${pluginName}:${locale}`. Sharing these
 * promises avoids duplicate requests from callers reacting to one switch.
 */
const pendingLocaleLoads: { [key: string]: Promise<void> } = Object.create(null);

/**
 * In-flight instance creation, keyed by package name. Sharing initialization
 * prevents hooks and non-hook callers from creating duplicate instances.
 */
const pendingInstanceInits: { [pluginName: string]: Promise<i18n> } = Object.create(null);

/**
 * Shared instance that interpolates placeholders when a plugin has no
 * translation resources.
 */
let keyFallbackInstance: i18n | null = null;

/** Most recently requested resolved language, keyed by package name. */
const latestRequestedLanguage: { [pluginName: string]: string } = Object.create(null);
/** Serialized locale lookup chain for the latest request, keyed by package name. */
const latestRequestedLanguageChain: { [pluginName: string]: string } = Object.create(null);
/** Monotonic request version for each plugin, keyed by package name. */
const languageRequestVersions: { [pluginName: string]: number } = Object.create(null);
/** Callbacks waiting for a newer request for each plugin. */
const languageRequestWaiters: { [pluginName: string]: Set<() => void> } = Object.create(null);

/**
 * Find the name a plugin declares for an app locale, preferring an exact match.
 *
 * @param declared The locales the plugin declares.
 * @param locale The app locale.
 * @returns The plugin's name for the locale, or undefined when it has none.
 */
function findDeclaredLocale(declared: string[] | undefined, locale: string): string | undefined {
  return [locale, pluginLocaleAliases[locale]].find(name => declared?.includes(name));
}

/**
 * Load a plugin's translations from beside its package.json.
 *
 * @param pluginPath The plugin's resource directory.
 * @param locale The locale whose `translation.json` should be loaded.
 * @returns The translation map, or an empty map when the file is unavailable.
 */
async function loadPluginTranslations(
  pluginPath: string,
  locale: string
): Promise<Record<string, string>> {
  try {
    const response = await fetch(`${getAppUrl()}${pluginPath}/locales/${locale}/translation.json`);
    if (response.ok) {
      return await response.json();
    }
  } catch (error) {
    // Translation file doesn't exist for this locale
  }

  return {};
}

/**
 * Lazily load a single locale's translations into an existing plugin instance.
 * Used when the active language changes, so a locale is only fetched the first
 * time it is actually needed instead of all locales being fetched up front
 * (see #4854).
 *
 * @param instance The plugin's i18next instance.
 * @param pluginName The plugin package name and translation namespace.
 * @param pluginPath The plugin's resource directory.
 * @param declared The locales declared by the plugin at `pluginPath`.
 * @param locale The locale to load.
 * @returns A promise that resolves after the resource bundle is available.
 */
async function ensurePluginLocaleLoaded(
  instance: i18n,
  pluginName: string,
  pluginPath: string,
  declared: string[],
  locale: string
): Promise<void> {
  if (instance.hasResourceBundle(locale, pluginName)) {
    return;
  }

  // Share one request between everything that wants this locale. Both the
  // `languageChanged` listener and every mounted `useTranslation` hook react to
  // the same switch, and a bundle only appears once the fetch resolves, so
  // without this a plugin used by many components refetches it once per caller.
  const key = `${pluginName}:${locale}`;
  if (!pendingLocaleLoads[key]) {
    pendingLocaleLoads[key] = (async () => {
      const translations = await loadPluginTranslations(
        pluginPath,
        findDeclaredLocale(declared, locale) ?? locale
      );
      // Register the bundle even when it is empty. It records that the locale
      // has been attempted, so `hasResourceBundle` short-circuits any later
      // switch back to it; otherwise a plugin whose file is missing gets
      // re-probed - another 404 - every time the user returns to that language
      // (#4854). Missing keys still fall through to the `en` fallback.
      instance.addResourceBundle(locale, pluginName, translations);
    })().finally(() => {
      delete pendingLocaleLoads[key];
    });
  }

  await pendingLocaleLoads[key];
}

/**
 * Load the target locale if needed and switch a plugin instance to it, ignoring
 * the result if a newer language change has been requested in the meantime.
 *
 * @param instance The plugin's i18next instance.
 * @param pluginName The plugin package name and translation namespace.
 * @param language The requested language.
 * @param loadFallbacks Whether to wait for all fallback locale bundles.
 * @returns Whether this request was applied before a newer request superseded it.
 */
async function applyPluginLanguage(
  instance: i18n,
  pluginName: string,
  language: string,
  loadFallbacks = false
): Promise<boolean> {
  const resolvedLanguage = resolvePluginLanguage(language);
  const languageChain = getAppLanguageChain(resolvedLanguage);
  const requestIdentity = languageChain.join('|');
  if (
    latestRequestedLanguage[pluginName] !== resolvedLanguage ||
    latestRequestedLanguageChain[pluginName] !== requestIdentity
  ) {
    latestRequestedLanguage[pluginName] = resolvedLanguage;
    latestRequestedLanguageChain[pluginName] = requestIdentity;
    languageRequestVersions[pluginName] = (languageRequestVersions[pluginName] ?? 0) + 1;
    for (const resolve of languageRequestWaiters[pluginName] ?? []) {
      resolve();
    }
  }

  const pluginPath = pluginPaths[pluginName];
  const declared = pluginSupportedLocales[pluginName];
  if (pluginPath) {
    const localesToLoad = languageChain.filter(locale => findDeclaredLocale(declared, locale));
    // Start target and fallback fetches together so multi-locale loads pay one
    // round trip. Non-fallback callers still await only the active locale (and
    // any legacy raw language distinct from the resolved locale).
    const loadsToAwait = localesToLoad.flatMap((locale, index) => {
      const load = ensurePluginLocaleLoaded(instance, pluginName, pluginPath, declared, locale);
      return index === 0 ||
        loadFallbacks ||
        (locale === i18next.language && locale !== resolvedLanguage)
        ? [load]
        : [];
    });
    await Promise.all(loadsToAwait);
  }

  if (
    latestRequestedLanguage[pluginName] !== resolvedLanguage ||
    latestRequestedLanguageChain[pluginName] !== requestIdentity
  ) {
    return false;
  }

  instance.options.fallbackLng = languageChain.slice(1);
  await instance.changeLanguage(resolvedLanguage);
  return true;
}

/**
 * Resolve an app language event to the language i18next actually selected.
 *
 * @param language The language reported by the app's `languageChanged` event.
 * @returns The resolved app language, retaining non-app callers' input unchanged.
 */
function resolvePluginLanguage(language: string): string {
  if (language === i18next.language && i18next.resolvedLanguage) {
    return i18next.resolvedLanguage;
  }

  return language;
}

/**
 * Read Headlamp's current resolved language.
 *
 * @returns The resolved app language, or English when none is configured.
 */
function getAppLanguage(): string {
  return i18next.resolvedLanguage || i18next.language || 'en';
}

/**
 * Build the app's locale lookup order for plugin resources and fallbacks.
 *
 * @param language The resolved language to place first.
 * @returns Unique target, fallback and English locales in lookup order.
 */
function getAppLanguageChain(language: string): string[] {
  return [
    language,
    ...(i18next.resolvedLanguage === language && i18next.language ? [i18next.language] : []),
    ...(i18next.languages?.[0] === language ? i18next.languages : []),
    'en',
  ].filter((locale, index, locales) => locale && locales.indexOf(locale) === index);
}

/**
 * Check whether a plugin instance has the current language and required fallbacks.
 *
 * @param instance The plugin's i18next instance.
 * @param pluginName The plugin package name used to scope state.
 * @param language The resolved app language being checked.
 * @param requireFallbacks Whether every declared fallback bundle is required.
 * @returns Whether the instance is ready to translate in the requested chain.
 */
function hasCurrentPluginLanguage(
  instance: i18n,
  pluginName: string,
  language: string,
  requireFallbacks = true
): boolean {
  const supportedLocales = pluginSupportedLocales[pluginName] ?? [];
  return (
    instance.language === language &&
    (requireFallbacks ? getAppLanguageChain(language) : [language])
      .filter(locale => findDeclaredLocale(supportedLocales, locale))
      .every(locale => instance.hasResourceBundle(locale, pluginName))
  );
}

/**
 * Synchronize a plugin instance to the latest target language.
 *
 * Retries when a concurrent request supersedes the language being applied.
 *
 * @param instance The plugin's i18next instance.
 * @param pluginName The plugin package name and translation namespace.
 * @param getTargetLanguage Reads the currently desired language.
 * @param requireFallbacks Whether synchronization must load every fallback bundle.
 * @returns A promise that resolves once the latest target language is applied.
 */
async function syncPluginLanguage(
  instance: i18n,
  pluginName: string,
  getTargetLanguage: () => string = getAppLanguage,
  requireFallbacks = false
): Promise<void> {
  for (;;) {
    const language = getTargetLanguage();
    if (hasCurrentPluginLanguage(instance, pluginName, language, requireFallbacks)) {
      return;
    }

    const apply = applyPluginLanguage(instance, pluginName, language, requireFallbacks);
    const requestVersion = languageRequestVersions[pluginName];
    const nextRequest = waitForLanguageRequest(pluginName, requestVersion);
    let outcome: 'applied' | 'superseded' | 'stale';
    try {
      outcome = await Promise.race([
        apply.then<'applied' | 'stale'>(result => (result ? 'applied' : 'stale')),
        nextRequest.promise.then<'superseded'>(() => 'superseded'),
      ]);
    } finally {
      nextRequest.cancel();
    }

    if (outcome === 'applied' && getTargetLanguage() === language) {
      return;
    }
  }
}

/**
 * Wait for a plugin language request newer than the given version.
 *
 * @param pluginName The plugin package name whose requests should be observed.
 * @param version The request version after which the waiter should resolve.
 * @returns An object whose `promise` resolves on a newer request and whose
 * `cancel` callback removes the waiter when it is no longer needed.
 */
function waitForLanguageRequest(pluginName: string, version: number) {
  let resolveRequest: () => void = () => {};
  const promise = new Promise<void>(resolve => {
    resolveRequest = resolve;
  });
  const waiters = (languageRequestWaiters[pluginName] ??= new Set());

  if ((languageRequestVersions[pluginName] ?? 0) === version) {
    waiters.add(resolveRequest);
  } else {
    resolveRequest();
  }

  return {
    promise,
    cancel: () => waiters.delete(resolveRequest),
  };
}

/**
 * Create or return a plugin's shared i18next instance.
 *
 * @param pluginName The plugin package name and translation namespace.
 * @returns The shared instance, which may still be initializing.
 */
async function getPluginI18nInstance(pluginName: string): Promise<i18n> {
  if (pluginI18nInstances[pluginName]) {
    return pluginI18nInstances[pluginName];
  }

  if (Object.hasOwn(pendingInstanceInits, pluginName)) {
    return pendingInstanceInits[pluginName];
  }

  pendingInstanceInits[pluginName] = createPluginI18nInstance(pluginName).finally(() => {
    delete pendingInstanceInits[pluginName];
  });

  return pendingInstanceInits[pluginName];
}

/**
 * Create and initialize a plugin-specific i18next instance.
 *
 * @param pluginName The plugin package name and translation namespace.
 * @returns The initialized instance, synchronized to Headlamp's language.
 */
async function createPluginI18nInstance(pluginName: string): Promise<i18n> {
  const instance = createInstance();

  const initialization = instance.init({
    lng: 'en',
    // Only use the explicit chain Headlamp supplies. i18next otherwise expands
    // `pt-PT` to `pt`, which can resurrect a legacy bundle after the app removes it.
    load: 'currentOnly',
    fallbackLng: getAppLanguageChain(getAppLanguage()).slice(1),
    defaultNS: pluginName,
    ns: [pluginName],
    resources: {},
    interpolation: {
      escapeValue: false,
    },
    // Disable debug warnings for plugins that don't explicitly support English
    // This prevents warnings about missing English translations when plugins
    // may already have English strings as their default content
    debug: false,
    // Always return the key if no translation is found, which works well
    // for plugins that already have English strings as their keys/content
    returnEmptyString: false,
    // Don't save missing keys to avoid console noise
    saveMissing: false,
  });

  // Publish before locale I/O so later callers can join/supersede the current
  // request instead of waiting for stale initialization to finish.
  pluginI18nInstances[pluginName] = instance;
  await initialization;
  await syncPluginLanguage(instance, pluginName).catch(error => {
    console.error(`Failed to change language for plugin ${pluginName}:`, error);
  });

  return instance;
}

/**
 * Register translations for a plugin programmatically
 * @deprecated This function is deprecated. Use automatic translation file detection instead.
 * Just place translation files in locales/{language}/translation.json and use useTranslation().
 */
export function registerPluginTranslations(pluginName: string, translations: PluginTranslations) {
  console.warn(
    `registerPluginTranslations is deprecated. Plugin ${pluginName} should use automatic translation loading instead.`
  );

  const instance = createInstance();
  const namespace = pluginName;

  instance.init({
    lng: i18next.resolvedLanguage || i18next.language || 'en',
    fallbackLng: 'en',
    defaultNS: namespace,
    ns: [namespace],
    resources: Object.keys(translations).reduce((acc, locale) => {
      acc[locale] = {
        [namespace]: translations[locale],
      };
      return acc;
    }, {} as Record<string, Record<string, Record<string, string>>>),
    interpolation: {
      escapeValue: false,
    },
    debug: false,
    returnEmptyString: false,
    saveMissing: false,
  });

  pluginI18nInstances[pluginName] = instance;
}

/**
 * Hook to use translations in a plugin.
 *
 * @param pluginNameParam Plugin name, normally injected by the build system.
 * @returns The translation function, plugin i18next instance and readiness state.
 */
export function useTranslation(pluginNameParam?: string): UseTranslationResult {
  const [initialized, setInitialized] = useState(false);
  const [instance, setInstance] = useState<i18n | null>(null);
  // Bumped whenever the plugin instance finishes changing language, to re-render
  // consumers with the newly loaded translations.
  const [, setLanguageVersion] = useState(0);
  const [pluginName] = useState(() => {
    if (pluginNameParam) {
      return pluginNameParam;
    }

    // If no plugin name is provided, it means the build system transformation didn't work
    console.error(
      'useTranslation: No plugin name provided. This usually means the build system transformation failed.'
    );
    return null;
  });
  const { i18n: mainI18n } = useReactI18nTranslation();
  // Keep the instance, not a language snapshot: initialization can still be
  // synchronizing after unmount, when this effect no longer runs.
  const mainI18nRef = useRef(mainI18n);

  useEffect(() => {
    mainI18nRef.current = mainI18n;
  }, [mainI18n]);

  // Initialize plugin translations when plugin name is available
  useEffect(() => {
    async function initializeTranslations() {
      if (!pluginName) {
        console.error('useTranslation: No plugin name available. Plugin i18n will not work.');
        setInitialized(true);
        return;
      }

      try {
        const currentPluginName = pluginName;

        // Try to resolve the plugin path. Use the module-level pluginPaths mapping.
        let pluginPath = pluginPaths[currentPluginName];

        // As a last resort, try deriving a path from the package name by
        // stripping the scope (if any) to match common directory setups.
        if (!pluginPath && currentPluginName) {
          const unscoped = currentPluginName.includes('/')
            ? currentPluginName.split('/').slice(-1)[0]
            : currentPluginName;
          // Common plugin path shape is "/plugins/<name>"
          const derived = `/plugins/${unscoped}`;
          // We don't have a server filesystem check here; try to use the
          // derived path optimistically. It will fail later when fetching
          // translations, but gives us a chance to proceed.
          pluginPath = derived;
        }

        if (!pluginPath) {
          console.warn(
            `No plugin path found for ${currentPluginName}. i18n initialization skipped.`
          );
          setInitialized(true);
          return;
        }

        // Only initialize an i18n instance for plugins that explicitly declare
        // their supported locales via `headlamp.i18n` in package.json. Plugins
        // without a declaration have no translation files, so probing for them
        // produces a flood of 404s (see #4854). For those, leave `instance` null
        // so `t()` falls back to returning the original string keys.
        const supportedLocales = pluginSupportedLocales[currentPluginName];
        if (!supportedLocales?.length) {
          setInitialized(true);
          return;
        }

        const pluginInstance = await getPluginI18nInstance(currentPluginName);
        await syncPluginLanguage(
          pluginInstance,
          currentPluginName,
          () => mainI18nRef.current?.resolvedLanguage || mainI18nRef.current?.language || 'en',
          true
        );
        setInstance(pluginInstance);
        setInitialized(true);
      } catch (error) {
        console.error(`Failed to initialize translations for plugin ${pluginName}:`, error);
        setInitialized(true); // Complete initialization even on error to prevent hanging
      }
    }

    initializeTranslations();
  }, [pluginName]);

  // Re-render once the plugin instance has actually switched language. This hook
  // only subscribes to the main i18n instance, and that re-render happens while
  // the plugin's locale is still being fetched - without this the component would
  // keep showing the previous language's text until some unrelated render.
  useEffect(() => {
    if (!instance) {
      return;
    }

    const handleLanguageChanged = () => setLanguageVersion(version => version + 1);
    instance.on('languageChanged', handleLanguageChanged);

    return () => {
      instance.off('languageChanged', handleLanguageChanged);
    };
  }, [instance]);

  // Sync language changes from main i18n, loading the target locale on demand.
  useEffect(() => {
    const targetLanguage = mainI18n?.resolvedLanguage || mainI18n?.language;
    if (!instance || !pluginName || !targetLanguage) {
      return;
    }

    syncPluginLanguage(
      instance,
      pluginName,
      () => mainI18n?.resolvedLanguage || mainI18n?.language || 'en',
      true
    )
      .catch(error => {
        console.error(`Failed to change language for plugin ${pluginName}:`, error);
      })
      .finally(() => setLanguageVersion(version => version + 1));
  }, [mainI18n?.resolvedLanguage, mainI18n?.language, instance, pluginName]);

  const targetLanguage = mainI18n?.resolvedLanguage || mainI18n?.language;
  const ready =
    initialized &&
    (!instance ||
      !targetLanguage ||
      hasCurrentPluginLanguage(instance, pluginName ?? '', targetLanguage, true));

  // Translation function
  const t = (key: string, options?: TOptions) => {
    // Avoid flashing the raw key in the UI before plugin translations are ready.
    // While the plugin i18n instance is initializing (ready === false)
    // return an empty string to avoid briefly showing the key.
    if (!ready) {
      return '';
    }

    // If initialization completed but we don't have an instance (for
    // example the plugin has no translations or initialization failed),
    // return the original key so the UI still shows a reasonable value.
    if (!instance || !pluginName) {
      return key;
    }

    return instance.t(key, options);
  };

  return {
    t: t as TFunction,
    i18n: instance,
    ready,
  };
}

/**
 * Get the shared i18next instance used for key/interpolation fallbacks.
 *
 * @returns A synchronous i18next instance with no translation resources.
 */
function getKeyFallbackInstance(): i18n {
  if (!keyFallbackInstance) {
    keyFallbackInstance = createInstance();
    keyFallbackInstance.init({
      lng: 'en',
      resources: {},
      interpolation: {
        escapeValue: false,
      },
      // Treat the whole key as text, so ':' and '.' in a sentence are kept.
      nsSeparator: false,
      keySeparator: false,
      returnEmptyString: false,
      saveMissing: false,
    });
  }

  return keyFallbackInstance;
}

/**
 * Get a plugin's translation function outside React, for code such as
 * commands, notifications and callbacks that can't call `useTranslation`.
 *
 * Resolves once the plugin's translations for Headlamp's current language
 * have loaded. The returned function follows later language changes, so it can
 * be kept and reused. When the plugin declares no locales, or its translations
 * failed to load, it returns the key with `{{placeholders}}` filled in.
 *
 * Call it when the text is needed rather than while the plugin is loading:
 * plugin translations are set up after the plugins have run.
 *
 * @param pluginName The plugin's package name, as in its package.json.
 * @returns A translation function that follows the plugin instance's language.
 *
 * @example
 * ```ts
 * import { getPluginTranslation } from '@kinvolk/headlamp-plugin/lib';
 *
 * async function notifyDone(name: string) {
 *   const t = await getPluginTranslation('my-plugin');
 *   console.log(t('Finished {{name}}', { name }));
 * }
 * ```
 */
export async function getPluginTranslation(pluginName: string): Promise<TFunction> {
  const pluginPath = pluginPaths[pluginName];
  const supportedLocales = pluginSupportedLocales[pluginName];

  if (pluginPath && supportedLocales?.length) {
    try {
      const instance = await getPluginI18nInstance(pluginName);
      await syncPluginLanguage(instance, pluginName, getAppLanguage, true);
    } catch (error) {
      console.error(`Failed to initialize translations for plugin ${pluginName}:`, error);
    }
  }

  // Forward every argument, so all of i18next's `t` overloads keep working.
  const t = (...args: unknown[]) => {
    const instance = pluginI18nInstances[pluginName] ?? getKeyFallbackInstance();
    return (instance.t as unknown as (...tArgs: unknown[]) => string)(...args);
  };

  return t as unknown as TFunction;
}

/**
 * Get all registered plugin translations info
 */
export function getPluginTranslationsInfo(): PluginI18nInfo[] {
  return [];
}

/**
 * Change language for all plugin instances, loading locales on demand (#4854).
 *
 * @param language The newly requested language.
 * @returns A promise that resolves after every plugin switch has settled.
 */
export async function changePluginLanguage(language: string): Promise<void> {
  await Promise.all(
    Object.keys(pluginI18nInstances).map(pluginName =>
      // Kept per-plugin so one failing plugin cannot reject the whole batch, and
      // so the fire-and-forget call in the `languageChanged` listener can never
      // surface as an unhandled rejection.
      applyPluginLanguage(pluginI18nInstances[pluginName], pluginName, language).catch(error => {
        console.error(`Failed to change language for plugin ${pluginName}:`, error);
      })
    )
  );
}

/**
 * Check if a locale is supported by a plugin
 */
export function isLocaleSupported(pluginName: string, locale: string): boolean {
  const supportedLocales = pluginSupportedLocales[pluginName];
  return Array.isArray(supportedLocales) && supportedLocales.includes(locale);
}

/**
 * Get the list of supported locales for a plugin
 */
export function getSupportedLocales(pluginName: string): string[] {
  return pluginSupportedLocales[pluginName] || [];
}

/**
 * Initialize a plugin's i18n state from its package.json configuration.
 *
 * @param pluginName The plugin package name.
 * @param packageInfo The plugin's package metadata.
 * @param pluginPath The plugin's resource directory.
 * @returns A promise that resolves after enabled translations are initialized.
 */
export async function initializePluginI18n(
  pluginName: string,
  packageInfo: PluginPackageInfo,
  pluginPath: string
) {
  // Store the plugin path for later use by useTranslation hook
  pluginPaths[pluginName] = pluginPath;

  // Detect duplicate pluginPath mappings: if another plugin name already
  // points to the same path, warn because translations may be loaded from
  // the wrong folder and cause cross-plugin leaks.
  const duplicates = Object.keys(pluginPaths).filter(
    name => name !== pluginName && pluginPaths[name] === pluginPath
  );
  if (duplicates.length > 0) {
    console.warn(
      `Plugin path collision: ${pluginName} and ${duplicates.join(
        ', '
      )} map to the same path ${pluginPath}`
    );
  }

  // Check if plugin has i18n enabled in package.json (array of supported locales)
  const i18nConfig = packageInfo.headlamp?.i18n;
  let supportedLocales: string[] = [];
  let i18nEnabled = false;

  if (Array.isArray(i18nConfig)) {
    // Array of supported locales
    supportedLocales = i18nConfig;
    i18nEnabled = supportedLocales.length > 0;
  }

  if (i18nEnabled) {
    // Store supported locales for later use
    pluginSupportedLocales[pluginName] = supportedLocales;
    console.debug(
      `Initializing i18n for plugin ${pluginName} (supported locales: ${supportedLocales.join(
        ', '
      )})`
    );
    try {
      await getPluginI18nInstance(pluginName);
    } catch (error) {
      console.error(`Failed to initialize i18n for plugin ${pluginName}:`, error);
    }
  } else {
    console.debug(`Plugin ${pluginName} does not have i18n enabled in package.json`);
  }
}
