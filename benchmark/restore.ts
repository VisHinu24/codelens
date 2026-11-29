/**
 * Loads the database and artefact storage saved by the "Benchmark end to end" GitHub Actions
 * run into the local Docker services, so evaluators can read real reports on this machine.
 * Nothing from the evaluated projects runs here: only stored results are loaded.
 *
 * This REPLACES the local CodeLens database and stored files.
 *
 *   npm run infra:up
 *   npm run bench:restore -- "<folder with db.dump and s3.tgz>" replace
 *
 * The confirmation is a plain word, not a flag: PowerShell drops `--`, and npm would then
 * take a flag such as `--yes` as its own setting.
 */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';

const words = process.argv.slice(2);
const confirmed = words.includes('replace');
const dir = resolve(words.find((w) => w !== 'replace' && !w.startsWith('-')) ?? '.');
const dump = resolve(dir, 'db.dump');
const files = resolve(dir, 's3.tgz');
await access(dump);
await access(files);

if (!confirmed) {
  console.log(
    `This replaces the local CodeLens database and stored files with the benchmark run in\n  ${dir}\nAdd the word "replace" after the folder to continue.`,
  );
  process.exit(1);
}

const user = process.env.POSTGRES_USER ?? 'codelens';
const db = process.env.POSTGRES_DB ?? 'codelens';

function run(cmd: string, args: string[], input?: string) {
  return new Promise<void>((done, fail) => {
    const child = spawn(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'inherit', 'inherit'] });
    if (input && child.stdin) createReadStream(input).pipe(child.stdin);
    child.on('error', fail);
    child.on('exit', (code) =>
      code === 0 ? done() : fail(new Error(`${cmd} ${args[0]} exited ${code}`)),
    );
  });
}

console.log('Restoring the database ...');
await run(
  'docker',
  [
    'exec',
    '-i',
    'codelens-postgres-1',
    'pg_restore',
    '-U',
    user,
    '-d',
    db,
    '--clean',
    '--if-exists',
    '--no-owner',
    '--single-transaction',
  ],
  dump,
);

console.log('Restoring stored files ...');
await run('docker', ['compose', 'stop', 's3']);
try {
  await run('docker', [
    'run',
    '--rm',
    '-v',
    'codelens_s3-data:/data',
    '-v',
    `${dir}:/in:ro`,
    'alpine:3.20',
    'sh',
    '-c',
    'rm -rf /data/* && tar xzf /in/s3.tgz -C /data',
  ]);
} finally {
  await run('docker', ['compose', 'start', 's3']);
}
console.log('Done. Start the API, worker and web app, then open http://localhost:5173/cohorts');
