/**
 * Development only: evaluate a repo on GitHub Actions (gVisor) instead of this machine, then add
 * the result to this install. Starts the "Benchmark end to end" workflow with the repo URL, lists
 * those runs, and imports each finished run's bundle once. Mounted only outside production and
 * with GITHUB_TOKEN + GITHUB_REPO set; the token never leaves this process.
 */
import { extractZip } from '@codelens/analyzers';
import type { PrismaClient } from '@codelens/db';
import { importBundle } from '@codelens/report';
import type { Logger, Storage } from '@codelens/server';
import { RepoUrlSchema } from '@codelens/shared';
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../errors';
import { currentOrg, policy } from '../auth/policy';

export type RemoteConfig = {
  token: string;
  /** owner/name */
  repo: string;
  workflow: string;
  ref: string;
  /** Tests replace GitHub with this. */
  fetch?: typeof fetch;
  /** Wait before retrying a download that failed on the network (default one minute). */
  retryMs?: number;
};

export type RemoteRun = {
  requestId: string;
  repoUrl: string;
  runUrl: string;
  /** GitHub's run status: queued, in_progress, completed, ... */
  status: string;
  conclusion: string | null;
  createdAt: string;
  /** Set once the result is in this install. */
  evaluationId: string | null;
  importing: boolean;
  error: string | null;
};

type Imported = Record<string, { evaluationIds: string[]; error: string | null; at: string }>;
type GitHubRun = {
  id: number;
  display_title: string;
  html_url: string;
  status: string;
  conclusion: string | null;
  created_at: string;
};

const TITLE = /^Remote evaluation ([a-f0-9]{8,32}) (\S+)$/;
/** Same rule as the workflow's input check. */
const WORKFLOW_URL = /^https:\/\/(github\.com|gitlab\.com)\/[A-Za-z0-9._/-]+$/;
const MAX_ARTIFACT_BYTES = 300 * 1024 * 1024;
const STATE_KEY = 'dev-remote/imports.json';
const RETRY_MS = 60_000;

const StartSchema = z.strictObject({ repoUrl: RepoUrlSchema });

export function remoteRouter(deps: {
  prisma: PrismaClient;
  storage: Storage;
  logger: Logger;
  orgId: string;
  remote: RemoteConfig;
}) {
  const { remote, storage, logger } = deps;
  const http = remote.fetch ?? fetch;
  const router = Router();
  const inFlight = new Set<string>();
  /** Runs whose download failed on the network, and when to try them again. */
  const retryAt = new Map<string, number>();

  async function github(path: string, init: RequestInit = {}) {
    const res = await http(`https://api.github.com/repos/${remote.repo}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${remote.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'codelens-dev',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? 'check GITHUB_TOKEN and its Actions permission'
          : res.status === 404
            ? 'check GITHUB_REPO and that the workflow is on the branch in GITHUB_REF'
            : `GitHub answered ${res.status}`;
      throw new HttpError(502, 'github_unavailable', `GitHub request failed: ${hint}`);
    }
    return res;
  }

  async function loadState(): Promise<Imported> {
    return (await storage.exists(STATE_KEY)) ? storage.getJson<Imported>(STATE_KEY) : {};
  }

  /** Downloads a finished run's bundle and adds it; records the outcome so it happens once. */
  async function importRun(run: GitHubRun, requestId: string) {
    const record = async (evaluationIds: string[], error: string | null) => {
      const state = await loadState();
      state[requestId] = { evaluationIds, error, at: new Date().toISOString() };
      await storage.putJson(STATE_KEY, state);
    };
    const dir = await mkdtemp(join(tmpdir(), 'codelens-remote-'));
    try {
      const { artifacts } = (await (await github(`/actions/runs/${run.id}/artifacts`)).json()) as {
        artifacts: Array<{ name: string; size_in_bytes: number; archive_download_url: string }>;
      };
      const artifact = artifacts.find((a) => a.name === `remote-${requestId}`);
      if (!artifact) return record([], 'The run saved no results');
      if (artifact.size_in_bytes > MAX_ARTIFACT_BYTES)
        return record([], 'The results are too large');
      // GitHub redirects to signed storage; fetch drops the token on that cross-site redirect.
      const res = await github(
        artifact.archive_download_url.replace(`https://api.github.com/repos/${remote.repo}`, ''),
        { signal: AbortSignal.timeout(5 * 60_000) },
      );
      const zip = join(dir, 'results.zip');
      await writeFile(zip, Buffer.from(await res.arrayBuffer()));
      await extractZip(zip, join(dir, 'out'));
      const result = await importBundle({
        prisma: deps.prisma,
        storage,
        orgId: currentOrg(),
        dir: join(dir, 'out', 'bundle'),
      });
      logger.info({ requestId, ...result }, 'remote evaluation imported');
      await record(result.evaluationIds, null);
    } catch (err) {
      // Network trouble or a GitHub error: try again on a later poll instead of giving up.
      const network =
        err instanceof HttpError ||
        (err instanceof Error &&
          (err.name === 'TimeoutError' || err.message.startsWith('fetch failed')));
      if (network) {
        logger.warn({ err, requestId }, 'remote evaluation download failed; retrying in a minute');
        retryAt.set(requestId, Date.now() + (remote.retryMs ?? RETRY_MS));
      } else {
        logger.error({ err, requestId }, 'remote evaluation import failed');
        await record([], 'The results could not be imported (see the API log)');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  router.post('/', policy('dev.remote'), async (req, res) => {
    const { repoUrl } = StartSchema.parse(req.body);
    if (!WORKFLOW_URL.test(repoUrl)) {
      throw new HttpError(400, 'invalid_repo_url', 'Only public GitHub or GitLab URLs');
    }
    const requestId = randomBytes(6).toString('hex');
    await github(`/actions/workflows/${encodeURIComponent(remote.workflow)}/dispatches`, {
      method: 'POST',
      body: JSON.stringify({
        ref: remote.ref,
        inputs: { repo_url: repoUrl, request_id: requestId },
      }),
    });
    res.status(202).json({ requestId });
  });

  router.get('/', policy('dev.remote'), async (_req, res) => {
    const { workflow_runs: all } = (await (
      await github(
        `/actions/workflows/${encodeURIComponent(remote.workflow)}/runs?event=workflow_dispatch&per_page=30`,
      )
    ).json()) as { workflow_runs: GitHubRun[] };
    const state = await loadState();
    const runs: RemoteRun[] = [];
    for (const run of all) {
      const m = TITLE.exec(run.display_title);
      if (!m) continue;
      const [, requestId, repoUrl] = m as unknown as [string, string, string];
      const done = state[requestId];
      if (
        run.status === 'completed' &&
        !done &&
        !inFlight.has(requestId) &&
        (retryAt.get(requestId) ?? 0) <= Date.now()
      ) {
        inFlight.add(requestId);
        void importRun(run, requestId).finally(() => inFlight.delete(requestId));
      }
      runs.push({
        requestId,
        repoUrl,
        runUrl: run.html_url,
        status: run.status,
        conclusion: run.conclusion,
        createdAt: run.created_at,
        evaluationId: done?.evaluationIds[0] ?? null,
        importing: inFlight.has(requestId),
        error: done?.error ?? null,
      });
    }
    res.json({ runs });
  });

  return router;
}
