/**
 * Builds/pulls every sandbox image on the configured Docker host.
 *
 *   npm run sandbox:images                      # all Node + Mongo versions + npm proxy
 *   npm run sandbox:images -- --node 20 --mongo 7.0
 *
 * The build context is streamed over stdin, so it works the same with Docker Desktop
 * and with `SANDBOX_DOCKER="wsl.exe -d Ubuntu --exec docker"`.
 */
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { create as createTar } from 'tar';
import {
  IMAGES,
  MONGO_VERSIONS,
  NODE_VERSIONS,
  sandboxConfigFromEnv,
  type SandboxMongoVersion,
  type SandboxNodeVersion,
} from '../src/config';

const contextDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'infra',
  'sandbox',
);
const { values } = parseArgs({
  options: { node: { type: 'string', multiple: true }, mongo: { type: 'string', multiple: true } },
});
const nodes = (values.node ?? [...NODE_VERSIONS]) as SandboxNodeVersion[];
const mongos = (values.mongo ?? [...MONGO_VERSIONS]) as SandboxMongoVersion[];
const { docker } = sandboxConfigFromEnv();

const context = () => createTar({ cwd: contextDir, portable: true }, ['.']) as unknown as Readable;

async function build(tag: string, dockerfile: string, buildArgs: string[] = []) {
  const t0 = Date.now();
  process.stdout.write(`building ${tag} ... `);
  const res = await docker.run(
    [
      'build',
      '-q',
      '-t',
      tag,
      '-f',
      dockerfile,
      ...buildArgs.flatMap((a) => ['--build-arg', a]),
      '-',
    ],
    {
      input: context(),
      timeoutMs: 20 * 60_000,
    },
  );
  if (res.code !== 0) throw new Error(`build ${tag} failed:\n${res.stderr.slice(-2000)}`);
  console.log(`done (${Math.round((Date.now() - t0) / 1000)} s)`);
}

for (const v of nodes) await build(IMAGES.node(v), 'node.Dockerfile', [`NODE_VERSION=${v}`]);
await build(IMAGES.proxy, 'proxy.Dockerfile');
for (const v of mongos) {
  process.stdout.write(`pulling ${IMAGES.mongo(v)} ... `);
  await docker.ok(['pull', '-q', IMAGES.mongo(v)], { timeoutMs: 20 * 60_000 });
  console.log('done');
}
console.log('All sandbox images ready.');
