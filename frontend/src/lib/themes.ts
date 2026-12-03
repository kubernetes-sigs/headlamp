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

import { green, grey, orange, pink, red } from '@mui/material/colors';
import { createTheme, getContrastRatio, useTheme } from '@mui/material/styles';
import React from 'react';
import { darkTheme, lightTheme } from '../components/App/defaultAppThemes';
import type { AppTheme } from './AppTheme';

export interface HeadlampChartStyles {
  defaultFillColor: string;
  fillColor?: string;
  labelColor: string;
}

export interface HeadlampHeaderStyle {
  normal: {
    fontSize: string;
    fontWeight: string;
  };
  main: {
    fontSize: string;
    fontWeight: string;
  };
  subsection: {
    fontSize: string;
    fontWeight: string;
  };
  label: {
    fontSize: string;
    paddingTop: string;
  };
}

export interface HeadlampTables {
  head: {
    background: string;
    color: string;
    borderColor: string;
    text?: string;
  };
  body: {
    background: string;
  };
  headerText?: string;
}

export interface HeadlampHome {
  status: {
    error: string;
    success: string;
    warning: string;
    unknown: string;
  };
}

export interface HeadlampClusterChooser {
  button: {
    color: string;
    background: string;
    hover: {
      background: string;
    };
  };
}

export interface HeadlampSidebarButtonInLinkArea {
  color: string;
  primary: {
    background: string;
  };
  hover: {
    background: string;
  };
}

export interface HeadlampSquareButton {
  background: string;
}

export interface HeadlampResourceToolTip {
  color: string;
}

export interface HeadlampSidebar {
  background: string;
  color: string;
  selectedBackground: string;
  selectedColor: string;
  actionBackground: string;
}

export interface HeadlampNavbar {
  background: string;
  color: string;
  searchHint: string;
}

/**
 * Color overrides for the xterm.js based terminal/log viewers, surfaced on the
 * MUI palette so plugins can set them inline via `registerAppTheme(...)`.
 *
 * Every field is optional; missing fields are derived from the surrounding
 * MUI palette by `getXtermTheme()`.
 */
export interface HeadlampTerminal {
  background?: string;
  foreground?: string;
  cursor?: string;
  ansi?: {
    black?: string;
    red?: string;
    green?: string;
    yellow?: string;
    blue?: string;
    magenta?: string;
    cyan?: string;
    white?: string;
    brightBlack?: string;
    brightRed?: string;
    brightGreen?: string;
    brightYellow?: string;
    brightBlue?: string;
    brightMagenta?: string;
    brightCyan?: string;
    brightWhite?: string;
  };
}

declare module '@mui/material/styles/createPalette.d' {
  interface Palette {
    success: PaletteColor;
    background: TypeBackground;
    sidebar: HeadlampSidebar;
    navbar: HeadlampNavbar;
    chartStyles: HeadlampChartStyles;
    headerStyle: HeadlampHeaderStyle;
    tables: HeadlampTables;
    home: HeadlampHome;
    clusterChooser: HeadlampClusterChooser;
    sidebarButtonInLinkArea: HeadlampSidebarButtonInLinkArea;
    squareButton: HeadlampSquareButton;
    resourceToolTip: HeadlampResourceToolTip;
    terminal: HeadlampTerminal;
    normalEventBg: string;
    metadataBgColor: string;
    notificationBorderColor: string;
    [propName: string]: any;
  }
  interface PaletteOptions {
    success?: PaletteColorOptions;
    sidebar?: Partial<HeadlampSidebar>;
    navbar?: Partial<HeadlampNavbar>;
    chartStyles?: Partial<HeadlampChartStyles>;
    headerStyle?: Partial<HeadlampHeaderStyle>;
    tables?: Partial<HeadlampTables>;
    home?: Partial<HeadlampHome>;
    clusterChooser?: Partial<HeadlampClusterChooser>;
    sidebarButtonInLinkArea?: Partial<HeadlampSidebarButtonInLinkArea>;
    squareButton?: Partial<HeadlampSquareButton>;
    resourceToolTip?: Partial<HeadlampResourceToolTip>;
    terminal?: HeadlampTerminal;
    normalEventBg?: string;
    metadataBgColor?: string;
    notificationBorderColor?: string;
    [propName: string]: any;
  }

  interface TypeBackground {
    default: string;
    paper: string;
    muted: string;
  }
}

/** Check whether navbar should use light or dark mode based on the background */
export const useNavBarMode = () => {
  const theme = useTheme();

  return getContrastRatio(theme.palette.navbar.background, '#FFF') > 3 ? 'dark' : 'light';
};

/**
 * Creates a Material UI theme from our own simple theme definition
 */
export function createMuiTheme(currentTheme: AppTheme) {
  const commonRules = {
    // @todo: Remove this once we have tested and fixed the theme for the new breakpoints.
    breakpoints: {
      values: {
        xs: 0,
        sm: 600,
        md: 960,
        lg: 1280,
        xl: 1920,
      },
    },
    mixins: {
      toolbar: {
        minHeight: 64,
        '@media (max-width:600px)': {
          minHeight: 60,
        },
      },
    },
    palette: {
      text: {
        primary: currentTheme.text?.primary ?? 'rgba(0, 0, 0, 0.87)',
      },
      primary: {
        main: currentTheme.primary ?? '#0078d4',
      },
      secondary: currentTheme.secondary
        ? {
            main: currentTheme.secondary,
            contrastText: currentTheme.secondaryContrastText ?? '#000',
          }
        : {
            light: pink.A200,
            main: pink.A400,
            dark: pink.A700,
          },
      success: {
        light: '#f8fff0',
        main: green['800'],
        ...green,
      },
      warning: {
        main: 'rgb(196, 69, 0)', // orange
        light: orange['50'],
        ...orange,
      },
      squareButton: {
        background: '#f5f5f5',
      },
      sidebar: {
        background: currentTheme.sidebar?.background ?? '#FFF',
        color: currentTheme.sidebar?.color ?? '#333',
        selectedBackground: currentTheme.sidebar?.selectedBackground ?? '#59636e',
        selectedColor: currentTheme.sidebar?.selectedColor ?? '#59636e',
        actionBackground: currentTheme.sidebar?.actionBackground ?? '#333',
      },
      navbar: {
        background: currentTheme.navbar?.background ?? '#FFF',
        color: currentTheme.navbar?.color ?? '#333',
        searchHint: currentTheme.navbar?.searchHint ?? '#74747B',
      },
      clusterChooser: {
        button: {
          color: '#fff',
          background: '#000',
          hover: {
            background: '#605e5c',
          },
        },
      },
      sidebarButtonInLinkArea: {
        color: '#fff',
        primary: {
          background: '#605e5c',
        },
        hover: {
          background: '#3B3A39',
        },
      },
      home: {
        status: {
          error: red['800'],
          success: '#107C10',
          warning: orange['50'],
          unknown: grey['800'],
        },
      },
      error: {
        main: red['800'],
        light: red['50'],
      },
      resourceToolTip: {
        color: 'rgba(0, 0, 0, 0.87)',
      },
      normalEventBg: '#F0F0F0',
      chartStyles: {
        defaultFillColor: grey['300'],
        labelColor: '#000',
      },
      metadataBgColor: '#f3f2f1',
      headerStyle: {
        normal: {
          fontSize: '1.8rem',
          fontWeight: '700',
        },
        main: {
          fontSize: '1.87rem',
          fontWeight: '700',
        },
        subsection: {
          fontSize: '1.85rem',
          fontWeight: '700',
        },
        label: {
          fontSize: '1.6rem',
          paddingTop: '1rem',
        },
      },
      tables: {
        head: {
          background: '#faf9f8',
          color: '#242424',
          borderColor: 'rgba(0,0,0,0.12)',
        },
        body: {
          background: '#fff',
        },
      },
      notificationBorderColor: 'rgba(0,0,0,0.12)',
      terminal: currentTheme.terminal ?? {},
      background: {
        default: currentTheme.background?.default ?? '#fff',
        paper: currentTheme.background?.surface ?? '#FFF',
        muted: currentTheme.background?.muted ?? '#faf9f8',
      },
    },
    typography: {
      fontFamily: currentTheme.fontFamily?.join(', ') ?? ['Overpass', 'sans-serif'].join(', '),
      h1: {
        fontWeight: 700,
        fontSize: '1.87rem',
      },
      button: {
        textTransform: currentTheme.buttonTextTransform ?? 'uppercase',
      },
    },
    shape: {
      borderRadius: Number(currentTheme.radius) ?? 4,
    },
    components: {
      MuiPaper: {
        defaultProps: {
          variant: 'outlined' as const,
        },
      },
      MuiDialog: {
        defaultProps: {
          PaperProps: {
            variant: 'outlined' as const,
            elevation: 0,
          },
        },
      },
      MuiButton: {
        defaultProps: {
          disableElevation: true,
        },
      },
      MuiFormControl: {
        defaultProps: {
          variant: 'standard' as 'filled' | 'outlined' | 'standard',
        },
      },
      MuiTextField: {
        defaultProps: {
          variant: 'standard' as 'filled' | 'outlined' | 'standard',
        },
      },
      MuiTooltip: {
        styleOverrides: {
          tooltip: {
            fontSize: '0.875rem',
            color: '#fff',
            backgroundColor: '#000',
          },
        },
      },
      MuiAppBar: {
        styleOverrides: {
          colorPrimary: {
            backgroundColor: '#f5f5f5',
          },
        },
      },
      MuiIconButton: {
        defaultProps: {
          size: 'medium' as 'medium' | 'large' | 'small' | undefined,
        },
        styleOverrides: {
          colorPrimary: {
            color: '#000',
          },
        },
      },
      MuiCssBaseline: {
        styleOverrides: {
          ':root': {
            '--headlamp-link-active-color': '#9333ea',
          },
        },
      },
      MuiLink: {
        styleOverrides: {
          root: {
            color: currentTheme.link?.color ?? '#0078D4',
            '&:active': {
              color: '#9333ea',
            },
          },
        },
        defaultProps: {
          underline: 'hover' as 'always' | 'hover' | 'none',
        },
      },
    },
  };

  if (currentTheme.base === 'dark') {
    return createTheme({
      ...commonRules,
      palette: {
        ...commonRules.palette,
        tables: {
          head: {
            background: '#000',
            color: '#aeaeae',
            borderColor: 'rgba(255,255,255,0.12)',
          },
          body: {
            background: '#1B1A19',
          },
        },
        text: {
          primary: currentTheme.text?.primary ?? '#fff',
        },
        primary: {
          main: currentTheme.primary ?? '#4B99EE',
        },
        squareButton: {
          background: '#424242',
        },
        chartStyles: {
          defaultFillColor: 'rgba(20, 20, 20, 0.1)',
          fillColor: '#929191',
          labelColor: '#fff',
        },
        success: {
          light: green['800'],
          main: green['50'],
          ...green,
        },
        warning: {
          main: 'rgb(255 181 104)', // orange
          light: 'rgba(255, 152, 0, 0.15)',
          ...orange,
        },
        error: {
          main: red['800'],
          light: red['300'],
          ...red,
        },
        home: {
          status: {
            error: '#E37D80',
            success: '#54B054',
            warning: '#FEEE66',
            unknown: '#D6D6D6',
          },
        },
        normalEventBg: '#333333',
        metadataBgColor: '#333',
        resourceToolTip: {
          color: 'rgba(255, 255, 255, 0.87)',
        },
        clusterChooser: {
          button: {
            color: '#fff',
            background: '#605e5c',

            hover: {
              background: '#3B3A39',
            },
          },
        },
        notificationBorderColor: 'rgba(255,255,255,0.12)',
        terminal: currentTheme.terminal ?? {},
        mode: 'dark',
        navbar: {
          ...commonRules.palette.navbar,
          background: currentTheme.navbar?.background ?? '#1f1f1f',
          color: currentTheme.navbar?.color ?? '#fff',
          searchHint: currentTheme.navbar?.searchHint ?? 'rgba(255, 255, 255, 0.7)',
        },
        background: {
          default: currentTheme.background?.default ?? '#1f1f1f',
          paper: currentTheme.background?.surface ?? '#1f1f1f',
          muted: currentTheme.background?.muted ?? '#1B1A19',
        },
      },
      components: {
        ...commonRules.components,
        MuiTooltip: {
          styleOverrides: {
            tooltip: {
              ...commonRules.components.MuiTooltip.styleOverrides.tooltip,
              backgroundColor: '#000',
            },
          },
        },
        MuiAppBar: {
          styleOverrides: {
            root: {
              colorPrimary: {
                backgroundColor: '#000',
              },
            },
          },
        },
        MuiIconButton: {
          defaultProps: {
            size: 'medium' as 'medium' | 'large' | 'small' | undefined,
          },
          styleOverrides: {
            colorPrimary: {
              color: '#fff',
            },
          },
        },
        MuiCssBaseline: {
          styleOverrides: {
            ':root': {
              '--headlamp-link-active-color': '#c084fc',
            },
          },
        },
        MuiLink: {
          styleOverrides: {
            root: {
              color: '#6CB6F2',
              '&:active': {
                color: '#c084fc',
              },
            },
          },
          defaultProps: {
            underline: 'hover' as 'always' | 'hover' | 'none',
          },
        },
        MuiAlert: {
          styleOverrides: {
            standardWarning: {
              backgroundColor: 'rgba(255, 152, 0, 0.12)',
              color: orange[50],
              '& .MuiAlert-icon': {
                color: orange[300],
              },
            },
          },
        },
        MuiSwitch: {
          styleOverrides: {
            root: {
              colorPrimary: {
                '&&.Mui-checked': {
                  color: '#4b99ee',
                },
              },
            },
          },
        },
        MuiTab: {
          styleOverrides: {
            textColorPrimary: {
              '&&.Mui-selected': {
                color: '#fff',
                borderBottomColor: '#fff',
              },
            },
          },
        },
        MuiTabs: {
          styleOverrides: {
            root: {
              indicator: {
                backgroundColor: '#fff',
              },
            },
          },
        },
      },
    });
  }

  return createTheme(commonRules);
}

export function usePrefersColorScheme() {
  const isSupported = typeof window.matchMedia === 'function';
  const mql = isSupported ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  const [value, setValue] = React.useState(mql?.matches ?? false);

  React.useEffect(() => {
    if (!mql) return;
    const handler = (x: MediaQueryListEvent) => setValue(x.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handler);
      return () => mql.removeEventListener('change', handler);
    }
    // Legacy fallback (e.g. older Safari/WebViews)
    mql.addListener(handler);
    return () => mql.removeListener(handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!isSupported) {
    return 'light';
  }

  return value ? 'dark' : 'light';
}

/** localStorage keys for the quick swap theme settings. */
export const PREFERRED_LIGHT_THEME_KEY = 'headlampPreferredLightTheme';
export const PREFERRED_DARK_THEME_KEY = 'headlampPreferredDarkTheme';
export const REMEMBER_THEME_CHOICES_KEY = 'headlampRememberThemeChoices';
export const QUICK_SWAP_ENABLED_KEY = 'headlampQuickSwapEnabled';
export const FOLLOW_SYSTEM_APPEARANCE_KEY = 'headlampFollowSystemAppearance';
/**
 * Names the stored theme preference when it was applied automatically (for example a plugin
 * default or a fallback), so it isn't mistaken for a theme the user picked.
 */
export const AUTOMATIC_THEME_PREFERENCE_KEY = 'headlampAutomaticThemePreference';
/**
 * Names the stored theme preference when it was applied by following the system appearance, so
 * it stays active after following is turned off instead of changing with the OS color scheme.
 */
export const SYSTEM_THEME_PREFERENCE_KEY = 'headlampSystemThemePreference';

function osPrefersDark(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

/**
 * The theme the user picked in the app, if any: the last theme they switched to, otherwise the
 * theme last applied by following the system appearance (a setting they turned on), otherwise
 * their saved quick swap theme for the OS color scheme (light unless the OS prefers dark).
 *
 * @param availableThemes - When given, a saved quick swap theme is only used if registered,
 *   so a plugin theme that is missing (or not loaded yet) doesn't become the active theme.
 */
export function getUserSelectedThemeName(availableThemes?: AppTheme[]): string | undefined {
  const themePreference = localStorage.headlampThemePreference;
  if (themePreference && themePreference !== localStorage[AUTOMATIC_THEME_PREFERENCE_KEY]) {
    return themePreference;
  }
  if (themePreference && themePreference === localStorage[SYSTEM_THEME_PREFERENCE_KEY]) {
    return themePreference;
  }

  const quickSwapTheme = localStorage.getItem(
    osPrefersDark() ? PREFERRED_DARK_THEME_KEY : PREFERRED_LIGHT_THEME_KEY
  );
  if (!quickSwapTheme) {
    return undefined;
  }
  if (availableThemes && !availableThemes.some(theme => theme.name === quickSwapTheme)) {
    return undefined;
  }
  return quickSwapTheme;
}

/**
 * Hook gets theme based on user preference, and also OS/Browser preference.
 */
/**
 * Computes the theme name based on user preference, backend configuration, and OS preference.
 *
 * Precedence order:
 * 1. If forceTheme is set → use it (ignore user preference)
 * 2. If the user picked a theme in the app → use it (see `getUserSelectedThemeName`)
 * 3. If backend has default theme matching OS preference → use it
 * 4. Fallback to OS/browser preference (light/dark)
 *
 * @param backendConfig - Optional backend theme configuration
 * @param availableThemes - When given, saved quick swap themes must be registered to be used
 * @returns The theme name to use
 */
export function getThemeName(
  backendConfig?: {
    defaultLightTheme?: string;
    defaultDarkTheme?: string;
    forceTheme?: string;
  },
  availableThemes?: AppTheme[]
): string {
  // If force theme is set, it overrides everything
  if (backendConfig?.forceTheme) {
    return backendConfig.forceTheme;
  }

  // Themes picked in the app take precedence over configured defaults
  const userSelectedTheme = getUserSelectedThemeName(availableThemes);
  if (userSelectedTheme) {
    return userSelectedTheme;
  }

  // Detect OS preference
  if (typeof window.matchMedia !== 'function') {
    return backendConfig?.defaultLightTheme || lightTheme.name;
  }

  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const prefersLight = window.matchMedia('(prefers-color-scheme: light)').matches;

  // Apply backend default theme based on OS preference
  if (prefersLight && backendConfig?.defaultLightTheme) {
    return backendConfig.defaultLightTheme;
  } else if (prefersDark && backendConfig?.defaultDarkTheme) {
    return backendConfig.defaultDarkTheme;
  }

  // Fallback to OS preference
  if (prefersDark) {
    return darkTheme.name;
  }

  return lightTheme.name;
}

/** Stores a theme the user explicitly switched to. */
export function setTheme(themeName: string) {
  localStorage.headlampThemePreference = themeName;
  delete localStorage[AUTOMATIC_THEME_PREFERENCE_KEY];
  delete localStorage[SYSTEM_THEME_PREFERENCE_KEY];
}

/**
 * Stores a theme applied without a user choice (such as a plugin default), keeping it out of
 * `getUserSelectedThemeName` so saved and later user choices still take precedence.
 */
export function setAutomaticTheme(themeName: string) {
  localStorage.headlampThemePreference = themeName;
  localStorage[AUTOMATIC_THEME_PREFERENCE_KEY] = themeName;
  delete localStorage[SYSTEM_THEME_PREFERENCE_KEY];
}

/**
 * Stores a theme applied by following the system appearance. It isn't an explicit pick, but it
 * stays active across config refreshes and launches until the user picks a theme or changes the
 * quick swap light/dark themes (see `clearSystemTheme`).
 */
export function setSystemTheme(themeName: string) {
  setAutomaticTheme(themeName);
  localStorage[SYSTEM_THEME_PREFERENCE_KEY] = themeName;
}

/** Stops keeping the theme last applied by following the system appearance. */
export function clearSystemTheme() {
  delete localStorage[SYSTEM_THEME_PREFERENCE_KEY];
}
