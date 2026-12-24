// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkChartLayers, checkNotarization, windowsInstallerHash } from './checks.js';

test('two successful notarizations of one architecture cannot replace the other', () => {
  const x86 = 'verify-notarization (x86)';
  const arm = 'verify-notarization (arm64)';
  checkNotarization('123', [arm, 'build-mac', x86]);
  for (const jobs of [
    [x86, x86],
    [arm, arm],
    [x86, 'verify-notarization (arm64) skipped'],
  ]) {
    assert.throws(() => checkNotarization('123', jobs), /Mac run 123/);
  }
});

const archive = 'a'.repeat(64);
const provenance = 'b'.repeat(64);

test('Chocolatey selects the exact x64 installer among other architectures and versions', () => {
  const checksums = [
    `${provenance}  Headlamp-0.47.0-win-arm64.exe`,
    `${provenance}  Headlamp-0.47.0-win-x64.exe.blockmap`,
    `${provenance}  Headlamp-0.47.0-rc.1-win-x64.exe`,
    `${archive}  Headlamp-0.47.0-win-x64.exe`,
  ].join('\r\n');
  assert.equal(windowsInstallerHash('0.47.0', checksums), archive);
  assert.throws(() => windowsInstallerHash('0.46.0', checksums), /Expected one valid checksum/);
});

test('Chocolatey rejects duplicate and malformed checksum entries', () => {
  const name = 'Headlamp-0.47.0-win-x64.exe';
  for (const checksums of [
    `${archive}  ${name}\n${provenance}  ${name}\n`,
    `${'z'.repeat(64)}  ${name}`,
    `${archive.slice(1)}  ${name}`,
  ]) {
    assert.throws(() => windowsInstallerHash('0.47.0', checksums), /Expected one valid checksum/);
  }
});

test('Helm recovery compares both OCI digests with the correct layer types regardless of order', () => {
  const ref = 'ghcr.io/kubernetes-sigs/headlamp/charts/headlamp:0.47.0';
  const chart = {
    mediaType: 'application/vnd.cncf.helm.chart.content.v1.tar+gzip',
    digest: `sha256:${archive}`,
  };
  const proof = {
    mediaType: 'application/vnd.cncf.helm.chart.provenance.v1.prov',
    digest: `sha256:${provenance}`,
  };
  checkChartLayers(ref, [proof, chart], archive, provenance);
  for (const layers of [
    [chart],
    [proof],
    [chart, proof, { ...chart, digest: proof.digest }],
    [chart, proof, proof],
    [chart, { ...proof, digest: chart.digest }],
    [
      { ...proof, digest: chart.digest },
      { ...chart, digest: proof.digest },
    ],
  ]) {
    assert.throws(
      () => checkChartLayers(ref, layers, archive, provenance),
      /Refusing to overwrite/
    );
  }
});
