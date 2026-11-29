import { makeEvidenceId, type ProjectManifest } from '@codelens/shared';
import { describe, expect, it } from 'vitest';
import {
  AiBudgetError,
  aiConfigFromEnv,
  buildDigest,
  createAiRun,
  createAnthropicProvider,
  createFakeProvider,
  createGroqProvider,
  definePrompt,
  digestChunks,
  memoryCache,
  modelFor,
  normalizeRefPath,
  parseWait,
  PROMPTS,
  validateClaim,
  validateReply,
  type ValidationContext,
} from './index';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const groqOk = (text: string) =>
  json(200, {
    model: 'openai/gpt-oss-120b',
    choices: [{ message: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 50, completion_tokens: 10 },
  });

const req = { model: 'openai/gpt-oss-120b', system: 's', prompt: 'p', maxOutputTokens: 100 };

describe('parseWait', () => {
  it('reads Groq and HTTP wait formats', () => {
    expect(parseWait('2')).toBe(2000);
    expect(parseWait('2.122s')).toBe(2122);
    expect(parseWait('1m26.4s')).toBe(86_400);
    expect(parseWait('450ms')).toBe(450);
    expect(parseWait('soon')).toBeNull();
    expect(parseWait(null)).toBeNull();
  });
});

describe('Groq provider', () => {
  it('sends temperature 0 and a fixed seed, and maps the reply', async () => {
    const bodies: Record<string, unknown>[] = [];
    const p = createGroqProvider({
      apiKey: 'k',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return groqOk('{"claims":[]}');
      },
    });
    const res = await p.complete({ ...req, json: true });
    expect(bodies[0]).toMatchObject({
      temperature: 0,
      seed: 0,
      max_completion_tokens: 100,
      response_format: { type: 'json_object' },
    });
    expect(res).toMatchObject({
      text: '{"claims":[]}',
      stop: 'end',
      usage: { inputTokens: 50, outputTokens: 10 },
    });
  });

  it('waits the time Groq asks for on a 429, then retries', async () => {
    const waits: number[] = [];
    let n = 0;
    const p = createGroqProvider({
      apiKey: 'k',
      sleep: async (ms) => void waits.push(ms),
      fetch: async () =>
        n++ === 0
          ? json(429, { error: { message: 'rate limited' } }, { 'retry-after': '3' })
          : groqOk('ok'),
    });
    expect((await p.complete(req)).text).toBe('ok');
    expect(waits).toEqual([3250]);
  });

  it('hands on a reply Groq refused as invalid JSON, marked so it is never cached', async () => {
    const p = createGroqProvider({
      apiKey: 'k',
      fetch: async () =>
        json(400, {
          error: {
            message: 'Failed to validate JSON',
            code: 'json_validate_failed',
            failed_generation: '{"claims": [',
          },
        }),
    });
    expect(await p.complete({ ...req, json: true })).toMatchObject({
      text: '{"claims": [',
      stop: 'invalid_json',
    });
  });

  it('passes the effort as reasoning_effort', async () => {
    const bodies: Record<string, unknown>[] = [];
    const p = createGroqProvider({
      apiKey: 'k',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return groqOk('x');
      },
    });
    await p.complete({ ...req, effort: 'low' });
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'low' });
  });

  it('does not retry a 400', async () => {
    let n = 0;
    const p = createGroqProvider({
      apiKey: 'k',
      sleep: async () => {},
      fetch: async () => {
        n++;
        return json(400, { error: { message: 'bad model' } });
      },
    });
    await expect(p.complete(req)).rejects.toThrow('Groq 400: bad model');
    expect(n).toBe(1);
  });
});

describe('Claude provider', () => {
  it('maps a Messages API reply (text blocks, usage, stop reason)', async () => {
    const p = createAnthropicProvider({
      apiKey: 'k',
      maxRetries: 0,
      fetch: async () =>
        json(200, {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [{ type: 'text', text: 'hello' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 20, output_tokens: 5 },
        }),
    });
    expect(await p.complete({ ...req, model: 'claude-haiku-5-5' })).toMatchObject({
      text: 'hello',
      stop: 'end',
      usage: { inputTokens: 20, outputTokens: 5 },
    });
  });
});

describe('routing and config', () => {
  it('sends bulk tasks to the small model and architecture/review/viva to the large one', () => {
    const models = { small: 'S', large: 'L' };
    expect(modelFor(models, 'file_summary')).toBe('S');
    expect(modelFor(models, 'request_generation')).toBe('S');
    for (const t of ['architecture', 'feature_map', 'quality_review', 'viva'] as const)
      expect(modelFor(models, t)).toBe('L');
  });

  it('uses Groq when its key is set, and is off otherwise', () => {
    expect(aiConfigFromEnv({})).toMatchObject({ provider: 'none' });
    expect(aiConfigFromEnv({ GROQ_API_KEY: 'gsk_x' })).toMatchObject({
      provider: 'groq',
      models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
      runInputBudget: 400_000,
      maxInputPerCall: 4500,
    });
    expect(aiConfigFromEnv({ AI_PROVIDER: 'anthropic' })).toMatchObject({
      provider: 'anthropic',
      models: { large: 'claude-opus-5-5' },
    });
    expect(() => aiConfigFromEnv({ AI_PROVIDER: 'groq' })).toThrow('GROQ_API_KEY');
  });

  it('stays off in production until zero data retention is confirmed', () => {
    const prod = { NODE_ENV: 'production', GROQ_API_KEY: 'gsk_x' };
    expect(aiConfigFromEnv(prod)).toMatchObject({
      provider: 'none',
      reason: expect.stringContaining('zero-data-retention'),
    });
    expect(aiConfigFromEnv({ ...prod, AI_ZERO_DATA_RETENTION: 'confirmed' })).toMatchObject({
      provider: 'groq',
    });
    // Development is unaffected.
    expect(aiConfigFromEnv({ GROQ_API_KEY: 'gsk_x' })).toMatchObject({ provider: 'groq' });
  });
});

describe('AI run: cache, budget, ledger', () => {
  const opts = { models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' } };

  it('serves the same commit + prompt + input from the cache with no second call', async () => {
    const provider = createFakeProvider(() => '{"claims":[]}');
    const cache = memoryCache();
    const run = () =>
      createAiRun({
        ...opts,
        provider,
        cache,
        commit: 'abc123',
        runInputBudget: 400_000,
        maxInputPerCall: 6000,
      });
    const a = await run().ask(PROMPTS.projectOverview, 'digest');
    const second = run();
    const b = await second.ask(PROMPTS.projectOverview, 'digest');
    expect(provider.calls).toHaveLength(1);
    expect([a.cached, b.cached]).toEqual([false, true]);
    expect(b.text).toBe(a.text);
    expect(second.usage()).toMatchObject({ calls: 1, cachedCalls: 1, costUsd: 0, inputTokens: 0 });
  });

  it('misses the cache for another commit, model or prompt version', async () => {
    const provider = createFakeProvider(() => 'x');
    const cache = memoryCache();
    const base = { ...opts, provider, cache, runInputBudget: 400_000, maxInputPerCall: 6000 };
    await createAiRun({ ...base, commit: 'c1' }).ask(PROMPTS.projectOverview, 'in');
    await createAiRun({ ...base, commit: 'c2' }).ask(PROMPTS.projectOverview, 'in');
    const v2 = definePrompt({ ...PROMPTS.projectOverview, version: 2 });
    await createAiRun({ ...base, commit: 'c1' }).ask(v2, 'in');
    await createAiRun({ ...base, commit: 'c1', models: { small: 'a', large: 'b' } }).ask(
      PROMPTS.projectOverview,
      'in',
    );
    expect(provider.calls).toHaveLength(4);
  });

  it('does not cache a cut-off reply', async () => {
    const provider = createFakeProvider(() => ({ text: '{"cla', stop: 'length' }));
    const cache = memoryCache();
    const base = {
      ...opts,
      provider,
      cache,
      commit: 'c',
      runInputBudget: 400_000,
      maxInputPerCall: 6000,
    };
    await createAiRun(base).ask(PROMPTS.projectOverview, 'in');
    await createAiRun(base).ask(PROMPTS.projectOverview, 'in');
    expect(provider.calls).toHaveLength(2);
  });

  it('refuses a call over the per-call limit or the run budget, before sending it', async () => {
    const provider = createFakeProvider(() => 'x');
    const big = 'x'.repeat(30_000);
    const run = createAiRun({
      ...opts,
      provider,
      commit: 'c',
      runInputBudget: 400_000,
      maxInputPerCall: 6000,
    });
    await expect(run.ask(PROMPTS.projectOverview, big)).rejects.toBeInstanceOf(AiBudgetError);

    const small = createAiRun({
      ...opts,
      provider,
      commit: 'c',
      runInputBudget: 1500,
      maxInputPerCall: 6000,
    });
    await small.ask(PROMPTS.projectOverview, 'a'.repeat(2000));
    await expect(small.ask(PROMPTS.projectOverview, 'b'.repeat(2000))).rejects.toThrow(
      'Run input budget reached',
    );
    expect(provider.calls).toHaveLength(1);
  });

  it('tracks tokens and list-price cost per model', async () => {
    const provider = createFakeProvider(() => ({ text: 'y', outputTokens: 1000 }));
    const run = createAiRun({
      ...opts,
      provider,
      commit: 'c',
      runInputBudget: 400_000,
      maxInputPerCall: 6000,
    });
    await run.ask(PROMPTS.projectOverview, 'z'.repeat(4000));
    const u = run.usage();
    expect(u.byModel['openai/gpt-oss-120b']).toMatchObject({ calls: 1, outputTokens: 1000 });
    const expected = (u.inputTokens * 0.15 + 1000 * 0.6) / 1_000_000;
    expect(u.costUsd).toBeCloseTo(expected, 6);
    expect(u.unpricedCalls).toBe(0);
  });
});

describe('evidence validator', () => {
  const real = makeEvidenceId('file', 'server/routes/auth.js', 12, 20);
  const ctx: ValidationContext = {
    evidenceIds: new Set([real]),
    lineCounts: new Map([
      ['server/routes/auth.js', 40],
      ['client/src/App.jsx', 10],
    ]),
  };
  const reasons = (claim: unknown) => {
    const r = validateClaim(claim, ctx);
    return r.ok ? [] : r.rejected.problems.map((p) => p.reason);
  };

  it('accepts real citations and labels the claim source: ai', () => {
    const r = validateClaim(
      {
        statement: 'Login lives in the auth router.',
        evidence: [real],
        refs: [{ file: './server/routes/auth.js', line: 12, endLine: 20 }],
      },
      ctx,
    );
    expect(r).toEqual({
      ok: true,
      claim: {
        statement: 'Login lives in the auth router.',
        evidence: [real],
        refs: [{ file: 'server/routes/auth.js', line: 12, endLine: 20 }],
        source: 'ai',
      },
    });
  });

  it('rejects each kind of made-up citation', () => {
    const s = 'A claim.';
    expect(reasons({ statement: s })).toEqual(['no_citation']);
    expect(reasons({ statement: s, evidence: ['ev_file_00000000000000'] })).toEqual([
      'unknown_evidence_id',
    ]);
    expect(reasons({ statement: s, evidence: ['ev_file_123'] })).toEqual(['malformed_evidence_id']);
    expect(reasons({ statement: s, refs: [{ file: 'server/routes/users.js' }] })).toEqual([
      'unknown_file',
    ]);
    expect(reasons({ statement: s, refs: [{ file: '../etc/passwd' }] })).toEqual(['bad_path']);
    expect(reasons({ statement: s, refs: [{ file: '/server/routes/auth.js' }] })).toEqual([
      'bad_path',
    ]);
    expect(reasons({ statement: s, refs: [{ file: 'server\\routes\\auth.js' }] })).toEqual([
      'bad_path',
    ]);
    expect(reasons({ statement: s, refs: [{ file: 'server/routes/auth.js', line: 41 }] })).toEqual([
      'line_out_of_range',
    ]);
    expect(reasons({ statement: s, refs: [{ file: 'server/routes/auth.js', line: 0 }] })).toEqual([
      'line_out_of_range',
    ]);
    expect(reasons({ statement: s, refs: [{ file: 'server/routes/auth.js', line: 2.5 }] })).toEqual(
      ['line_out_of_range'],
    );
    expect(
      reasons({ statement: s, refs: [{ file: 'server/routes/auth.js', line: 20, endLine: 12 }] }),
    ).toEqual(['bad_line_range']);
    expect(
      reasons({ statement: s, refs: [{ file: 'server/routes/auth.js', line: 30, endLine: 99 }] }),
    ).toEqual(['bad_line_range']);
    expect(
      reasons({ statement: s, refs: [{ file: 'server/routes/auth.js', endLine: 5 }] }),
    ).toEqual(['bad_line_range']);
    expect(reasons({ statement: '  ', evidence: [real] })).toEqual(['empty_statement']);
    expect(reasons({ statement: 1 })).toEqual(['malformed']);
  });

  it('reads "line": null as no line', () => {
    expect(
      reasons({
        statement: 'x',
        refs: [{ file: 'client/src/App.jsx', line: null, endLine: null }],
      }),
    ).toEqual([]);
  });

  it('rejects a claim that mixes a real citation with a made-up one', () => {
    expect(reasons({ statement: 'x', evidence: [real, 'ev_log_aaaaaaaaaaaaaa'] })).toEqual([
      'unknown_evidence_id',
    ]);
  });

  it('parses a fenced JSON reply and reports a reply that is not JSON', () => {
    const text =
      '```json\n{"claims":[{"statement":"ok","refs":[{"file":"client/src/App.jsx","line":3}]},{"statement":"bad","refs":[{"file":"nope.js"}]}]}\n```';
    const r = validateReply(text, ctx);
    expect(r.accepted).toHaveLength(1);
    expect(r.rejected).toHaveLength(1);
    expect(validateReply('I could not do it', ctx).parseError).toMatch(/No JSON/);
  });

  it('normalises only safe relative paths', () => {
    expect(normalizeRefPath('./a/b.js')).toBe('a/b.js');
    expect(normalizeRefPath('a//b.js')).toBeNull();
    expect(normalizeRefPath('C:/x.js')).toBeNull();
    expect(normalizeRefPath('file:///x.js')).toBeNull();
  });
});

describe('digest', () => {
  const manifest = {
    layout: 'single_package',
    backend: { dir: '.', entryFile: 'server.js', language: 'javascript', mongo: 'mongoose' },
    routes: [
      {
        id: 'r1',
        method: 'POST',
        path: '/api/login',
        middleware: [],
        handler: { file: 'routes/auth.js', line: 5 },
        declaredAt: { file: 'routes/auth.js', line: 5 },
        mounted: true,
      },
    ],
    models: [
      {
        id: 'm1',
        name: 'User',
        fields: [{ name: 'email', type: 'String', required: true, unique: true, validators: [] }],
        location: { file: 'models/User.js', line: 3 },
      },
    ],
    pages: [],
    apiCalls: [],
  } as unknown as ProjectManifest;
  const input = {
    manifest,
    functions: [{ file: 'routes/auth.js', name: 'login', line: 5, lines: 10, complexity: 2 }],
    importGraph: { 'routes/auth.js': ['models/User.js'] },
    lineCounts: new Map([
      ['routes/auth.js', 30],
      ['models/User.js', 12],
    ]),
    evidence: [
      {
        id: makeEvidenceId('file', 'routes/auth.js', 5, 0),
        kind: 'file' as const,
        stage: 'static_analysis',
        ref: { file: 'routes/auth.js', line: 5 },
        summary: 'Password compared in plain text',
      },
    ],
  };

  it('lists files with their functions, routes, models and evidence IDs', () => {
    const d = buildDigest(input);
    const all = digestChunks(d, 6000).join('\n');
    expect(all).toContain('## routes/auth.js (30 lines)');
    expect(all).toContain('functions: login 5-14');
    expect(all).toContain('route: POST /api/login @5');
    expect(all).toContain('model: User @3 {email:String! unique}');
    expect(all).toContain(
      `${input.evidence[0]!.id} [file] routes/auth.js:5 — Password compared in plain text`,
    );
  });

  it('splits into chunks under the limit, each with the header', () => {
    const d = buildDigest(input);
    const chunks = digestChunks(d, 60);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.startsWith('# Project digest')).toBe(true);
  });
});
