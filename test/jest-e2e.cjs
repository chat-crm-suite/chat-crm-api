// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Jerremi Aron Chancan Labajos <chancanjeremiaron@gmail.com>

// Alias map derived from tsconfig.json so there is a single source of truth.
// Mirrors jest.config.cjs (unit) but with rootDir = test/, so the prefix
// climbs one level to reach the repo root.
const { compilerOptions } = require('../tsconfig.json');
const { pathsToModuleNameMapper } = require('ts-jest');

module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testEnvironment: 'node',
  testRegex: '.e2e-spec.ts$',
  setupFiles: ['<rootDir>/setup-env.ts'],
  maxWorkers: 1,
  // A failing suite can skip its afterAll and leave Redis/MySQL handles open;
  // without this Jest waits forever after the tests finish.
  forceExit: true,
  transform: {
    '^.+\\.(t|j)s$': ['ts-jest', { diagnostics: false }],
  },
  moduleNameMapper: {
    '^src/(.*)$': '<rootDir>/../src/$1',
    ...pathsToModuleNameMapper(compilerOptions.paths, {
      prefix: '<rootDir>/../',
    }),
  },
};
