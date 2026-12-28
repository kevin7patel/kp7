// Minimal ESM resolver for running the zero-dependency sync pipeline directly
// with Node 22+ native TypeScript stripping (no npm ci / tsx required).
import { existsSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (typeof register === 'function' && !process.env.__KP7_TS_LOADER_REGISTERED) {
  process.env.__KP7_TS_LOADER_REGISTERED = '1';
  register(import.meta.url);
}

export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
    const base = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
    for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
      if (existsSync(candidate)) {
        return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
  }
  return nextResolve(specifier, context);
}
