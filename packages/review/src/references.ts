/** The shipped reference set (fingerprints of common tutorials), built by `npm run review:references`. */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ReferenceSet } from './similarity';

export const REFERENCES_PATH = fileURLToPath(new URL('../data/references.json', import.meta.url));

/** The reference set, or null when it hasn't been built. */
export async function loadReferenceSet(path = REFERENCES_PATH): Promise<ReferenceSet | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as ReferenceSet;
  } catch {
    return null;
  }
}
