const { compilerOptions } = require('./tsconfig.json');
const { pathsToModuleNameMapper } = require('ts-jest');

// MySQL-only suites. They share the single `_test` database (dropSchema +
// synchronize), so they must run serially and away from the fast unit pool.
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: '\\.mysql\\.spec\\.ts$',
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/test/setup-env.ts'],
  maxWorkers: 1,
  transform: {
    '^.+\\.(t|j)s$': ['ts-jest', { diagnostics: false }],
  },
  transformIgnorePatterns: [
    '/node_modules/(?!.*@faker-js[/+](faker|faker@))',
    '\\.pnp\\.[^\\/]+$',
  ],
  moduleNameMapper: {
    '^src/(.*)$': '<rootDir>/src/$1',
    ...pathsToModuleNameMapper(compilerOptions.paths, {
      prefix: '<rootDir>/',
    }),
  },
};
