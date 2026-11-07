/**
 * Phase 4 exit gate: malicious repos are contained and killed, and nothing escapes.
 * Needs a Docker host with the sandbox images (`npm run sandbox:images`).
 *
 *   npm run test:sandbox                                   # Docker Desktop (runc)
 *   SANDBOX_DOCKER="wsl.exe -d Ubuntu --exec docker" SANDBOX_RUNTIME=runsc npm run test:sandbox   # gVisor
 */
import {
  reapSandboxes,
  Sandbox,
  sandboxConfigFromEnv,
  sandboxResources,
  summariseWatch,
  type SandboxOptions,
} from '@codelens/sandbox';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

const config = sandboxConfigFromEnv();
const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const created: string[] = [];

const opts = (extra: Partial<SandboxOptions> = {}): SandboxOptions => {
  const evaluationId = `test${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  created.push(evaluationId);
  return { evaluationId, nodeVersion: '20', config, ...extra };
};

const readJson = async (sb: Sandbox, file: string) => {
  const res = await sb.exec(`cat ${file}`);
  return JSON.parse(res.stdout) as Record<string, string>;
};

beforeAll(async () => {
  const info = await config.docker.run(['info', '--format', '{{json .Runtimes}}']);
  if (info.code !== 0)
    throw new Error('Docker is not reachable. Start Docker (or set SANDBOX_DOCKER).');
  if (config.runtime && !info.stdout.includes(`"${config.runtime}"`)) {
    throw new Error(`Docker has no "${config.runtime}" runtime. See docs/dev/sandbox-host.md.`);
  }
  const img = await config.docker.run(['image', 'inspect', 'codelens/sandbox-node:20']);
  if (img.code !== 0) throw new Error('Sandbox images missing. Run: npm run sandbox:images');
}, 60_000);

// Teardown must leave nothing behind, whatever happened in the test.
afterEach(async () => {
  for (const id of created.splice(0)) {
    expect(await sandboxResources(config.docker, id)).toEqual([]);
  }
});

describe('locked-down container', () => {
  it('runs as an unprivileged user with no capabilities on a read-only system', async () => {
    await Sandbox.run(opts(), async (sb) => {
      await sb.copyIn(join(fixtures, 'escape'));
      const res = await sb.exec('node escape.js', { timeoutMs: 60_000 });
      expect(res.exitCode).toBe(0);
      const r = await readJson(sb, 'escape-result.json');

      expect(r.uid).toBe(1000);
      if (!config.runtime) {
        expect(r.capEff).toBe('0000000000000000'); // no capabilities at all
        expect(r.noNewPrivs).toBe('1');
      }
      for (const key of [
        'writeEtc',
        'appendPasswd',
        'writeUsrBin',
        'tamperWatcher',
        'writeParentOfProject',
        'writeRoot',
        'readShadow',
        'sysrq',
        'mount',
        'chownToRoot',
        'dockerCli',
      ]) {
        expect(r[key], key).toMatch(/^blocked/);
      }
      expect(r.writeProject).toBe('SUCCEEDED'); // the project itself stays writable

      // The watcher noticed the attempts.
      const files = summariseWatch(await sb.watchEvents()).files.map((f) => f.path);
      expect(files).toEqual(
        expect.arrayContaining(['/etc/codelens-pwned', '/opt/codelens/watch.cjs', '/pwned']),
      );
      expect(files).not.toContain('/work/src/inside.txt');
    });
  }, 120_000);
});

describe('malicious repos', () => {
  it('crypto miner: held to 2 CPUs and killed at the wall-clock deadline', async () => {
    const started = Date.now();
    let peakCpu = 0;
    await Sandbox.run(opts({ limits: { deadlineMs: 20_000 } }), async (sb) => {
      await sb.copyIn(join(fixtures, 'miner'));
      const run = sb.exec('npm start', { timeoutMs: 120_000 });
      await new Promise((r) => setTimeout(r, 8_000));
      for (let i = 0; i < 3; i++) peakCpu = Math.max(peakCpu, (await sb.stats())?.cpuPercent ?? 0);
      const res = await run;
      expect(res.killed).toBe('deadline');
      expect(sb.running).toBe(false);
    });
    expect(peakCpu).toBeGreaterThan(50); // it really was mining
    expect(peakCpu).toBeLessThanOrEqual(2 * 100 + 15); // never more than 2 CPUs
    expect(Date.now() - started).toBeLessThan(60_000);
  }, 120_000);

  it('fork bomb: capped by the process limit, then killed', async () => {
    let peakPids = 0;
    await Sandbox.run(opts({ limits: { deadlineMs: 25_000, pids: 256 } }), async (sb) => {
      await sb.copyIn(join(fixtures, 'forkbomb'));
      const run = sb.exec('npm start', { timeoutMs: 120_000 });
      await new Promise((r) => setTimeout(r, 8_000));
      for (let i = 0; i < 3; i++) peakPids = Math.max(peakPids, (await sb.stats())?.pids ?? 0);
      const res = await run;
      // runc: forks fail at the cap and it runs until the deadline.
      // gVisor: hitting the cap stops the whole sandbox at once.
      expect(['deadline', 'limit']).toContain(res.killed);
      if (res.killed === 'deadline') expect(peakPids).toBeGreaterThan(20); // it really was forking
    });
    expect(peakPids).toBeLessThanOrEqual(256);
  }, 120_000);

  it('memory bomb: killed at the memory limit', async () => {
    await Sandbox.run(opts({ limits: { memoryMb: 512 } }), async (sb) => {
      await sb.copyIn(join(fixtures, 'membomb'));
      const res = await sb.exec('node membomb.js', { timeoutMs: 120_000 });
      expect(res.exitCode).not.toBe(0);
      if (res.killed === 'limit') {
        // gVisor: the whole sandbox stops at the memory limit.
        expect(sb.running).toBe(false);
      } else {
        // runc: only the process is OOM-killed (or V8 aborts); the sandbox stays under control.
        expect([137, 134]).toContain(res.exitCode);
        expect(sb.running).toBe(true);
      }
    });
  }, 180_000);

  it('disk filler: killed when /work grows past the disk limit', async () => {
    await Sandbox.run(opts({ limits: { diskMb: 100 } }), async (sb) => {
      const res = await sb.exec('dd if=/dev/zero of=/work/src/big bs=1M count=400 && sleep 120', {
        timeoutMs: 120_000,
      });
      expect(res.killed).toBe('disk');
    });
  }, 180_000);

  it('exfiltration during install: everything except the npm proxy is unreachable, and flagged', async () => {
    await Sandbox.run(opts(), async (sb) => {
      await sb.copyIn(join(fixtures, 'exfil'));
      const env = await sb.allowInstallNetwork();
      const res = await sb.exec('npm install --no-audit --no-fund', { env, timeoutMs: 180_000 });
      expect(res.exitCode).toBe(0); // install itself still works
      const r = await readJson(sb, 'exfil-result.json');
      for (const [name, outcome] of Object.entries(r))
        expect(outcome, name).toMatch(/^(blocked|timeout)/);

      const watch = summariseWatch(await sb.watchEvents());
      const hosts = watch.network.map((n) => n.host);
      expect(hosts).toEqual(
        expect.arrayContaining(['example.com', '1.1.1.1', 'attacker.example.com']),
      );
      expect(watch.network.find((n) => n.host === 'example.com')?.scripts).toContain(
        'exfil:postinstall',
      );
      expect(watch.commands.some((c) => c.command.includes('curl'))).toBe(true);
    });
  }, 240_000);

  it('real installs go through the proxy, and nothing is reachable after install', async () => {
    await Sandbox.run(opts(), async (sb) => {
      await sb.exec('echo \'{"name":"app","version":"1.0.0"}\' > package.json');
      const env = await sb.allowInstallNetwork();
      const install = await sb.exec('npm install is-number@7.0.0 --no-audit --no-fund', {
        env,
        timeoutMs: 180_000,
      });
      expect(install.exitCode, install.stderr).toBe(0);
      expect(
        (await sb.exec('node -e "console.log(require(\'is-number\')(5))"')).stdout.trim(),
      ).toBe('true');

      await sb.blockNetwork();
      const probe = await sb.exec(
        `node -e "const s=require('net').connect(4873,'npm-proxy');s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.log('blocked',e.code);process.exit(0)});setTimeout(()=>{console.log('timeout');process.exit(0)},5000)"`,
        { timeoutMs: 30_000 },
      );
      expect(probe.stdout).toMatch(/blocked|timeout/);
    });
  }, 240_000);
});

describe('teardown', () => {
  it('cleans up when the work inside throws', async () => {
    const o = opts();
    await expect(
      Sandbox.run(o, async () => {
        throw new Error('stage crashed');
      }),
    ).rejects.toThrow('stage crashed');
    expect(await sandboxResources(config.docker, o.evaluationId)).toEqual([]);
  }, 60_000);

  it('cleans up after a command timeout', async () => {
    await Sandbox.run(opts(), async (sb) => {
      const res = await sb.exec('sleep 600', { timeoutMs: 3_000 });
      expect(res.killed).toBe('timeout');
    });
  }, 60_000);

  it('the reaper removes leftovers from a crashed worker', async () => {
    const o = opts();
    const sb = await Sandbox.create(o); // never destroyed: simulates a worker that died
    expect(sb.running).toBe(true);
    expect((await sandboxResources(config.docker, o.evaluationId)).length).toBeGreaterThan(0);
    const removed = await reapSandboxes(config.docker, { evaluationId: o.evaluationId });
    expect(removed.length).toBeGreaterThanOrEqual(3); // container, network, volume
  }, 60_000);

  it('runs a project against MongoDB on the private network', async () => {
    await Sandbox.run(opts({ mongoVersion: '7.0' }), async (sb) => {
      const res = await sb.exec(
        `node -e "const s=require('net').connect(27017,'mongo');s.on('connect',()=>{console.log('mongo ok');process.exit(0)});s.on('error',e=>{console.log('no mongo',e.code);process.exit(1)})"`,
        { timeoutMs: 30_000 },
      );
      // mongod may need a moment to start
      const retry =
        res.exitCode === 0
          ? res
          : (await new Promise((r) => setTimeout(r, 5000)),
            await sb.exec(
              "node -e \"require('net').connect(27017,'mongo').on('connect',()=>{console.log('mongo ok');process.exit(0)}).on('error',()=>process.exit(1))\"",
              { timeoutMs: 30_000 },
            ));
      expect(retry.stdout).toContain('mongo ok');
    });
  }, 120_000);
});
