// SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com>
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import { phoneAllowsScene } from '../../src/scripts/hero/tier.ts';

const throws = Symbol('throw');

// A decision reads each available hint once, even when another hint already rules out the scene.
function check(input, expected, label) {
  const reads = [];
  const nav = {};
  const connection = {};
  function hint(target, key, value) {
    Object.defineProperty(target, key, {
      get() {
        reads.push(key);
        if (value === throws) throw new Error(key);
        return value;
      },
    });
  }
  const missing = Object.hasOwn(input, 'connection');
  hint(nav, 'connection', missing ? input.connection : connection);
  hint(connection, 'saveData', input.saveData);
  hint(connection, 'effectiveType', input.effectiveType);
  hint(nav, 'deviceMemory', input.deviceMemory);
  hint(nav, 'hardwareConcurrency', input.hardwareConcurrency);
  assert.equal(phoneAllowsScene(nav), expected, label);
  const network = missing ? [] : ['saveData', 'effectiveType'];
  assert.deepEqual(reads, ['connection', ...network, 'deviceMemory', 'hardwareConcurrency'], label);
}

// P selects the poster. G still needs a working graphics context. Cross every cell of both tables.
test('phone admission crosses every compute and network cell', () => {
  const cores = [2, 4, 8, undefined, 1.5, throws];
  const compute = [
    [2,         'PPPPPP'],
    [4,         'PPGGGG'],
    [8,         'PGGGGG'],
    [undefined, 'PGGGGG'],
    ['2',       'PGGGGG'],
    [throws,    'PGGGGG'],
  ];
  const types = ['slow-2g', '2g', '3g', '4g', undefined, '2G', throws];
  const network = [
    [true,      'PPPPPPP'],
    [false,     'PPGGGGG'],
    [undefined, 'PPGGGGG'],
    ['true',    'PPGGGGG'],
    [throws,    'PPGGGGG'],
  ];
  let cases = 0;
  for (const [deviceMemory, byCores] of compute) {
    for (const [i, hardwareConcurrency] of cores.entries()) {
      for (const [saveData, byType] of network) {
        for (const [j, effectiveType] of types.entries()) {
          const label = [deviceMemory, hardwareConcurrency, saveData, effectiveType].map(String).join(', ');
          check({ deviceMemory, hardwareConcurrency, saveData, effectiveType }, byCores[i] === 'G' && byType[j] === 'G', label);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 1260);
});

test('fractional memory and integer core boundaries are exact', () => {
  for (const [deviceMemory, hardwareConcurrency, expected] of [
    [0.25, 8, false], [2, 8, false], [2.01, 8, true], [2.5, 3, false], [4, 4, false],
    [4, 5, true], [4.01, 4, true], [8, 1, false], [8, 2, false], [8, 3, true],
  ]) {
    check({ deviceMemory, hardwareConcurrency }, expected, deviceMemory + ' GiB, ' + hardwareConcurrency + ' cores');
  }
});

test('invalid hints are ignored individually without coercion', () => {
  const invalid = [null, '2', 0, -1, NaN, Infinity, -Infinity, true, false, [2], 2n];
  for (const value of invalid) {
    check({ deviceMemory: value, hardwareConcurrency: 4 }, true, 'memory ' + String(value));
    check({ deviceMemory: value, hardwareConcurrency: 2 }, false, 'two cores');
  }
  for (const value of [...invalid, 0.5, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
    check({ deviceMemory: 4, hardwareConcurrency: value }, true, 'cores ' + String(value));
    check({ deviceMemory: 2, hardwareConcurrency: value }, false, 'two GiB');
  }
  for (const saveData of [null, 1, 'true', {}, [true]]) {
    check({ saveData, effectiveType: '4g' }, true, 'invalid saveData');
    check({ saveData, effectiveType: '2g' }, false, 'slow network');
  }
  for (const effectiveType of [null, 2, '2G', 'slow-2G', '2g ', ' 2g', ['2g']]) {
    check({ effectiveType, saveData: false }, true, 'invalid effectiveType');
    check({ effectiveType, saveData: true }, false, 'data saving');
  }
});

test('an absent, malformed or throwing connection leaves the compute checks intact', () => {
  for (const connection of [undefined, null, false, '4g', 2, throws]) {
    check({ connection, deviceMemory: 8, hardwareConcurrency: 8 }, true, 'capable phone');
    check({ connection, deviceMemory: 2 }, false, 'two GiB');
    check({ connection, hardwareConcurrency: 2 }, false, 'two cores');
    check({ connection, deviceMemory: 4, hardwareConcurrency: 4 }, false, 'both borderline');
  }
  assert.equal(phoneAllowsScene({}), true);
});
