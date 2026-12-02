import type { Config } from 'jest';

const config: Config = {
  roots: ['<rootDir>/src'],
  transform: {
    '^.+\\.ts$': 'ts-jest',
    // `jose` (reached via `jwks-rsa` in @microsoft/teams.apps) is ESM only. Compile it to
    // CommonJS, as packages/config/jest.config.js does. Only jose matches, so the
    // workspace packages' built dist files load unchanged.
    '[\\\\/]node_modules[\\\\/]jose[\\\\/].+\\.m?js$': 'ts-jest',
  },
  transformIgnorePatterns: ['/node_modules/(?!jose/)'],
  testEnvironment: 'node',
  testTimeout: 30000,
  // Run sequentially — tests share a conversation and can conflict if parallel
  maxWorkers: 1,
  verbose: true,
  silent: false,
};

export default config;
