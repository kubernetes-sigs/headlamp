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

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const packageJson = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8')
) as {
  name: string;
  productName: string;
  version: string;
  build: {
    artifactName: string;
    files: string[];
    linux: {
      executableName?: string;
    };
    win: {
      extraResources: { from: string; filter?: string[] }[];
    };
  };
  /** Dependency lifecycle scripts explicitly approved by npm. */
  allowScripts?: Record<string, boolean>;
  /** Desktop package scripts keyed by lifecycle or command name. */
  scripts: Record<string, string>;
  /** Unbundled runtime dependencies (expected to be absent because esbuild bundles Electron code). */
  dependencies?: Record<string, string>;
  /** Desktop build dependencies keyed by package name. */
  devDependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
};
const rootPackageJson = JSON.parse(
  fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
) as { scripts: Record<string, string> };
const makefile = fs.readFileSync(new URL('../../Makefile', import.meta.url), 'utf8');
const appWorkflow = fs.readFileSync(
  new URL('../../.github/workflows/app.yml', import.meta.url),
  'utf8'
);
const packageLock = JSON.parse(
  fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')
) as {
  packages: Record<string, { optionalDependencies?: Record<string, string>; resolved?: string }>;
};
const require = createRequire(import.meta.url);
const { expandMsiArtifactName } = require('../windows/msi/artifact-name.js') as {
  expandMsiArtifactName: (pattern: string, options: Record<string, string>) => string;
};
const { getWindowsCompliantVersion } = require('electron-wix-msi/lib/utils/version-util') as {
  /**
   * @param version Application version including any prerelease identifier.
   * @returns The numeric Windows installer version, which cannot distinguish release stages.
   */
  getWindowsCompliantVersion: (version: string) => string;
};

describe('desktop package configuration', () => {
  it('configures Electron lazy installation', () => {
    const packageLock = JSON.parse(
      fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')
    );
    const lockedElectron = packageLock.packages['node_modules/electron'];

    expect(packageJson.scripts['electron:install']).toBe('node scripts/install-electron.js');
    for (const script of [
      'prebuild',
      'predev',
      'predev:debug',
      'predev-only-app',
      'predev-only-app:debug',
      'prepackage',
      'prepackage:prepared',
      'pretest',
      'pretest:oauth-coverage',
    ]) {
      expect(packageJson.scripts[script]).toBe('npm run electron:install');
    }
    expect(lockedElectron.hasInstallScript).toBeUndefined();
    expect(packageJson.devDependencies.electron).toBe(`^${lockedElectron.version}`);
    expect(packageJson.allowScripts).toEqual({ electron: true });
  });

  it('has the Electron binary installed by its explicit install command', () => {
    const electronDirectory = new URL('../node_modules/electron/', import.meta.url);
    const electronPackage = JSON.parse(
      fs.readFileSync(new URL('package.json', electronDirectory), 'utf8')
    );
    const executablePath = fs.readFileSync(new URL('path.txt', electronDirectory), 'utf8').trim();

    expect(electronPackage.bin['install-electron']).toBe('install.js');
    expect(fs.existsSync(new URL(`dist/${executablePath}`, electronDirectory))).toBe(true);
  });

  it('uses the product name for artifact filenames', () => {
    expect(packageJson.build.artifactName).toBe('${productName}-${version}-${os}-${arch}.${ext}');
  });

  it('packages prepared assets without an intermediate Electron Builder pass', () => {
    expect(packageJson.scripts.package).toBe(
      'npm run copy-icons && npm run copy-plugins && npm run compile-electron && electron-builder build --config electron-builder.config.ts --publish never'
    );
    expect(packageJson.scripts['package:prepared']).toBe(
      'electron-builder build --config electron-builder.config.ts --publish never'
    );
  });

  it('prepares standard package entry points without an intermediate Builder pass', () => {
    expect(rootPackageJson.scripts['app:prepare']).toBe(
      'npm run frontend:build && cd app && tsx ./scripts/setup-plugins.ts'
    );
    for (const script of [
      'app:package',
      'app:package:win',
      'app:package:win:msi',
      'app:package:linux',
      'app:package:mac',
    ]) {
      expect(rootPackageJson.scripts[script]).toMatch(/^npm run app:prepare &&/);
      expect(rootPackageJson.scripts[script]).not.toContain('npm run app:build');
    }

    expect(makefile).toMatch(/^app-prepare: frontend\/build$/m);
    expect(makefile).toMatch(/^app-build: app-prepare$/m);
    for (const target of [
      'app',
      'app-win',
      'app-win-x64',
      'app-win-arm64',
      'app-win-msi-x64',
      'app-win-msi-arm64',
      'app-linux',
      'app-mac',
    ]) {
      expect(makefile).toMatch(new RegExp(`^${target}: app-prepare$`, 'm'));
    }

    expect(appWorkflow).toContain('run: make "app-win-$env:ARCH"');
    expect(appWorkflow).not.toContain('make app-build');
  });

  it('expands the product name in Windows MSI filenames', () => {
    expect(
      expandMsiArtifactName(packageJson.build.artifactName, {
        name: packageJson.name,
        productName: packageJson.productName,
        version: packageJson.version,
        os: 'win',
        arch: 'x64',
      })
    ).toBe(`${packageJson.productName}-${packageJson.version}-win-x64.msi`);
  });

  it.each(['0.47.0-alpha.1', '0.47.0-beta.1', '0.47.0-rc.1'])(
    'preserves %s in Windows installer artifact names',
    version => {
      expect(
        expandMsiArtifactName(packageJson.build.artifactName, {
          name: packageJson.name,
          productName: packageJson.productName,
          version,
          os: 'win',
          arch: 'x64',
        })
      ).toBe(`${packageJson.productName}-${version}-win-x64.msi`);
    }
  );

  it.each(['0.47.0-alpha.1', '0.47.0-beta.1', '0.47.0-rc.1'])(
    'converts %s to a numeric Windows MSI version',
    version => {
      expect(getWindowsCompliantVersion(version)).toBe('0.47.0.0');
    }
  );

  it('lists no Windows executable individually, so that Electron Builder signs them', () => {
    // It signs executables copied from a directory, but not files listed individually.
    const individualFiles = packageJson.build.win.extraResources.filter(({ from }) =>
      from.endsWith('.exe')
    );

    expect(individualFiles).toEqual([]);
  });

  it('derives the Linux executable name from package metadata', () => {
    expect(packageJson.build.linux.executableName).toBeUndefined();
  });

  it('does not package redundant node_modules alongside esbuild bundles', () => {
    expect(packageJson.dependencies).toBeUndefined();
    expect(packageJson.build.files).toContain('!**/node_modules/**');
  });

  it('does not pin dependencies to private Azure registries', () => {
    const privatePackages = Object.entries(packageLock.packages)
      .filter(([, dependency]) => dependency.resolved?.includes('pkgs.visualstudio.com'))
      .map(([name]) => name);

    expect(privatePackages).toEqual([]);
  });

  it('runs desktop E2E tests through playwright.electron.config.ts without PLAYWRIGHT_TEST_MODE branching', () => {
    const e2eDirectory = new URL('../e2e-tests/', import.meta.url);
    const e2ePackage = JSON.parse(
      fs.readFileSync(new URL('package.json', e2eDirectory), 'utf8')
    ) as { scripts: Record<string, string> };
    const electronConfig = fs.readFileSync(
      new URL('playwright.electron.config.ts', e2eDirectory),
      'utf8'
    );
    const testsDirectory = new URL('tests/', e2eDirectory);
    const specFiles = fs
      .readdirSync(testsDirectory)
      .filter(file => file.endsWith('.spec.ts'))
      .sort();

    expect(fs.existsSync(new URL('playwright.config.ts', e2eDirectory))).toBe(false);
    expect(e2ePackage.scripts['test-app']).toBe(
      'playwright test --config=playwright.electron.config.ts'
    );
    expect(e2ePackage.scripts).not.toHaveProperty('test-web');
    expect(electronConfig).not.toContain('PLAYWRIGHT_TEST_MODE');

    const specsWithModeGuard = specFiles.filter(file =>
      fs.readFileSync(new URL(file, testsDirectory), 'utf8').includes('PLAYWRIGHT_TEST_MODE')
    );
    expect(specsWithModeGuard).toEqual([]);
  });
});

describe.runIf(process.platform === 'darwin')('app package', () => {
  it('includes DMG license support for macOS packaging', () => {
    expect(packageJson.optionalDependencies).toHaveProperty('dmg-license', expect.any(String));
    expect(packageLock.packages[''].optionalDependencies).toEqual(packageJson.optionalDependencies);
  });
});
