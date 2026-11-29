import { describe, expect, it } from 'vitest';
import {
  checkRepoUrl,
  defaultSubmitterName,
  defaultWeights,
  parseDotEnv,
  weightsChanged,
  weightTotal,
} from './form';

describe('new evaluation form', () => {
  it('parses a pasted .env', () => {
    const { values, errors } = parseDotEnv(
      [
        '# comment',
        '',
        'export JWT_SECRET=abc',
        'MONGO_URI="mongodb://host/db?a=1#x"',
        "API_KEY='single # kept'",
        'PORT=5000 # trailing',
        'EMPTY=',
      ].join('\r\n'),
    );
    expect(errors).toEqual([]);
    expect(values).toEqual({
      JWT_SECRET: 'abc',
      MONGO_URI: 'mongodb://host/db?a=1#x',
      API_KEY: 'single # kept',
      PORT: '5000',
      EMPTY: '',
    });
  });

  it('reports bad lines without repeating their values', () => {
    const { errors } = parseDotEnv('not-a-pair-secretvalue\nlower=secretvalue');
    expect(errors).toEqual(['Line 1: expected KEY=value', 'Line 2: keys must be UPPER_SNAKE_CASE']);
    expect(errors.join(' ')).not.toContain('secretvalue');
  });

  it('refuses more than 100 values', () => {
    const text = Array.from({ length: 101 }, (_, i) => `KEY_${i}=x`).join('\n');
    expect(parseDotEnv(text).errors).toEqual(['At most 100 values']);
  });

  it('names a zero-config submission after the repo or the zip', () => {
    expect(defaultSubmitterName({ repoUrl: 'https://github.com/acme/shop.git' })).toBe('acme/shop');
    expect(defaultSubmitterName({ repoUrl: 'https://gitlab.com/group/sub/app' })).toBe('group/sub');
    expect(defaultSubmitterName({ fileName: 'final-project.ZIP' })).toBe('final-project');
  });

  it('accepts public GitHub and GitLab URLs only', () => {
    expect(checkRepoUrl('https://github.com/acme/shop/')).toEqual({
      url: 'https://github.com/acme/shop',
    });
    expect(checkRepoUrl('https://evil.test/acme/shop')).toHaveProperty('error');
    expect(checkRepoUrl('https://token@github.com/acme/shop')).toHaveProperty('error');
  });

  it('tells default weights from an override', () => {
    const w = defaultWeights();
    expect(weightTotal(w)).toBe(100);
    expect(weightsChanged(w)).toBe(false);
    expect(weightsChanged({ ...w, security: 20 })).toBe(true);
  });
});
