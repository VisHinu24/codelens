/**
 * Local demo data for the score page: an evaluation scored from a bench run's saved detail
 * (benchmark/workdir/scoring/<id>.json, written by `npm run bench:scoring`), its findings
 * included so evidence links resolve. Prints the evaluator page path.
 *
 *   node --env-file=.env --import tsx benchmark/scoring-demo.ts bradtraversy-proshop-mern
 */
import { prisma } from '@codelens/db';
import { saveCategoryResults, type CategoryResult, type ScoringFinding } from '@codelens/scoring';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { benchDir } from './clone';

const repo = process.argv[2] ?? 'bradtraversy-proshop-mern';
const detail = JSON.parse(
  await readFile(join(benchDir, 'workdir', 'scoring', `${repo}.json`), 'utf8'),
) as { results: CategoryResult[]; findings: ScoringFinding[] };
const orgId = process.env.DEFAULT_ORG_ID ?? 'default';
await prisma.organization.upsert({
  where: { id: orgId },
  create: { id: orgId, name: orgId },
  update: {},
});
const sub = await prisma.submission.create({
  data: {
    orgId,
    source: 'url',
    repoUrl: `https://github.com/demo/${repo}`,
    submitterName: 'Score demo',
    evaluations: { create: { status: 'completed', finishedAt: new Date() } },
  },
  include: { evaluations: true },
});
const evaluationId = sub.evaluations[0]!.id;
// Findings keep the bench ids, so the categories' evidence links point at real rows.
const ids = new Map(detail.findings.map((f, i) => [f.id, `${evaluationId}f${i}`]));
await prisma.finding.createMany({
  data: detail.findings.map((f) => ({
    id: ids.get(f.id)!,
    evaluationId,
    module: f.module,
    category: f.category,
    severity: f.severity,
    title: f.title,
    detail: '',
    evidence: [],
    source: f.source,
    ruleId: f.ruleId ?? null,
  })),
});
const results = detail.results.map((r) => ({
  ...r,
  evidence: r.evidence.map((e) =>
    e.kind === 'finding' ? { ...e, findingId: ids.get(e.findingId) ?? e.findingId } : e,
  ),
}));
const summary = await saveCategoryResults(prisma, evaluationId, results);
console.log(`total ${summary?.total} (${summary?.band})`);
console.log(`/evaluations/${evaluationId}/score`);
await prisma.$disconnect();
