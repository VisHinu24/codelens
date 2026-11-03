/**
 * The shared npm proxy/cache (Verdaccio). It sits on its own bridge network with internet
 * access, and is attached to a sandbox's internal network only while that sandbox installs.
 * It does not run project code; publishing is disabled (see infra/sandbox/verdaccio.yaml).
 */
import { IMAGES, PROXY, type SandboxConfig } from './config';

let starting: Promise<void> | null = null;

async function start(config: SandboxConfig) {
  const d = config.docker;
  const running = await d.run(['inspect', '-f', '{{.State.Running}}', PROXY.container]);
  if (running.code === 0 && running.stdout.trim() === 'true') return;
  if (running.code === 0) await d.run(['rm', '-f', PROXY.container]);

  const net = await d.run(['network', 'inspect', PROXY.network]);
  if (net.code !== 0) await d.ok(['network', 'create', '--label=codelens.infra=1', PROXY.network]);

  await d.ok([
    'run',
    '-d',
    `--name=${PROXY.container}`,
    '--restart=unless-stopped',
    `--network=${PROXY.network}`,
    '--label=codelens.infra=1',
    `--mount=type=volume,source=${PROXY.volume},destination=/verdaccio/storage`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--cpus=1',
    '--memory=512m',
    '--pids-limit=256',
    IMAGES.proxy,
  ]);
  // Wait until it answers.
  for (let i = 0; i < 30; i++) {
    const ping = await d.run([
      'exec',
      PROXY.container,
      'wget',
      '-q',
      '-O',
      '/dev/null',
      `http://127.0.0.1:${PROXY.port}/-/ping`,
    ]);
    if (ping.code === 0) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('npm proxy did not start');
}

/** Starts the proxy once per process (concurrent callers share the same start). */
export function ensureProxy(config: SandboxConfig) {
  starting ??= start(config).catch((e) => {
    starting = null;
    throw e;
  });
  return starting;
}
