import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import yazl from 'yazl';
import { loadTree } from '../tree';
import { isSafeRepoPath, isValidWindowsPath } from './git';
import { computeSignals, parseGitLog } from './git-signals';
import { extractZip, safeEntryPath } from './zip';

const dirs: string[] = [];
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), 'codelens-test-'));
  dirs.push(d);
  return d;
};
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

type ZipEntry = { name: string; content?: string; mode?: number };

async function makeZip(entries: ZipEntry[]): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const e of entries) {
    zip.addBuffer(Buffer.from(e.content ?? 'x'), e.name, e.mode ? { mode: e.mode } : {});
  }
  zip.end();
  const chunks: Buffer[] = [];
  for await (const c of zip.outputStream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function zipFile(entries: ZipEntry[] | Buffer) {
  const dir = await tempDir();
  const path = join(dir, 'in.zip');
  await writeFile(path, Buffer.isBuffer(entries) ? entries : await makeZip(entries));
  return { path, out: join(dir, 'out') };
}

describe('extractZip', () => {
  it('extracts and starts at a single wrapping folder', async () => {
    const { path, out } = await zipFile([
      { name: 'shop-main/package.json', content: '{}' },
      { name: 'shop-main/server/index.js', content: 'hi' },
      { name: 'shop-main/node_modules/x/index.js' },
      { name: '__MACOSX/shop-main/._package.json' },
    ]);
    const res = await extractZip(path, out);
    expect(res.projectDir).toBe(join(out, 'shop-main'));
    expect(res.fileCount).toBe(2);
    expect(res.ignoredDirs).toEqual(['__MACOSX', 'node_modules']);
    expect(await readFile(join(res.projectDir, 'server/index.js'), 'utf8')).toBe('hi');
    expect((await loadTree(res.projectDir)).files).toEqual(['package.json', 'server/index.js']);
  });

  it('blocks zip slip (path escapes)', async () => {
    // yazl refuses "..", so write a same-length name and patch the bytes.
    const buf = await makeZip([{ name: 'aa/bbbbbbbbb.txt', content: 'pwned' }]);
    const patched = Buffer.from(
      buf.toString('latin1').replaceAll('aa/bbbbbbbbb.txt', 'aa/../../x.txt'.padEnd(16, 'x')),
      'latin1',
    );
    const { path, out } = await zipFile(patched);
    await expect(extractZip(path, out)).rejects.toMatchObject({ code: 'unsafe_zip' });
  });

  it('drops symlink entries', async () => {
    const { path, out } = await zipFile([
      { name: 'p/package.json', content: '{}' },
      { name: 'p/evil', content: '/etc/passwd', mode: 0o120777 },
    ]);
    const res = await extractZip(path, out);
    expect((await loadTree(res.projectDir)).files).toEqual(['package.json']);
  });

  it('enforces file and size limits', async () => {
    const many = await zipFile(Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.js` })));
    await expect(
      extractZip(many.path, many.out, { maxFiles: 5, maxBytes: 1e9 }),
    ).rejects.toMatchObject({
      code: 'too_many_files',
    });
    const big = await zipFile([{ name: 'big.txt', content: 'x'.repeat(5000) }]);
    await expect(
      extractZip(big.path, big.out, { maxFiles: 10, maxBytes: 1000 }),
    ).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('rejects files that are not zips', async () => {
    const { path, out } = await zipFile(Buffer.from('not a zip at all'));
    await expect(extractZip(path, out)).rejects.toMatchObject({ code: 'invalid_zip' });
  });

  it('safeEntryPath', () => {
    expect(safeEntryPath('a/b/c.js')).toBe('a/b/c.js');
    expect(safeEntryPath('a\\b.js')).toBe('a/b.js');
    for (const bad of ['../x', '/etc/passwd', 'C:/x', 'a/../../x', 'a/..'])
      expect(safeEntryPath(bad)).toBeNull();
  });
});

describe('git signals', () => {
  const day = 24 * 3600;
  const log = (commits: Array<[string, number, number]>) =>
    commits
      .map(
        ([email, at, added]) => `\x1eName ${email}\x1f${email}\x1f${at}\n\n${added}\t0\tfile.js\n`,
      )
      .join('');

  it('flags a project where most code landed in the final day', () => {
    const t0 = 1_700_000_000;
    const s = computeSignals(
      parseGitLog(
        log([
          ['a@x.com', t0, 50],
          ['b@x.com', t0 + 3 * day, 50],
          ['a@x.com', t0 + 10 * day - 100, 400],
          ['a@x.com', t0 + 10 * day, 500],
        ]),
      ),
      4,
    )!;
    expect(s).toMatchObject({
      commitCount: 4,
      authorCount: 2,
      spanDays: 10,
      totalInsertions: 1000,
    });
    expect(s.flags).toContain('last_minute');
    expect(s.lastDayShare).toBe(0.9);
  });

  it('flags single and bulk commits', () => {
    expect(computeSignals(parseGitLog(log([['a@x.com', 1, 10]])), 1)!.flags).toEqual([
      'single_commit',
    ]);
    const bulk = computeSignals(
      parseGitLog(
        log([
          ['a@x.com', 1, 20],
          ['a@x.com', 2 * day, 900],
        ]),
      ),
      2,
    )!;
    expect(bulk.flags).toContain('bulk_commit');
  });

  it('ignores binary numstat lines and returns nothing for empty history', () => {
    const parsed = parseGitLog('\x1eN\x1fn@x\x1f5\n\n-\t-\timg.png\n3\t1\ta.js\n');
    expect(parsed[0]!.insertions).toBe(3);
    expect(computeSignals([], 0)).toBeUndefined();
  });
});

describe('windows paths', () => {
  it('spots names Windows cannot store', () => {
    expect(isValidWindowsPath('src/app.js')).toBe(true);
    for (const bad of [
      '.github/eslintrc.yml ',
      'a/b.',
      'aux.js',
      'src/con/x.js',
      'a:b.txt',
      'q?.md',
    ]) {
      expect(isValidWindowsPath(bad)).toBe(false);
    }
  });

  it('refuses paths that could reach the .git folder', () => {
    expect(isSafeRepoPath('src/app.js')).toBe(true);
    for (const bad of ['.git/config', 'a/.GIT/hooks/x', 'GIT~1/config', 'a//b', 'a/../b', './a']) {
      expect(isSafeRepoPath(bad)).toBe(false);
    }
  });
});
