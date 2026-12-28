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

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const appDir = path.resolve(__dirname, '..');
const ICON_EXTENSIONS = new Set(['.png', '.ico', '.icns', '.svg']);

function assertRealDirectory(directory, label) {
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`${label} directory does not exist: ${directory}`);
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} path must be a real directory: ${directory}`);
  }
}

function copyIcons({
  sourceDir = path.resolve(appDir, '../frontend/build'),
  destinationDir = path.resolve(appDir, 'build/icons'),
} = {}) {
  assertRealDirectory(sourceDir, 'Icon source');
  fs.mkdirSync(destinationDir, { recursive: true });

  const copied = [];
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    if (!ICON_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      continue;
    }
    fs.copyFileSync(path.join(sourceDir, entry.name), path.join(destinationDir, entry.name));
    copied.push(entry.name);
  }
  return copied.sort();
}

function copyDirectoryTree(sourceDir, destinationDir) {
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const srcPath = path.join(sourceDir, entry.name);
    const destPath = path.join(destinationDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink in plugins directory: ${srcPath}`);
    }
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      copyDirectoryTree(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    } else {
      throw new Error(`Refusing to copy unsupported entry in plugins directory: ${srcPath}`);
    }
  }
}

function copyPlugins({
  sourceDir = path.resolve(appDir, '../.plugins'),
  destinationDir = path.resolve(appDir, 'build/.plugins'),
} = {}) {
  fs.rmSync(destinationDir, { recursive: true, force: true });
  fs.mkdirSync(destinationDir, { recursive: true });

  let stat;
  try {
    stat = fs.lstatSync(sourceDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Plugins source path must be a real directory: ${sourceDir}`);
  }
  copyDirectoryTree(sourceDir, destinationDir);
}

function main(argv = process.argv.slice(2)) {
  if (argv.length !== 1) {
    throw new Error('Usage: node scripts/copy-assets.js <icons|plugins>');
  }
  if (argv[0] === 'icons') {
    copyIcons();
  } else if (argv[0] === 'plugins') {
    copyPlugins();
  } else {
    throw new Error(`Unknown asset copy target: ${argv[0]}`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}

module.exports = {
  copyIcons,
  copyPlugins,
  main,
};
