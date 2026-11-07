import { describe, expect, it } from 'vitest';
import {
  CreateUrlEvaluationSchema,
  firstUnfinishedStage,
  nextStage,
  RepoUrlSchema,
  StageStatusSchema,
} from './index';

describe('RepoUrlSchema', () => {
  it('normalises github and gitlab URLs', () => {
    expect(RepoUrlSchema.parse('https://GitHub.com/acme/shop.git/')).toBe(
      'https://github.com/acme/shop',
    );
    expect(RepoUrlSchema.parse('https://gitlab.com/group/sub/app')).toBe(
      'https://gitlab.com/group/sub/app',
    );
  });

  it.each([
    'http://github.com/acme/shop',
    'https://bitbucket.org/acme/shop',
    'https://github.com/acme',
    'https://token@github.com/acme/shop',
    'https://user:pass@github.com/acme/shop',
    'git@github.com:acme/shop.git',
    'file:///etc/passwd',
  ])('rejects %s', (url) => {
    expect(RepoUrlSchema.safeParse(url).success).toBe(false);
  });
});

describe('CreateUrlEvaluationSchema', () => {
  const base = { repoUrl: 'https://github.com/acme/shop', submitterName: 'Asha' };

  it('accepts a minimal body', () => {
    expect(CreateUrlEvaluationSchema.safeParse(base).success).toBe(true);
  });

  it('rejects branches that could be read as git options', () => {
    expect(
      CreateUrlEvaluationSchema.safeParse({ ...base, branch: '--upload-pack=x' }).success,
    ).toBe(false);
    expect(CreateUrlEvaluationSchema.safeParse({ ...base, branch: '../etc' }).success).toBe(false);
    expect(CreateUrlEvaluationSchema.safeParse({ ...base, branch: 'feature/login' }).success).toBe(
      true,
    );
  });

  it('rejects unknown fields', () => {
    expect(CreateUrlEvaluationSchema.safeParse({ ...base, orgId: 'other' }).success).toBe(false);
  });
});

describe('stage helpers', () => {
  const done = {
    status: 'completed' as const,
    startedAt: '2026-11-01T00:00:00.000Z',
    finishedAt: '2026-11-01T00:00:01.000Z',
    durationMs: 1000,
    artefacts: {},
  };

  it('walks stages in order', () => {
    expect(nextStage('ingest')).toBe('static_analysis');
    expect(nextStage('scoring')).toBeNull();
  });

  it('finds where a resumed run starts', () => {
    expect(firstUnfinishedStage({})).toBe('ingest');
    expect(
      firstUnfinishedStage({
        ingest: done,
        static_analysis: { status: 'skipped', reason: 'n/a' },
        setup: { ...done, status: 'failed', error: 'boom', attempt: 2 },
      }),
    ).toBe('setup');
  });

  it('validates running and failed shapes', () => {
    expect(
      StageStatusSchema.safeParse({
        status: 'running',
        startedAt: '2026-11-01T00:00:00.000Z',
        attempt: 1,
      }).success,
    ).toBe(true);
    expect(StageStatusSchema.safeParse({ status: 'failed', error: 'x' }).success).toBe(false);
  });
});
