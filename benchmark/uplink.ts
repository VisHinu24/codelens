/** The npm proxy's internet link: installs need it, and a dropped link must not look like a bad repo. */
import { ensureProxy, PROXY, type SandboxConfig } from '@codelens/sandbox';

export async function proxyOnline(config: SandboxConfig) {
  await ensureProxy(config);
  const res = await config.docker.run(
    [
      'exec',
      PROXY.container,
      'wget',
      '-q',
      '-T',
      '10',
      '-O',
      '/dev/null',
      'https://registry.npmjs.org/is-number',
    ],
    { timeoutMs: 30_000 },
  );
  return res.code === 0;
}

export async function waitForUplink(config: SandboxConfig) {
  for (let i = 0; i < 20; i++) {
    if (await proxyOnline(config)) return true;
    if (i === 0) console.log('     (npm proxy has no internet; waiting)');
    await new Promise((r) => setTimeout(r, 15_000));
  }
  return false;
}
