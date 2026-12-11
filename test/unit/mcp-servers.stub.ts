/**
 * Stands in for `@nuxtjs/mcp-toolkit/servers`, the 1.x virtual barrel that is
 * absent when `devDependencies` pins 0.x. Aliased in `vitest.config.ts` so
 * unit tests can mock it; e2e suites run against a real fixture build and
 * never load this.
 */
export {}
