/** Jest config for app-side queue tests (Change 4 follow-up).
 *  Runs the REAL src/db/outbox.ts and src/sync/engine.ts code against a
 *  better-sqlite3-backed fake of expo-sqlite, with the API client swapped
 *  for an in-memory recorder so drain behaviour can be asserted.
 */
module.exports = {
  rootDir: __dirname,
  testMatch: ['<rootDir>/tests/**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }],
  },
  moduleNameMapper: {
    '^expo-sqlite$': '<rootDir>/tests/mocks/expo-sqlite.ts',
    '^expo-file-system/legacy$': '<rootDir>/tests/mocks/expo-file-system.ts',
    '^expo-secure-store$': '<rootDir>/tests/mocks/expo-secure-store.ts',
    '^../api/config$': '<rootDir>/tests/mocks/api-config.ts',
    '^../../src/api/config$': '<rootDir>/tests/mocks/api-config.ts',
    '^../api/client$': '<rootDir>/tests/mocks/api-client.ts',
    '^../../src/api/client$': '<rootDir>/tests/mocks/api-client.ts',
  },
  testEnvironment: 'node',
};
