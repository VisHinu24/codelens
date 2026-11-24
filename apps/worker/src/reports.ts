/**
 * Report background jobs: PDFs, cohort re-scores and webhook deliveries. None of them touch a
 * sandbox. A PDF is printed in headless Chromium with JavaScript off and all network blocked,
 * because its content comes from evaluated projects.
 */
import type { PrismaClient } from '@codelens/db';
import {
  buildReport,
  purgeSource,
  retentionSweep,
  loadCohortRows,
  parseWebhookUrl,
  publicOnlyLookup,
  queueWebhookEvent,
  reportHtml,
  signWebhook,
  type PdfDiagrams,
} from '@codelens/report';
import { rescore } from '@codelens/scoring';
import {
  redisConnection,
  type Logger,
  type ReportsQueue,
  type SecretBox,
  type Storage,
} from '@codelens/server';
import {
  artefactKeys,
  readOrgSettings,
  REPORTS_QUEUE,
  ReportsJobSchema,
  type ReportsJob,
} from '@codelens/shared';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { request as httpsRequest } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';

export type ReportsDeps = {
  prisma: PrismaClient;
  storage: Storage;
  logger: Logger;
  reportsQueue: ReportsQueue;
  secrets?: SecretBox;
  /** Chromium or Edge to print with; otherwise an installed Edge or Chrome is used. */
  chromiumPath?: string;
};

const distFile = (specifier: string, file: string) =>
  join(dirname(fileURLToPath(import.meta.resolve(specifier))), file);

async function launchBrowser(path?: string): Promise<Browser> {
  const args = ['--disable-gpu', '--disable-dev-shm-usage'];
  if (path) return chromium.launch({ executablePath: path, args });
  for (const channel of ['msedge', 'chrome'] as const) {
    try {
      return await chromium.launch({ channel, args });
    } catch {
      // Try the next installed browser.
    }
  }
  return chromium.launch({ args });
}

async function offlineContext(browser: Browser, javaScriptEnabled: boolean) {
  const context = await browser.newContext({ javaScriptEnabled, offline: true });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    return url === 'about:blank' || url.startsWith('data:') ? route.continue() : route.abort();
  });
  return context;
}

/** Draws diagrams on a blank page, strict and sanitised. A failed one just stays out. */
async function renderDiagrams(context: BrowserContext, sources: PdfDiagrams, log: Logger) {
  const out: PdfDiagrams = { architecture: null, er: null };
  if (!sources.architecture && !sources.er) return out;
  const page = await context.newPage();
  try {
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.addScriptTag({ path: distFile('mermaid', 'mermaid.min.js') });
    await page.addScriptTag({ path: distFile('dompurify', 'purify.min.js') });
    for (const key of ['architecture', 'er'] as const) {
      const source = sources[key];
      if (!source) continue;
      try {
        out[key] = await page.evaluate(
          async ({ id, text }) => {
            const w = globalThis as unknown as {
              mermaid: {
                initialize: (c: unknown) => void;
                render: (i: string, t: string) => Promise<{ svg: string }>;
              };
              DOMPurify: { sanitize: (s: string, o: unknown) => string };
            };
            w.mermaid.initialize({
              startOnLoad: false,
              securityLevel: 'strict',
              htmlLabels: false,
              flowchart: { htmlLabels: false },
              theme: 'neutral',
            });
            const { svg } = await w.mermaid.render(id, text);
            return w.DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
          },
          { id: `pdf-${key}`, text: source },
        );
      } catch (err) {
        log.warn({ err, diagram: key }, 'diagram could not be drawn for the PDF');
      }
    }
  } catch (err) {
    log.warn({ err }, 'diagrams could not be drawn for the PDF');
  } finally {
    await page.close();
  }
  return out;
}

async function processPdf(
  deps: ReportsDeps,
  job: Extract<ReportsJob, { kind: 'pdf' }>,
  finalAttempt: boolean,
) {
  const row = await deps.prisma.reportExport.findUnique({ where: { id: job.exportId } });
  if (!row) return;
  await deps.prisma.reportExport.update({ where: { id: row.id }, data: { status: 'running' } });
  let browser: Browser | null = null;
  try {
    const report = await buildReport(
      { prisma: deps.prisma, storage: deps.storage, orgId: job.orgId },
      row.evaluationId,
      'evaluator',
    );
    if (!report) throw new UnrecoverableError('Evaluation not found');
    browser = await launchBrowser(deps.chromiumPath);
    const scratch = await offlineContext(browser, true);
    const a = report.sections.architecture.data;
    const diagrams = await renderDiagrams(
      scratch,
      { architecture: a?.diagrams.architecture ?? null, er: a?.diagrams.er ?? null },
      deps.logger,
    );
    await scratch.close();

    const print = await offlineContext(browser, false);
    const page = await print.newPage();
    await page.setContent(reportHtml(report, diagrams), { waitUntil: 'load' });
    const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
    await print.close();

    const key = `${artefactKeys(job.orgId, row.evaluationId).root}/reports/${row.contentHash}.pdf`;
    await deps.storage.upload(key, Buffer.from(pdf), 'application/pdf');
    await deps.prisma.reportExport.update({
      where: { id: row.id },
      data: { status: 'completed', storageKey: key, error: null },
    });
  } catch (err) {
    deps.logger.error({ err, exportId: row.id }, 'PDF generation failed');
    if (finalAttempt || err instanceof UnrecoverableError) {
      await deps.prisma.reportExport.update({
        where: { id: row.id },
        data: {
          status: 'failed',
          error: /executable|browser|channel/i.test(String(err))
            ? 'No Chromium or Edge browser is available on the worker (set PDF_CHROMIUM_PATH)'
            : 'The PDF could not be generated',
        },
      });
    } else {
      await deps.prisma.reportExport.update({ where: { id: row.id }, data: { status: 'queued' } });
    }
    throw err;
  } finally {
    await browser?.close().catch(() => {});
  }
}

async function processRescore(
  deps: ReportsDeps,
  job: Extract<ReportsJob, { kind: 'cohort_rescore' }>,
) {
  const row = await deps.prisma.cohortRescore.findUnique({
    where: { id: job.rescoreId },
    include: { cohort: { select: { orgId: true } } },
  });
  if (!row || row.cohort.orgId !== job.orgId || row.status === 'completed') return;
  const rows = await loadCohortRows(deps.prisma, row.cohortId);
  const ids = rows.flatMap((r) => (r.evaluationId && r.total !== null ? [r.evaluationId] : []));
  await deps.prisma.cohortRescore.update({
    where: { id: row.id },
    data: { status: 'running', total: ids.length, done: 0, failed: 0 },
  });
  let done = 0;
  let failed = 0;
  for (const id of ids) {
    try {
      await rescore(deps.prisma, id);
      done++;
    } catch (err) {
      failed++;
      deps.logger.error({ err, evaluationId: id }, 'cohort re-score failed for an evaluation');
    }
    await deps.prisma.cohortRescore.update({ where: { id: row.id }, data: { done, failed } });
  }
  await deps.prisma.cohortRescore.update({
    where: { id: row.id },
    data: { status: failed ? 'failed' : 'completed', finishedAt: new Date() },
  });
  await queueWebhookEvent({ ...deps, orgId: job.orgId }, 'cohort.rescored', {
    cohortId: row.cohortId,
    evaluations: ids.length,
    failed,
  }).catch((err) => deps.logger.warn({ err }, 'could not queue the cohort webhook'));
}

function postWebhook(url: URL, body: string, signature: string) {
  return new Promise<number>((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: 'POST',
        // Re-checks every address at connection time. Redirects are never followed.
        lookup: publicOnlyLookup as never,
        timeout: 10_000,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'user-agent': 'CodeLens-Webhook/1',
          'x-codelens-signature': signature,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('Webhook timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

async function processWebhook(
  deps: ReportsDeps,
  job: Extract<ReportsJob, { kind: 'webhook' }>,
  finalAttempt: boolean,
) {
  const d = await deps.prisma.webhookDelivery.findUnique({
    where: { id: job.deliveryId },
    include: { endpoint: true },
  });
  if (!d || d.endpoint.orgId !== job.orgId || d.status === 'completed') return;
  const url = parseWebhookUrl(d.endpoint.url);
  if (!(url instanceof URL) || !deps.secrets || !d.endpoint.enabled) {
    await deps.prisma.webhookDelivery.update({ where: { id: d.id }, data: { status: 'failed' } });
    return;
  }
  const { secret } = await deps.secrets.open(d.endpoint.secretSealed);
  const body = JSON.stringify(d.payload);
  let code: number | null = null;
  try {
    code = await postWebhook(url, body, signWebhook(secret!, Math.floor(Date.now() / 1000), body));
    if (code < 200 || code >= 300) throw new Error(`Webhook answered ${code}`);
    await deps.prisma.webhookDelivery.update({
      where: { id: d.id },
      data: { status: 'completed', responseCode: code, attempts: { increment: 1 } },
    });
  } catch (err) {
    await deps.prisma.webhookDelivery.update({
      where: { id: d.id },
      data: {
        status: finalAttempt ? 'failed' : 'running',
        responseCode: code,
        attempts: { increment: 1 },
      },
    });
    throw err;
  }
}

export async function processReportsJob(deps: ReportsDeps, job: Job<ReportsJob>) {
  const parsed = ReportsJobSchema.safeParse(job.data);
  if (!parsed.success) throw new UnrecoverableError('Invalid reports job');
  const data = parsed.data;
  const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  if (data.kind === 'pdf') return processPdf(deps, data, finalAttempt);
  if (data.kind === 'cohort_rescore') return processRescore(deps, data);
  if (data.kind === 'retention') return processRetention(deps, data.evaluationId);
  return processWebhook(deps, data, finalAttempt);
}

async function processRetention(deps: ReportsDeps, evaluationId?: string) {
  if (!evaluationId) {
    const counts = await retentionSweep(deps);
    deps.logger.info({ counts }, 'retention sweep done');
    return;
  }
  const result = await purgeSource(deps, evaluationId);
  if (!result) return;
  const row = await deps.prisma.evaluation.findUnique({
    where: { id: evaluationId },
    select: { submission: { select: { orgId: true } } },
  });
  if (row) {
    await deps.prisma.auditLog.create({
      data: {
        orgId: row.submission.orgId,
        evaluationId,
        action: 'retention.purged',
        after: { ...result, retentionDays: 0 },
      },
    });
  }
}

/** After a run: with a retention window of 0, the source goes now rather than at the sweep. */
export async function queueImmediatePurge(
  deps: { prisma: ReportsDeps['prisma']; reportsQueue?: ReportsDeps['reportsQueue'] },
  evaluationId: string,
) {
  if (!deps.reportsQueue) return;
  const row = await deps.prisma.evaluation.findUnique({
    where: { id: evaluationId },
    select: { submission: { select: { org: { select: { settings: true } } } } },
  });
  if (!row || readOrgSettings(row.submission.org.settings).sourceRetentionDays !== 0) return;
  await deps.reportsQueue.add(
    'retention',
    { kind: 'retention', evaluationId },
    { jobId: `retention-${evaluationId}` },
  );
}

export function createReportsWorker(opts: { deps: ReportsDeps; redisUrl: string; prefix: string }) {
  return new Worker<ReportsJob, void, ReportsJob['kind']>(
    REPORTS_QUEUE,
    (job) => processReportsJob(opts.deps, job),
    {
      connection: redisConnection(opts.redisUrl),
      prefix: opts.prefix,
      concurrency: 2,
    },
  );
}
