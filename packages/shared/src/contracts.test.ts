import { describe, expect, it } from 'vitest';
import {
  artefactKeys,
  DEFAULT_RUBRIC,
  EvidenceBundleSchema,
  FindingSchema,
  findMissingEvidence,
  makeEvidenceId,
  ProjectManifestSchema,
  RubricWeightsSchema,
  StageStatusSchema,
  type Finding,
} from './index';

describe('makeEvidenceId', () => {
  it('is stable for the same input', () => {
    expect(makeEvidenceId('file', 'server/routes/auth.js', 12, 30)).toBe(
      makeEvidenceId('file', 'server/routes/auth.js', 12, 30),
    );
  });

  it('differs for different inputs and kinds', () => {
    const a = makeEvidenceId('file', 'a.js', 1);
    expect(a).not.toBe(makeEvidenceId('file', 'a.js', 2));
    expect(a).not.toBe(makeEvidenceId('log', 'a.js', 1));
    expect(a).toMatch(/^ev_file_[0-9a-f]{14}$/);
  });
});

const fileEvidence = {
  id: makeEvidenceId('file', 'server/index.js', 4),
  kind: 'file' as const,
  stage: 'static_analysis',
  ref: { file: 'server/index.js', line: 4 },
};

describe('EvidenceBundle', () => {
  it('rejects duplicate ids', () => {
    const result = EvidenceBundleSchema.safeParse({
      evaluationId: 'e1',
      items: [fileEvidence, fileEvidence],
    });
    expect(result.success).toBe(false);
  });
});

describe('Finding', () => {
  const finding: Finding = {
    id: 'f1',
    module: 'M2',
    category: 'security',
    severity: 'critical',
    title: 'CORS allows any origin',
    detail: 'app.use(cors()) with no origin list',
    evidence: [fileEvidence.id],
    source: 'deterministic',
  };

  it('requires at least one evidence id', () => {
    expect(FindingSchema.safeParse({ ...finding, evidence: [] }).success).toBe(false);
    expect(FindingSchema.safeParse(finding).success).toBe(true);
  });

  it('reports citations missing from the bundle', () => {
    const bundle = EvidenceBundleSchema.parse({ evaluationId: 'e1', items: [fileEvidence] });
    expect(findMissingEvidence(finding, bundle)).toEqual([]);
    const fake = makeEvidenceId('file', 'does/not/exist.js');
    expect(findMissingEvidence({ ...finding, evidence: [fake] }, bundle)).toEqual([fake]);
  });
});

describe('StageStatus', () => {
  it('requires a reason when skipped', () => {
    expect(StageStatusSchema.safeParse({ status: 'skipped' }).success).toBe(false);
    expect(StageStatusSchema.safeParse({ status: 'skipped', reason: 'No viva' }).success).toBe(
      true,
    );
  });
});

describe('ProjectManifest', () => {
  it('accepts a minimal split-folder MERN manifest', () => {
    const result = ProjectManifestSchema.safeParse({
      schemaVersion: 1,
      source: { type: 'url', repoUrl: 'https://github.com/example/shop' },
      supported: true,
      rootDir: '.',
      unsupportedReasons: [],
      layout: 'split_folders',
      packageManager: { name: 'npm', lockfile: 'package-lock.json', source: 'lockfile' },
      node: { version: '20', source: 'nvmrc' },
      packages: [
        { dir: 'client', role: 'frontend', dependencies: ['react'] },
        { dir: 'server', role: 'backend', dependencies: ['express', 'mongoose'] },
      ],
      backend: { dir: 'server', entryFile: 'server/index.js', language: 'js', mongo: 'mongoose' },
      stats: { fileCount: 10, totalBytes: 1000, ignoredDirs: [] },
      notes: [],
      envVars: [
        {
          key: 'MONGO_URI',
          inferredType: 'mongo_uri',
          sources: [{ file: 'server/db.js', line: 3 }],
          documented: false,
        },
      ],
      routes: [
        {
          id: 'r1',
          method: 'POST',
          path: '/api/auth/login',
          middleware: [],
          handler: { file: 'server/routes/auth.js', line: 10 },
          declaredAt: { file: 'server/routes/auth.js', line: 10 },
        },
      ],
      models: [],
      pages: [],
    });
    expect(result.success).toBe(true);
  });
});

describe('defaults', () => {
  it('default rubric sums to 100 and is valid', () => {
    expect(RubricWeightsSchema.safeParse(DEFAULT_RUBRIC.weights).success).toBe(true);
    expect(Object.values(DEFAULT_RUBRIC.weights).reduce((a, b) => a + b, 0)).toBe(100);
  });

  it('builds artefact keys under {org}/{evaluation}/', () => {
    const keys = artefactKeys('org1', 'ev1');
    expect(keys.manifest).toBe('org1/ev1/manifest.json');
    expect(keys.apiTraces).toBe('org1/ev1/api-traces.jsonl');
    expect(keys.log('install.log')).toBe('org1/ev1/logs/install.log');
  });
});
