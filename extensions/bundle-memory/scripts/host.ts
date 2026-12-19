/**
 * The connectome-host these tools run in: the host whose extensions/ holds
 * this extension (the build that will start, as the preflight requires). A
 * tool that needs the host's own loaders imports them from that tree at run
 * time, by path, so the extension's code imports nothing from the host's
 * source.
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HOST_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** A module of the host's tree, e.g. `src/recipe.ts`. Untyped: its types are the host's. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function hostModule(path: string): Promise<any> {
  return import(pathToFileURL(join(HOST_ROOT, path)).href);
}
