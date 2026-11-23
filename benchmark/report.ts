/**
 * Phase 14 release checks over every stored evaluation:
 *   - all three audience views build,
 *   - every finding's evidence resolves,
 *   - shared views carry no evaluator-only fields,
 *   - the PDF's HTML and the cohort CSV show the same totals as the report.
 *
 *   npm run bench:report
 */
import { prisma } from '@codelens/db';
import {
  buildReport,
  cohortCsv,
  loadCohortRows,
  reportHtml,
  resolveEvidence,
} from '@codelens/report';
import { createStorage, storageConfigFromEnv } from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';

const env = parseEnv(ServerEnvSchema, process.env);
const storage = createStorage(storageConfigFromEnv(env));
const deps = { prisma, storage, orgId: env.DEFAULT_ORG_ID };

const problems: string[] = [];
let evaluations = 0;
let citations = 0;

const rows = await prisma.evaluation.findMany({
  where: { submission: { orgId: deps.orgId } },
  select: { id: true, findings: { select: { evidence: true } } },
});

for (const row of rows) {
  evaluations++;
  const [evaluator, reviewer, student] = await Promise.all([
    buildReport(deps, row.id, 'evaluator'),
    buildReport(deps, row.id, 'reviewer'),
    buildReport(deps, row.id, 'student'),
  ]);
  if (!evaluator || !reviewer || !student) {
    problems.push(`${row.id}: a view did not build`);
    continue;
  }

  for (const id of new Set(row.findings.flatMap((f) => f.evidence as string[]))) {
    citations++;
    if (!(await resolveEvidence(deps, row.id, id))) problems.push(`${row.id}: ${id} unavailable`);
  }

  for (const view of [reviewer, student]) {
    const s = view.sections;
    if (s.viva.data?.questions.length) problems.push(`${row.id}: viva in ${view.audience} view`);
    if (s.run.data?.env.length) problems.push(`${row.id}: env in ${view.audience} view`);
    if (s.api.data?.some((r) => r.traces.length)) {
      problems.push(`${row.id}: traces in ${view.audience} view`);
    }
    const findings = [...(s.issues.data ?? []), ...(s.quality.data?.findings ?? [])];
    if (findings.some((f) => f.detail !== null || f.evidence.some((x) => x.id !== null))) {
      problems.push(`${row.id}: finding detail or evidence id in ${view.audience} view`);
    }
  }

  const total = evaluator.verdict.total;
  if (
    total !== null &&
    !reportHtml(evaluator, { architecture: null, er: null }).includes(total.toFixed(1))
  ) {
    problems.push(`${row.id}: PDF total differs from the report`);
  }
}

const cohorts = await prisma.cohort.findMany({ where: { orgId: deps.orgId } });
for (const cohort of cohorts) {
  const table = await loadCohortRows(prisma, cohort.id);
  const csv = cohortCsv(table, 'grades');
  for (const r of table) {
    if (r.total !== null && !csv.includes(String(r.total))) {
      problems.push(`${cohort.id}: CSV is missing the total of ${r.submissionId}`);
    }
    if (r.evaluationId && r.total !== null) {
      const report = await buildReport(deps, r.evaluationId, 'evaluator');
      if (report?.verdict.total !== r.total) {
        problems.push(`${r.evaluationId}: cohort total differs from the report`);
      }
    }
  }
}

console.log(
  `${evaluations} evaluations, ${citations} citations, ${cohorts.length} cohorts, ${problems.length} problems`,
);
for (const p of problems.slice(0, 40)) console.log(`  ${p}`);
storage.destroy();
await prisma.$disconnect();
process.exitCode = problems.length ? 1 : 0;
