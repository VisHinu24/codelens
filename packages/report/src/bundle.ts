/**
 * Moves finished evaluations between CodeLens installs: the rows that make up each report and
 * the stored files they point at. Used in development to bring an evaluation run on a gVisor
 * host (GitHub Actions) into a local install, without replacing anything already there.
 *
 * A bundle is a folder: `bundle.json` plus `objects/<n>.bin`, one per stored file.
 */
import { Prisma, type PrismaClient } from '@codelens/db';
import type { Storage } from '@codelens/server';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const BUNDLE_VERSION = 1;

/** Insert order: every table after the ones it references. */
const TABLES = [
  'Rubric',
  'Submission',
  'Evaluation',
  'Feature',
  'Finding',
  'Endpoint',
  'Score',
  'VivaQuestion',
  'AuditLog',
  'ReportExport',
] as const;
type Table = (typeof TABLES)[number];
type Row = Record<string, unknown>;

/** Columns that point at users or cohorts of the source install: always cleared on import. */
const LOCAL_ONLY: Partial<Record<Table, Row>> = {
  Submission: { cohortId: null, createdById: null },
  Score: { overriddenById: null },
  VivaQuestion: { overriddenById: null },
  AuditLog: { actorId: null },
};

export type Bundle = {
  version: typeof BUNDLE_VERSION;
  orgId: string;
  exportedAt: string;
  evaluationIds: string[];
  tables: Record<Table, Row[]>;
  objects: Array<{ key: string; file: string; contentType: string }>;
};

const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Checks the shape of a bundle read from disk; throws on anything unexpected. */
export function parseBundle(raw: unknown): Bundle {
  const fail = (what: string): never => {
    throw new Error(`Not a CodeLens evaluation bundle: ${what}`);
  };
  if (!isRow(raw)) return fail('not an object');
  if (raw.version !== BUNDLE_VERSION) fail(`version ${String(raw.version)}`);
  if (!str(raw.orgId, 64) || typeof raw.exportedAt !== 'string') fail('org or date');
  const ids = raw.evaluationIds;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    !ids.every((i) => /^[a-z0-9]{20,40}$/.test(String(i)))
  ) {
    fail('evaluation ids');
  }
  if (!isRow(raw.tables)) return fail('tables');
  for (const t of TABLES) {
    const rows = raw.tables[t];
    if (!Array.isArray(rows) || !rows.every(isRow)) fail(`table ${t}`);
  }
  if (Object.keys(raw.tables).some((t) => !(TABLES as readonly string[]).includes(t))) {
    fail('unknown table');
  }
  if (!Array.isArray(raw.objects)) return fail('objects');
  for (const o of raw.objects) {
    if (
      !isRow(o) ||
      !str(o.key, 1024) ||
      !/^objects\/\d+\.bin$/.test(String(o.file)) ||
      !str(o.contentType, 200)
    ) {
      fail('object entry');
    }
  }
  return raw as Bundle;
}

// Prisma delegates by model name, e.g. prisma.vivaQuestion for VivaQuestion.
type Delegate = {
  findMany(args: unknown): Promise<Row[]>;
  createMany(args: { data: Row[]; skipDuplicates: boolean }): Promise<{ count: number }>;
};
const delegate = (db: PrismaClient | Prisma.TransactionClient, table: Table) =>
  (db as unknown as Record<string, Delegate>)[table[0]!.toLowerCase() + table.slice(1)]!;

/** Writes the given evaluations of an org (all of them when no ids are given) to `dir`. */
export async function exportBundle(opts: {
  prisma: PrismaClient;
  storage: Storage;
  orgId: string;
  dir: string;
  evaluationIds?: string[];
}): Promise<Bundle> {
  const { prisma, storage, orgId, dir } = opts;
  const evaluations = await prisma.evaluation.findMany({
    where: {
      submission: { orgId },
      ...(opts.evaluationIds ? { id: { in: opts.evaluationIds } } : {}),
    },
  });
  if (!evaluations.length) throw new Error('No evaluations to export');
  const ids = evaluations.map((e) => e.id);
  const byEvaluation = { where: { evaluationId: { in: ids } } };

  const tables: Record<Table, Row[]> = {
    Rubric: await prisma.rubric.findMany({
      where: { id: { in: evaluations.flatMap((e) => (e.rubricId ? [e.rubricId] : [])) } },
    }),
    // Cohorts, users and re-run links belong to the source install, so they are left out.
    Submission: (
      await prisma.submission.findMany({
        where: { id: { in: evaluations.map((e) => e.submissionId) } },
      })
    ).map((s) => ({ ...s, cohortId: null, createdById: null })),
    Evaluation: evaluations.map((e) => ({
      ...e,
      rerunOfId: e.rerunOfId && ids.includes(e.rerunOfId) ? e.rerunOfId : null,
    })),
    Feature: await prisma.feature.findMany(byEvaluation),
    Finding: await prisma.finding.findMany(byEvaluation),
    Endpoint: await prisma.endpoint.findMany(byEvaluation),
    Score: (await prisma.score.findMany(byEvaluation)).map((s) => ({ ...s, overriddenById: null })),
    VivaQuestion: (await prisma.vivaQuestion.findMany(byEvaluation)).map((q) => ({
      ...q,
      overriddenById: null,
    })),
    AuditLog: (await prisma.auditLog.findMany(byEvaluation)).map((a) => ({ ...a, actorId: null })),
    ReportExport: await prisma.reportExport.findMany(byEvaluation),
  };

  const keys = new Set<string>();
  for (const id of ids) for (const key of await storage.list(`${orgId}/${id}/`)) keys.add(key);
  for (const r of tables.ReportExport) if (typeof r.storageKey === 'string') keys.add(r.storageKey);

  await mkdir(join(dir, 'objects'), { recursive: true });
  const objects: Bundle['objects'] = [];
  for (const key of keys) {
    if (!(await storage.exists(key))) continue;
    const file = `objects/${objects.length}.bin`;
    await writeFile(join(dir, file), await storage.getBytes(key));
    objects.push({ key, file, contentType: await storage.contentType(key) });
  }

  const bundle: Bundle = {
    version: BUNDLE_VERSION,
    orgId,
    exportedAt: new Date().toISOString(),
    evaluationIds: ids,
    tables,
    objects,
  };
  await writeFile(join(dir, 'bundle.json'), JSON.stringify(bundle));
  return bundle;
}

/** Turns JSON values back into what Prisma expects: dates, and database NULL for empty Json. */
function reviveRow(table: Table, row: Row): Row {
  const model = Prisma.dmmf.datamodel.models.find((m) => m.name === table)!;
  const out: Row = {};
  for (const field of model.fields) {
    if (field.kind === 'object' || !(field.name in row)) continue;
    const value = row[field.name];
    if (field.type === 'DateTime' && typeof value === 'string') out[field.name] = new Date(value);
    else if (field.type === 'Json' && value === null) out[field.name] = Prisma.DbNull;
    else out[field.name] = value;
  }
  return out;
}

/**
 * Adds a bundle's evaluations to this install. Rows and files that already exist are kept, so
 * importing the same bundle twice changes nothing. The org must match: stored keys contain it.
 */
export async function importBundle(opts: {
  prisma: PrismaClient;
  storage: Storage;
  orgId: string;
  dir: string;
}): Promise<{ evaluationIds: string[]; rows: number; files: number }> {
  const { prisma, storage, orgId, dir } = opts;
  const bundle = parseBundle(JSON.parse(await readFile(join(dir, 'bundle.json'), 'utf8')));
  if (bundle.orgId !== orgId) {
    throw new Error(`The bundle belongs to org ${bundle.orgId}, not ${orgId}`);
  }
  const ids = new Set(bundle.evaluationIds);
  for (const table of TABLES) {
    for (const row of bundle.tables[table]) {
      const owner = table === 'Evaluation' ? row.id : row.evaluationId;
      if (
        (table !== 'Rubric' && table !== 'Submission' && !ids.has(String(owner))) ||
        ('orgId' in row && row.orgId !== orgId)
      ) {
        throw new Error(`The bundle has a ${table} row outside its evaluations`);
      }
    }
  }
  const pdfKeys = new Set(bundle.tables.ReportExport.map((r) => r.storageKey));
  for (const o of bundle.objects) {
    const [org, evaluation] = o.key.split('/');
    if (o.key.includes('..') || (!(org === orgId && ids.has(evaluation!)) && !pdfKeys.has(o.key))) {
      throw new Error(`The bundle has a file outside its evaluations: ${o.key}`);
    }
  }

  for (const o of bundle.objects) {
    await storage.upload(o.key, await readFile(join(dir, o.file)), o.contentType);
  }

  const rows = await prisma.$transaction(async (tx) => {
    let count = 0;
    for (const table of TABLES) {
      // Users, cohorts and re-run links belong to the source install; an older bundle may still
      // carry them, and they would break the foreign keys here.
      let data = bundle.tables[table].map((r) => ({
        ...reviveRow(table, r),
        ...LOCAL_ONLY[table],
      }));
      if (table === 'Evaluation') {
        // A rubric whose name and version already exist here under another id was skipped.
        const known = new Set(
          (
            await tx.rubric.findMany({
              where: { id: { in: data.map((e) => e.rubricId as string).filter(Boolean) } },
              select: { id: true },
            })
          ).map((r) => r.id),
        );
        data = data.map((e) => ({
          ...e,
          rubricId: e.rubricId && known.has(e.rubricId as string) ? e.rubricId : null,
        }));
      }
      if (data.length) {
        count += (await delegate(tx, table).createMany({ data, skipDuplicates: true })).count;
      }
    }
    return count;
  });

  return { evaluationIds: bundle.evaluationIds, rows, files: bundle.objects.length };
}
