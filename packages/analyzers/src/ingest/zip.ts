import { createWriteStream } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { isIgnoredPath, LIMITS } from '../tree';
import { IngestError } from './errors';

/** Hard cap on entries, including ignored ones, so a crafted zip can't stall the worker. */
const MAX_ENTRIES = 200_000;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

const openZip = (path: string) =>
  new Promise<ZipFile>((res, rej) =>
    yauzl.open(
      path,
      { lazyEntries: true, validateEntrySizes: true, decodeStrings: true },
      (e, z) =>
        e || !z ? rej(new IngestError('invalid_zip', 'File is not a valid zip archive')) : res(z),
    ),
  );

const openEntry = (zip: ZipFile, entry: Entry) =>
  new Promise<NodeJS.ReadableStream>((res, rej) =>
    zip.openReadStream(entry, (e, s) => (e || !s ? rej(e) : res(s))),
  );

/** Rejects absolute paths, drive letters and `..`, so nothing is written outside `dest`. */
export function safeEntryPath(name: string): string | null {
  const unix = name.replace(/\\/g, '/');
  if (unix.startsWith('/') || /^[a-zA-Z]:/.test(unix)) return null;
  // Any ".." segment is refused outright, even ones that would normalise away.
  if (unix.split('/').includes('..')) return null;
  const normal = posix.normalize(unix);
  return normal.replace(/\/+$/, '');
}

export type ExtractResult = {
  /** Where the project starts: `dest`, or its single top-level folder (common for zips). */
  projectDir: string;
  fileCount: number;
  totalBytes: number;
  ignoredDirs: string[];
};

/**
 * Extracts a zip safely: no path escapes ("zip slip"), no symlinks, no encrypted entries,
 * and the PRD limits are enforced on real (validated) sizes, which defeats zip bombs.
 * node_modules, .git and __MACOSX are skipped and don't count.
 */
export async function extractZip(
  zipPath: string,
  dest: string,
  limits = LIMITS,
): Promise<ExtractResult> {
  const root = resolve(dest);
  await mkdir(root, { recursive: true });
  const zip = await openZip(zipPath);
  let files = 0;
  let bytes = 0;
  let entries = 0;
  const ignored = new Set<string>();

  try {
    await new Promise<void>((done, fail) => {
      zip.on('error', (e) =>
        fail(
          // yauzl validates names itself; report its path checks as unsafe, not corrupted.
          /invalid relative path|absolute path|invalid characters in fileName/i.test(e.message)
            ? new IngestError('unsafe_zip', `Zip contains an unsafe path (${e.message})`)
            : new IngestError('invalid_zip', `Zip is corrupted: ${e.message}`),
        ),
      );
      zip.on('end', done);
      zip.on('entry', (entry: Entry) => {
        (async () => {
          if (++entries > MAX_ENTRIES) {
            throw new IngestError('too_many_files', 'Zip has too many entries');
          }
          const path = safeEntryPath(entry.fileName);
          if (path === null) {
            throw new IngestError('unsafe_zip', `Zip contains an unsafe path: ${entry.fileName}`);
          }
          const isDir = entry.fileName.endsWith('/');
          const mode = (entry.externalFileAttributes >>> 16) & S_IFMT;
          if (!path || isDir || mode === S_IFLNK) return; // symlinks are dropped

          if (isIgnoredPath(path)) {
            for (const seg of path.split('/')) if (isIgnoredPath(seg)) ignored.add(seg);
            return;
          }
          if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
            throw new IngestError('invalid_zip', 'Zip is password-protected');
          }
          if (++files > limits.maxFiles) {
            throw new IngestError(
              'too_many_files',
              `Zip has more than ${limits.maxFiles.toLocaleString('en-US')} files (excluding node_modules)`,
            );
          }
          bytes += entry.uncompressedSize;
          if (bytes > limits.maxBytes) {
            throw new IngestError(
              'too_large',
              `Project is larger than ${limits.maxBytes / 1024 / 1024} MB when unzipped (excluding node_modules)`,
            );
          }

          const target = join(root, ...path.split('/'));
          if (!target.startsWith(root + sep)) {
            throw new IngestError('unsafe_zip', `Zip contains an unsafe path: ${entry.fileName}`);
          }
          await mkdir(dirname(target), { recursive: true });
          await pipeline(await openEntry(zip, entry), createWriteStream(target, { flags: 'wx' }));
        })().then(
          () => zip.readEntry(),
          (e) =>
            fail(
              e instanceof IngestError
                ? e
                : new IngestError('invalid_zip', `Zip is corrupted: ${e.message}`),
            ),
        );
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }

  // Many zips wrap everything in one folder (e.g. "shop-main/"); start the project there.
  const top = (await readdir(root, { withFileTypes: true })).filter((e) => e.name !== '__MACOSX');
  const projectDir = top.length === 1 && top[0]!.isDirectory() ? join(root, top[0]!.name) : root;

  return { projectDir, fileCount: files, totalBytes: bytes, ignoredDirs: [...ignored].sort() };
}
