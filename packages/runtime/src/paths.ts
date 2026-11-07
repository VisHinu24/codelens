import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Folder holding the plain-CommonJS files copied into the sandbox (shim, probe, harness, mocks). */
export const SHIM_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'shim');

/** Where those files live inside the sandbox. */
export const SANDBOX_SHIM_DIR = '/work/.codelens';
