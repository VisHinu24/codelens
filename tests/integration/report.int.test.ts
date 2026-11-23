/**
 * The report read model against real Postgres and S3: what each audience receives, evidence with
 * secrets masked, partial runs, and no access across orgs.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import { buildReport, resolveEvidence } from '@codelens/report';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  storageConfigFromEnv,
} from '@codelens/server';
import {
  artefactKeys,
  makeEvidenceId,
  parseEnv,
  ServerEnvSchema,
  STAGES,
  type ReportAudience,
} from '@codelens/shared';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const orgId = env.DEFAULT_ORG_ID;
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const app = createApp({ prisma, queue, storage, logger, orgId });
const deps = { prisma, storage, orgId };

const CANARY = {
  expected: 'CANARY_EXPECTED_ANSWER',
  answer: 'CANARY_STUDENT_ANSWER',
  question: 'CANARY_VIVA_QUESTION',
  code: 'CANARY_VIVA_CODE',
  note: 'CANARY_OVERRIDE_NOTE',
  detail: 'CANARY_FINDING_DETAIL',
  stageError: 'CANARY_STAGE_ERROR',
  envValue: 'CANARY_ENV_STAND_IN',
  mockPath: 'CANARY_MOCK_PATH',
};
const PASSWORD = 'CANARY_TRACE_PASSWORD';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IkNBTkFSWSJ9.c2lnbmF0dXJlMTIz';

const now = new Date().toISOString();
const done = {
  status: 'completed',
  startedAt: now,
  finishedAt: now,
  durationMs: 10,
  artefacts: {},
};

let submissionId = '';
let evaluationId = '';
let traceEvidence = '';
let logEvidence = '';
let fileEvidence = '';

beforeAll(async () => {
  const submission = await prisma.submission.create({
    data: {
      orgId,
      submitterName: 'Report Student',
      source: 'url',
      repoUrl: 'https://github.com/acme/report',
      commitSha: 'abcdef1',
    },
  });
  submissionId = submission.id;
  const evaluation = await prisma.evaluation.create({
    data: {
      submissionId,
      status: 'completed',
      stage: 'scoring',
      runResult: 'running',
      scoreTotal: 72.5,
      scoreBand: 'good',
      scoredAt: new Date(),
      scoreSummary: {
        deterministicShare: 0.9,
        excluded: [],
        rubric: { name: 'CodeLens default', version: 1 },
        redFlags: [{ kind: 'auth_bypass', title: 'Login bypass', findingId: 'x' }],
      },
      stageStatuses: {
        ingest: done,
        static_analysis: done,
        setup: done,
        runtime: done,
        api_test: done,
        understanding: done,
        quality_review: {
          status: 'failed',
          error: CANARY.stageError,
          attempt: 2,
          startedAt: now,
          finishedAt: now,
          durationMs: 5,
        },
        viva: done,
        scoring: done,
      },
    },
  });
  evaluationId = evaluation.id;
  const keys = artefactKeys(orgId, evaluationId);

  const logKey = keys.log('boot-tier2.log');
  await storage.putText(logKey, `one\nsecret=${PASSWORD}\nthree\n`);
  await storage.putText(
    keys.apiTraces,
    `${JSON.stringify({
      routeId: 'r1',
      case: 'valid',
      at: now,
      request: {
        method: 'POST',
        url: '/api/login',
        headers: { authorization: `Bearer ${JWT}`, accept: 'application/json' },
        body: { email: 'a@b.c', password: PASSWORD },
      },
      response: {
        status: 200,
        ms: 12,
        contentType: 'application/json',
        size: 40,
        shape: {},
        body: JSON.stringify({ token: JWT, ok: true }),
        passwordLeaks: [],
        setCookie: false,
      },
      server: { events: [], logLines: [] },
    })}\n`,
  );
  traceEvidence = makeEvidenceId('api_trace', keys.apiTraces, 0);
  logEvidence = makeEvidenceId('log', logKey, 2, 2);
  fileEvidence = makeEvidenceId('file', 'server/auth.js', 12, 0);
  await storage.putJson(keys.apiFile('evidence.json'), [
    {
      id: traceEvidence,
      kind: 'api_trace',
      stage: 'api_test',
      traceKey: keys.apiTraces,
      traceIndex: 0,
      method: 'POST',
      path: '/api/login',
      status: 200,
    },
  ]);
  await storage.putJson(keys.runtimeFile('evidence.json'), [
    { id: logEvidence, kind: 'log', stage: 'runtime', logKey, lines: [2, 2] },
  ]);
  await storage.putJson(keys.staticFile('evidence.json'), [
    {
      id: fileEvidence,
      kind: 'file',
      stage: 'static_analysis',
      ref: { file: 'server/auth.js', line: 12 },
      snippet: 'User.findOne({ email, password })',
    },
  ]);
  await storage.putJson(keys.runtimeFile('run.json'), {
    status: 'running',
    label: 'Running',
    causes: [],
    boot: { tier: 2, label: 'Verified (mocked services)' },
    backend: { health: { ok: true } },
    frontend: { mode: 'dev', health: { ok: true } },
  });
  await storage.putJson(keys.runtimeFile('boot.json'), {
    env: [
      { key: 'JWT_SECRET', type: 'secret', source: 'synthesised', value: CANARY.envValue },
      { key: 'REAL_KEY', type: 'secret', source: 'evaluator', value: 'never-shown-value' },
    ],
    mocks: [
      {
        service: 'stripe',
        host: 'api.stripe.com',
        method: 'POST',
        path: `/${CANARY.mockPath}?key=abc`,
        count: 2,
      },
    ],
  });
  await storage.putJson(keys.setupFile('result.json'), {
    ok: true,
    node: '20',
    targets: [{ ok: true }],
  });
  await storage.putJson(keys.apiFile('result.json'), {
    routes: [
      {
        method: 'POST',
        path: '/api/login',
        status: 'pass',
        reason: '',
        latencyMs: 12,
        cases: [{ kind: 'valid', status: 200, trace: 0 }],
      },
    ],
  });
  await storage.putJson(keys.staticFile('report.json'), { metrics: { linesOfCode: 900 } });

  await prisma.finding.create({
    data: {
      evaluationId,
      module: 'M5',
      category: 'security',
      severity: 'critical',
      title: 'Login bypass',
      detail: CANARY.detail,
      source: 'deterministic',
      ruleId: 'api-login-bypass',
      evidence: [traceEvidence, logEvidence, fileEvidence],
    },
  });
  await prisma.score.create({
    data: {
      evaluationId,
      category: 'security',
      raw: 60,
      weight: 10,
      weighted: 7,
      rubricVersion: 1,
      overrideRaw: 70,
      overrideNote: CANARY.note,
      details: { formula: '100 minus findings', parts: [], deductions: [], evidence: [] },
    },
  });
  await prisma.vivaQuestion.create({
    data: {
      evaluationId,
      position: 1,
      question: CANARY.question,
      expectedAnswer: CANARY.expected,
      codeRef: { file: 'server/auth.js', line: 12, endLine: 12 },
      code: CANARY.code,
      difficulty: 'easy',
      studentAnswer: CANARY.answer,
      grade: 0.8,
      aiGrade: 0.8,
      aiVerdict: 'correct',
    },
  });
  await prisma.vivaSession.create({
    data: {
      evaluationId,
      tokenHash: randomUUID(),
      timeLimitSec: 600,
      status: 'graded',
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });
});

afterAll(async () => {
  await prisma.submission.deleteMany({ where: { id: submissionId } });
  await queue.obliterate({ force: true });
  await queue.close();
  storage.destroy();
  await prisma.$disconnect();
});

const report = async (a: ReportAudience) => (await buildReport(deps, evaluationId, a))!;

describe('report audiences', () => {
  it('gives the evaluator everything, with evaluator values and secrets kept out', async () => {
    const r = await report('evaluator');
    expect(r.verdict).toMatchObject({ headline: 'Runs · Good', total: 72.5, adjusted: true });
    expect(r.sections.run.data).toMatchObject({ tier: 2, tierLabel: 'Verified (mocked services)' });
    expect(r.sections.issues.data![0]).toMatchObject({ detail: CANARY.detail });
    expect(r.sections.viva.data!.questions[0]).toMatchObject({ expectedAnswer: CANARY.expected });
    expect(r.sections.api.data![0]!.traces).toEqual([{ index: 0, kind: 'valid', status: 200 }]);
    expect(r.sections.quality).toMatchObject({ state: 'failed', reason: CANARY.stageError });
    const text = JSON.stringify(r);
    expect(text).not.toContain('never-shown-value');
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(JWT);
    expect(text).not.toContain('key=abc');
    expect(text).not.toContain(`${orgId}/${evaluationId}/`);
  });

  it.each(['reviewer', 'student'] as const)('leaks no canary to a %s view', async (audience) => {
    const r = await report(audience);
    const text = JSON.stringify(r);
    const allowed = audience === 'reviewer' ? [CANARY.note] : [];
    for (const value of Object.values(CANARY)) {
      if (!allowed.includes(value)) expect(text, value).not.toContain(value);
    }
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(JWT);
    expect(text).not.toContain('never-shown-value');
    expect(text).not.toContain(traceEvidence);
    expect(text).not.toContain(logEvidence);
    expect(text).not.toContain(fileEvidence);
    expect(r.sections.run.data!.env).toEqual([]);
    expect(r.sections.viva.data!.questions).toEqual([]);
    expect(r.sections.api.data![0]!.traces).toEqual([]);
    // A source location stays, as plain text that opens nothing.
    expect(r.sections.issues.data![0]!.evidence).toEqual([
      { id: null, kind: 'file', label: 'server/auth.js:12' },
    ]);
  });

  it('hides override notes and similarity from students only', async () => {
    expect((await report('reviewer')).sections.scores.data!.categories[0]!.overrideNote).toBe(
      CANARY.note,
    );
    const student = await report('student');
    expect(student.sections.scores.data!.categories[0]).toMatchObject({
      adjusted: true,
      overrideNote: null,
    });
    expect(student.sections.quality.data!.similarity).toBeNull();
    expect(student.sections.viva.data!.percent).toBe(80);
  });
});

describe('evidence', () => {
  it('returns a trace with credentials masked', async () => {
    const res = await request(app).get(`/evaluations/${evaluationId}/evidence/${traceEvidence}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: 'api_trace', case: 'valid' });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(JWT);
    expect(text).toContain('a@b.c');
  });

  it('returns cited log lines with context, masked', async () => {
    const item = await resolveEvidence(deps, evaluationId, logEvidence);
    expect(item?.kind).toBe('log');
    if (item?.kind !== 'log') return;
    expect(item.lines.find((l) => l.cited)?.number).toBe(2);
    expect(JSON.stringify(item)).not.toContain(PASSWORD);
  });

  it('opens a request by index, and refuses bad or unknown ids', async () => {
    const ok = await request(app).get(`/evaluations/${evaluationId}/traces/0`);
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toContain(PASSWORD);
    expect((await request(app).get(`/evaluations/${evaluationId}/traces/9`)).status).toBe(404);
    expect((await request(app).get(`/evaluations/${evaluationId}/evidence/nope`)).status).toBe(400);
    const unknown = `ev_file_${'0'.repeat(14)}`;
    expect(
      (await request(app).get(`/evaluations/${evaluationId}/evidence/${unknown}`)).status,
    ).toBe(404);
  });

  it('is not reachable from another org', async () => {
    const other = createApp({ prisma, queue, storage, logger, orgId: 'org_other' });
    expect((await request(other).get(`/evaluations/${evaluationId}/report`)).status).toBe(404);
    expect(
      (await request(other).get(`/evaluations/${evaluationId}/evidence/${traceEvidence}`)).status,
    ).toBe(404);
    expect((await request(other).get(`/evaluations/${evaluationId}/traces/0`)).status).toBe(404);
  });
});

describe('partial runs', () => {
  it('renders a stopped run with an honest state per section', async () => {
    const row = await prisma.evaluation.create({
      data: {
        submissionId,
        status: 'failed',
        stage: 'setup',
        stageStatuses: {
          ingest: done,
          static_analysis: done,
          setup: {
            status: 'failed',
            error: 'Registry timed out',
            attempt: 2,
            startedAt: now,
            finishedAt: now,
            durationMs: 1,
          },
        },
      },
    });
    const r = (await buildReport(deps, row.id, 'evaluator'))!;
    expect(r.verdict.headline).toBe('Evaluation incomplete');
    expect(r.sections.run).toMatchObject({ state: 'failed', reason: 'Registry timed out' });
    expect(r.sections.scores).toMatchObject({ state: 'pending', data: null });
    expect(r.sections.issues.state).toBe('completed');
    const student = (await buildReport(deps, row.id, 'student'))!;
    expect(student.sections.run.reason).toBe('This step failed.');
  });

  it.each(STAGES)('builds every view for a run stopped at %s', async (stopped) => {
    const at = STAGES.indexOf(stopped);
    const row = await prisma.evaluation.create({
      data: {
        submissionId,
        status: 'failed',
        stage: stopped,
        stageStatuses: Object.fromEntries([
          ...STAGES.slice(0, at).map((s) => [s, done]),
          [
            stopped,
            {
              status: 'failed',
              error: CANARY.stageError,
              attempt: 1,
              startedAt: now,
              finishedAt: now,
              durationMs: 1,
            },
          ],
        ]),
      },
    });
    for (const audience of ['evaluator', 'reviewer', 'student'] as const) {
      const r = (await buildReport(deps, row.id, audience))!;
      expect(r.verdict.headline).toBe('Evaluation incomplete');
      expect(r.stages[at]!.state).toBe('failed');
      expect(r.stages.slice(at + 1).every((s) => s.state === 'pending')).toBe(true);
      if (audience !== 'evaluator') expect(JSON.stringify(r)).not.toContain(CANARY.stageError);
    }
  });
});
