import { createAiRun, createFakeProvider } from '@codelens/ai';
import { isScored, type ProjectManifest } from '@codelens/shared';
import { describe, expect, it } from 'vitest';
import {
  buildReferenceSet,
  compareToReferences,
  fileFingerprints,
  pickRiskFiles,
  projectFingerprints,
  reviewView,
  runReview,
  tokenize,
  validateReview,
  type ReviewInput,
} from './index';

const lines = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i + 1)).join('\n');

const files: Record<string, string> = {
  'server/routes/auth.js': `const jwt = require('jsonwebtoken');\n${lines(40, (i) => `// auth line ${i}`)}`,
  'server/controllers/orderController.js': lines(320, (i) => `const v${i} = ${i};`),
  'server/routes/payment.js': `const stripe = require('stripe');\n${lines(30, (i) => `x(${i});`)}`,
  'server/utils/helpers.js': lines(60, (i) => `h${i}();`),
  'client/src/pages/Home.jsx': lines(80, (i) => `<div>${i}</div>`),
  'client/src/App.test.js': lines(50, (i) => `test(${i});`),
  'server/data/products.js': lines(400, (i) => `{ id: ${i} },`),
  'tiny.js': 'a();\n',
};

const manifest = {
  layout: 'client_server',
  frontend: { dir: 'client', tool: 'vite', language: 'js' },
  backend: { dir: 'server', entryFile: 'server/server.js', language: 'js', mongo: 'mongoose' },
  routes: [],
  apiCalls: [],
  pages: [],
  components: [],
  models: [],
} as unknown as ProjectManifest;

const input: ReviewInput = {
  manifest,
  functions: [
    {
      file: 'server/controllers/orderController.js',
      name: 'placeOrder',
      line: 100,
      lines: 60,
      complexity: 22,
    },
  ],
  importGraph: {
    'a.js': ['server/utils/helpers.js'],
    'b.js': ['server/utils/helpers.js'],
    'c.js': ['server/utils/helpers.js'],
    'd.js': ['server/utils/helpers.js'],
    'e.js': ['server/utils/helpers.js'],
  },
  lineCounts: new Map(Object.entries(files).map(([f, t]) => [f, t.split('\n').length])),
  fileText: (f) => files[f],
};

describe('risk files', () => {
  it('picks auth and payment code, the largest and most complex files, never tests or data', () => {
    const picks = pickRiskFiles(input, 4);
    const names = picks.map((p) => p.file);
    expect(names).toContain('server/routes/auth.js');
    expect(names).toContain('server/routes/payment.js');
    expect(names).toContain('server/controllers/orderController.js');
    expect(names).not.toContain('client/src/App.test.js');
    expect(names).not.toContain('server/data/products.js');
    expect(names).not.toContain('tiny.js');
    const order = picks.find((p) => p.file === 'server/controllers/orderController.js')!;
    expect(order.reasons).toEqual([
      { kind: 'large', lines: 320 },
      { kind: 'complex', function: 'placeOrder', complexity: 22 },
    ]);
  });
});

describe('review view and validation', () => {
  const risk = pickRiskFiles(input, 6).find(
    (p) => p.file === 'server/controllers/orderController.js',
  )!;
  const text = files['server/controllers/orderController.js']!;

  it('shows a whole file that fits, numbered', () => {
    const v = reviewView(risk, text, input.functions, ['Complex function: placeOrder'], 100_000);
    expect(v).toMatchObject({ partial: false, shown: [[1, 320]] });
    expect(v.text).toContain(' 100 | const v100 = 100;');
    expect(v.text).toContain('Already reported (skip these):\n- Complex function: placeOrder');
  });

  it('shows the head and the most complex function of a long file', () => {
    const v = reviewView(risk, text, input.functions, [], 1500);
    expect(v.partial).toBe(true);
    expect(v.shown).toEqual([
      [1, 25],
      [100, 159],
    ]);
    expect(v.text).toContain('… lines 26-99 not shown …');
  });

  it('keeps real findings on shown lines and rejects the rest', () => {
    const v = reviewView(risk, text, input.functions, [], 1500);
    const reply = JSON.stringify({
      findings: [
        {
          check: 'error_handling',
          severity: 'high',
          title: 'No try/catch around the save',
          detail: 'Errors crash.',
          line: 120,
          endLine: 125,
        },
        { check: 'error_handling', severity: 'high', title: 'Same line again', line: 120 },
        { check: 'naming', severity: 'low', title: 'Name on a hidden line', line: 50 },
        { check: 'naming', severity: 'low', title: 'Past the end of the file', line: 400 },
        { check: 'security', severity: 'high', title: 'Not a checklist item', line: 10 },
        { check: 'validation', severity: 'critical', title: 'Unknown severity', line: 10 },
        { check: 'dead_code', severity: 'info', title: 'No line given' },
      ],
    });
    const r = validateReview(reply, v, input.lineCounts);
    expect(r.findings).toEqual([
      expect.objectContaining({
        check: 'error_handling',
        line: 120,
        endLine: 125,
        source: 'ai',
        file: risk.file,
      }),
    ]);
    expect(r.rejected.map((x) => x.reason)).toEqual([
      'duplicate',
      'lines_not_shown',
      'line_out_of_range',
      'unknown_check',
      'unknown_severity',
      'no_line',
    ]);
    expect(validateReview('not json', v, input.lineCounts).parseError).toBeDefined();
  });
});

describe('similarity', () => {
  const tutorial = `
    const express = require('express');
    const router = express.Router();
    router.post('/api/orders', protect, async (req, res) => {
      const { orderItems, shippingAddress, paymentMethod, itemsPrice, taxPrice } = req.body;
      if (orderItems && orderItems.length === 0) {
        res.status(400);
        throw new Error('No order items');
      }
      const order = new Order({ orderItems, user: req.user._id, shippingAddress, paymentMethod, itemsPrice, taxPrice });
      const createdOrder = await order.save();
      res.status(201).json(createdOrder);
    });
    module.exports = router;`;
  const other = `
    import React, { useState } from 'react';
    export default function Counter({ start }) {
      const [count, setCount] = useState(start);
      useEffect(() => { document.title = 'Count ' + count; }, [count]);
      return <button onClick={() => setCount(count + 1)}>{count} clicks so far, keep going</button>;
    }`;

  it('ignores comments, whitespace, strings and numbers', () => {
    const a = tokenize(`const a = 'x'; // note\nconst b = 42;`).map((t) => t.t);
    const b = tokenize(`const a = "different";\n\n/* block */ const b = 7;`).map((t) => t.t);
    expect(a).toEqual(b);
  });

  it('finds a copy with changed strings and comments, and not unrelated code', () => {
    const set = buildReferenceSet([
      {
        id: 't1',
        name: 'acme/shop',
        repoUrl: 'https://github.com/acme/shop',
        commit: 'x',
        fingerprints: fileFingerprints('o.js', tutorial).map((f) => f.hash),
      },
      {
        id: 't2',
        name: 'acme/counter',
        repoUrl: 'https://github.com/acme/counter',
        commit: 'y',
        fingerprints: fileFingerprints('c.jsx', other).map((f) => f.hash),
      },
    ]);
    const copy = tutorial.replace(/'[^']*'/g, "'changed'").replace(/\n/g, '\n// student comment\n');
    const r = compareToReferences(
      projectFingerprints([{ file: 'server/orders.js', text: copy }]),
      set,
      { threshold: 0.2 },
    );
    expect(r.closest).toMatchObject({ name: 'acme/shop' });
    expect(r.closest!.similarity).toBeGreaterThan(0.9);
    const counter = r.matches.find((m) => m.name === 'acme/counter');
    expect(counter).toBeUndefined();
    // The project's own repo is never compared with itself.
    const self = compareToReferences(projectFingerprints([{ file: 'o.js', text: tutorial }]), set, {
      repoUrl: 'https://github.com/acme/shop.git',
    });
    expect(self.references).toBe(1);
  });

  it('drops fingerprints shared by many references as boilerplate', () => {
    const fps = fileFingerprints('o.js', tutorial).map((f) => f.hash);
    const set = buildReferenceSet(
      [1, 2, 3, 4].map((i) => ({
        id: `t${i}`,
        name: `r${i}`,
        repoUrl: `https://x/${i}`,
        commit: 'c',
        fingerprints: fps,
      })),
      4,
    );
    expect(set.references.every((r) => r.hashes === '')).toBe(true);
    const r = compareToReferences(projectFingerprints([{ file: 'o.js', text: tutorial }]), set);
    expect(r).toMatchObject({ projectFingerprints: 0, matches: [] });
  });
});

describe('runReview', () => {
  it('turns kept AI findings into informational, unscored M7 findings with code evidence', async () => {
    const provider = createFakeProvider((req) =>
      req.prompt.includes('server/routes/auth.js')
        ? JSON.stringify({
            findings: [
              {
                check: 'validation',
                severity: 'medium',
                title: 'req.body used unchecked',
                detail: 'Login reads email without checks.',
                line: 2,
                endLine: 3,
              },
            ],
          })
        : '{"findings": []}',
    );
    const run = createAiRun({
      provider,
      models: { small: 's', large: 'l' },
      commit: 'c',
      runInputBudget: 400_000,
      maxInputPerCall: 4500,
    });
    const r = await runReview(input, { ai: { run, maxInputPerCall: 4500 }, count: 3 });
    expect(r.review.status).toBe('completed');
    expect(r.findings).toHaveLength(1);
    const f = r.findings[0]!;
    expect(f).toMatchObject({
      module: 'M7',
      category: 'code_quality',
      severity: 'medium',
      source: 'ai',
      title: 'Validation: req.body used unchecked',
    });
    expect(isScored(f)).toBe(false);
    const ev = r.evidence.find((e) => e.id === f.evidence[0])!;
    expect(ev).toMatchObject({
      kind: 'file',
      ref: { file: 'server/routes/auth.js', line: 2, endLine: 3 },
    });
    expect(ev.kind === 'file' && ev.snippet).toContain('// auth line 1');
    expect(similarityOf(r)).toBe('No reference set loaded');
  });

  it('skips the AI part with a reason when the AI is off, and stops cleanly when it fails', async () => {
    const off = await runReview(input, { ai: { off: 'No AI provider configured' } });
    expect(off.review).toEqual({ status: 'skipped', reason: 'No AI provider configured' });
    expect(off.riskFiles.length).toBeGreaterThan(0);

    const provider = createFakeProvider(() => {
      throw new Error('Groq 503');
    });
    const run = createAiRun({
      provider,
      models: { small: 's', large: 'l' },
      commit: 'c',
      runInputBudget: 400_000,
      maxInputPerCall: 4500,
    });
    const failed = await runReview(input, { ai: { run, maxInputPerCall: 4500 } });
    expect(failed.review).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('Groq 503'),
    });
    expect(failed.findings).toEqual([]);
  });
});

describe('scoring guard', () => {
  it('never scores code-quality or M7 findings', () => {
    expect(isScored({ module: 'M2', category: 'code_quality' })).toBe(false);
    expect(isScored({ module: 'M7', category: 'security' })).toBe(false);
    expect(isScored({ module: 'M5', category: 'functionality' })).toBe(true);
  });
});

const similarityOf = (r: Awaited<ReturnType<typeof runReview>>) =>
  'skipped' in r.similarity ? r.similarity.skipped : 'ran';
