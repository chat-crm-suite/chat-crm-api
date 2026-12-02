const { compilerOptions } = require('./tsconfig.json');
const { pathsToModuleNameMapper } = require('ts-jest');

module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: '.*\\.spec\\.ts$',
  // MySQL-backed suites run serially through jest.db.config.cjs.
  testPathIgnorePatterns: ['/node_modules/', '\\.mysql\\.spec\\.ts$'],
  // Transpile only: `pnpm typecheck` owns the type check and ts-jest's
  // diagnostics make the run ~5x slower.
  transform: {
    '^.+\\.(t|j)s$': ['ts-jest', { diagnostics: false }],
  },
  // !IMPORTANT This resolver https://github.com/faker-js/faker/issues/3606#issuecomment-3233612736
  // El negativematch cubre ambos layouts: npm (node_modules/@faker-js/faker)
  // y pnpm (node_modules/.pnpm/@faker-js+faker@x/node_modules/@faker-js/faker).
  transformIgnorePatterns: [
    '/node_modules/(?!.*@faker-js[/+](faker|faker@))',
    '\\.pnp\\.[^\\/]+$',
  ],
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/test/setup-env.ts'],
  // No shared DB here: sqlite suites are in-memory and isolated per file.
  maxWorkers: '50%',

  moduleNameMapper: {
    '^src/(.*)$': '<rootDir>/src/$1',
    ...pathsToModuleNameMapper(compilerOptions.paths, {
      prefix: '<rootDir>/',
    }),
  },
};
