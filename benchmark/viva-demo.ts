/**
 * Local demo data for the viva pages: an evaluation holding the questions a live bench run
 * wrote for one repo (benchmark/workdir/viva/<id>.json). Prints the evaluator page path.
 *
 *   node --env-file=.env --import tsx benchmark/viva-demo.ts bradtraversy-proshop-mern
 */
import { prisma } from '@codelens/db';
import type { VivaResult } from '@codelens/viva';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { benchDir } from './clone';

const repo = process.argv[2] ?? 'bradtraversy-proshop-mern';
const r = JSON.parse(
  await readFile(join(benchDir, 'workdir', 'viva', `${repo}.json`), 'utf8'),
) as VivaResult;
if (r.status !== 'completed') throw new Error(`${repo}: viva ${r.status}`);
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
    submitterName: 'Viva demo',
    evaluations: { create: { status: 'completed', finishedAt: new Date() } },
  },
  include: { evaluations: true },
});
const evaluationId = sub.evaluations[0]!.id;
await prisma.vivaQuestion.createMany({
  data: r.questions.map((q) => ({
    evaluationId,
    position: q.position,
    kind: q.kind,
    difficulty: q.difficulty,
    question: q.question,
    expectedAnswer: q.expectedAnswer,
    codeRef: q.codeRef,
    context: q.context ?? '',
    code: q.code,
  })),
});
console.log(`/evaluations/${evaluationId}/viva`);
await prisma.$disconnect();
