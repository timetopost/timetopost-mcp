import { readFileSync } from 'node:fs';

/** The package version, read from package.json so it cannot drift. Works from dist/src and from src. */
export const VERSION: string = (() => {
  for (const rel of ['../../package.json', '../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
      if (pkg.name === 'timetopost-mcp') return pkg.version;
    } catch {
      // try the next location
    }
  }
  return 'unknown';
})();
