/**
 * Builds the M7 tutorial reference set: code fingerprints of every benchmark repo labelled
 * `tutorial`, at its pinned commit. Writes packages/review/data/references.json (hashes only,
 * no code).
 *
 *   npm run review:references
 */
import { loadTree } from '@codelens/analyzers';
import { buildReferenceSet, projectFingerprints, REFERENCES_PATH } from '@codelens/review';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { benchDir, materialize, pool } from './clone';
import { BenchmarkFileSchema } from './schema';

const file = BenchmarkFileSchema.parse(
  JSON.parse(await readFile(join(benchDir, 'repos.json'), 'utf8')),
);
const tutorials = file.repos.filter((r) => r.origin === 'tutorial' && r.layout !== 'unsupported');

const refs = await pool(tutorials, 3, async (repo) => {
  const { src, commitSha } = await materialize(repo);
  const tree = await loadTree(src);
  const files: Array<{ file: string; text: string }> = [];
  for (const f of tree.files) {
    const text = await tree.read(f);
    if (text !== null) files.push({ file: f, text });
  }
  const fps = projectFingerprints(files);
  const name = repo.repoUrl.replace(/^https?:\/\/github\.com\//, '');
  console.log(`${name.padEnd(56)} ${fps.size} fingerprints`);
  return { id: repo.id, name, repoUrl: repo.repoUrl, commit: commitSha, fingerprints: fps.keys() };
});

const set = buildReferenceSet(refs);
await mkdir(dirname(REFERENCES_PATH), { recursive: true });
const json = JSON.stringify(set);
await writeFile(REFERENCES_PATH, json);
const kept = set.references.reduce((n, r) => n + (r.hashes ? r.hashes.split(' ').length : 0), 0);
const common = set.common ? set.common.split(' ').length : 0;
console.log(
  `\n${set.references.length} references, ${kept} fingerprints kept, ${common} dropped as common to ${set.commonThreshold}+ references; ${(json.length / 1024).toFixed(0)} KB → ${REFERENCES_PATH}`,
);
