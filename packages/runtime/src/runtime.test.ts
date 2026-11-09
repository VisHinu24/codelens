import { analyzeProject, detectProject, inferEnvType, memoryTree } from '@codelens/analyzers';
import type { ProjectManifest } from '@codelens/shared';
import { describe, expect, it } from 'vitest';
import { crashLine } from './boot';
import { buildEnv, redactEnvValues, synth, toShellEnv } from './env';
import { entryFromScript, harnessRouters, mongoVersionFor, startPlan } from './start';

const envVar = (
  key: string,
  inferredType: ProjectManifest['envVars'][number]['inferredType'],
  scope: 'backend' | 'frontend' = 'backend',
) => ({ key, inferredType, scope, sources: [], documented: false });

describe('synthesised values', () => {
  it('follows the PRD rules per type', () => {
    const { values } = buildEnv(
      {
        envVars: [
          envVar('MONGO_URI', 'mongo_uri'),
          envVar('JWT_SECRET', 'secret'),
          envVar('PORT', 'port'),
          envVar('CLIENT_URL', 'url'),
          envVar('ENABLE_CACHE', 'boolean'),
          envVar('BCRYPT_ROUNDS', 'number'),
          envVar('VITE_API_URL', 'url', 'frontend'),
        ],
      },
      { seed: 'eval1' },
    );
    expect(values).toMatchObject({
      NODE_ENV: 'development',
      MONGO_URI: 'mongodb://mongo:27017/codelens',
      PORT: '5000',
      CLIENT_URL: 'http://localhost:3000',
      ENABLE_CACHE: 'false',
      BCRYPT_ROUNDS: '10',
    });
    expect(values.JWT_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(values.VITE_API_URL).toBeUndefined();
  });

  it('secrets are stable per evaluation and differ between evaluations', () => {
    const a = buildEnv({ envVars: [envVar('JWT_SECRET', 'secret')] }, { seed: 'a' }).values;
    const a2 = buildEnv({ envVars: [envVar('JWT_SECRET', 'secret')] }, { seed: 'a' }).values;
    const b = buildEnv({ envVars: [envVar('JWT_SECRET', 'secret')] }, { seed: 'b' }).values;
    expect(a.JWT_SECRET).toBe(a2.JWT_SECRET);
    expect(a.JWT_SECRET).not.toBe(b.JWT_SECRET);
    expect(synth.synthValue('STRIPE_SECRET_KEY', 'secret')).toMatch(/^sk_test_/);
  });

  it('the shim guesses the same type as the static analyser (by name)', () => {
    for (const key of [
      'MONGO_URI',
      'DATABASE_URL',
      'PORT',
      'JWT_SECRET',
      'API_KEY',
      'SMTP_USER',
      'CLIENT_URL',
      'REDIS_HOST',
      'IS_PROD',
      'RATE_LIMIT',
      'APP_NAME',
    ])
      expect(synth.inferType(key), key).toBe(inferEnvType(key));
  });

  it('evaluator values win, are never listed with a value, and are redacted from logs', () => {
    const env = buildEnv(
      { envVars: [envVar('MONGO_URI', 'mongo_uri'), envVar('JWT_SECRET', 'secret')] },
      { seed: 's', evaluator: { JWT_SECRET: 'real-secret-123', 'bad key': 'x' } },
    );
    expect(env.values.JWT_SECRET).toBe('real-secret-123');
    expect(env.entries.find((e) => e.key === 'JWT_SECRET')).toEqual({
      key: 'JWT_SECRET',
      type: 'secret',
      source: 'evaluator',
    });
    expect(env.privateKeys).toEqual(['JWT_SECRET']);
    expect(redactEnvValues('token=real-secret-123 ok', env.values, env.privateKeys)).toBe(
      'token=[JWT_SECRET] ok',
    );
  });

  it('shell env quoting survives quotes and spaces', () => {
    expect(toShellEnv({ A: "it's a test", B: '$HOME' })).toBe(`A='it'\\''s a test'\nB='$HOME'`);
  });
});

async function manifestOf(files: Record<string, string>) {
  const tree = memoryTree(files);
  const detected = await detectProject(tree, { source: { type: 'zip' } });
  const { manifest } = await analyzeProject(tree, detected, {
    projectDir: '.',
    eslint: false,
    audit: false,
  });
  return { manifest, read: (f: string) => tree.read(f) };
}

describe('startPlan', () => {
  it('runs the entry file with node from the backend folder', async () => {
    const { manifest, read } = await manifestOf({
      'server/package.json': JSON.stringify({
        main: 'index.js',
        dependencies: { express: '4', mongoose: '8' },
      }),
      'server/index.js': "require('express')().listen(5000)",
      'client/package.json': JSON.stringify({ dependencies: { react: '18' } }),
    });
    expect(await startPlan(manifest, read)).toMatchObject({
      dir: 'server',
      entry: 'server/index.js',
      command: "node 'index.js'",
      how: 'node',
    });
  });

  it('reads the entry from the start script', () => {
    expect(entryFromScript('nodemon ./src/server.js')).toBe('src/server.js');
    expect(entryFromScript('cross-env NODE_ENV=dev node --inspect app.js')).toBe('app.js');
    expect(entryFromScript('ts-node src/index.ts')).toBe('src/index.ts');
    expect(entryFromScript('vite')).toBeNull();
  });

  it('TypeScript uses tsx / ts-node when the project has them', async () => {
    const { manifest, read } = await manifestOf({
      'package.json': JSON.stringify({
        main: 'src/index.ts',
        scripts: { dev: 'ts-node src/index.ts' },
        dependencies: { express: '4', mongoose: '8' },
        devDependencies: { 'ts-node': '10', typescript: '5' },
      }),
      'src/index.ts': "import express from 'express'; express().listen(5000);",
    });
    expect(await startPlan(manifest, read)).toMatchObject({ how: 'ts-node' });
  });

  it('old mongoose gets MongoDB 5.0', async () => {
    const old = await manifestOf({
      'package.json': JSON.stringify({
        main: 'a.js',
        dependencies: { express: '4', mongoose: '^5.9.0' },
      }),
      'a.js': '',
    });
    expect(await mongoVersionFor(old.manifest, old.read)).toBe('5.0');
    const now = await manifestOf({
      'package.json': JSON.stringify({
        main: 'a.js',
        dependencies: { express: '4', mongoose: '^8' },
      }),
      'a.js': '',
    });
    expect(await mongoVersionFor(now.manifest, now.read)).toBe('7.0');
  });
});

describe('harnessRouters', () => {
  it('works out where each router file is mounted', async () => {
    const { manifest, read } = await manifestOf({
      'package.json': JSON.stringify({
        main: 'server.js',
        dependencies: { express: '4', mongoose: '8' },
      }),
      'server.js': [
        "const express = require('express');",
        'const app = express();',
        "app.use('/api/items', require('./routes/items'));",
        "app.get('/health', (q, r) => r.send('ok'));",
        'app.listen(5000);',
      ].join('\n'),
      'routes/items.js': [
        "const router = require('express').Router();",
        "router.get('/', (q, r) => r.json([]));",
        "router.get('/:id', (q, r) => r.json({}));",
        'module.exports = router;',
      ].join('\n'),
    });
    expect(await harnessRouters(manifest, read, 'server.js')).toEqual([
      { file: 'routes/items.js', prefix: '/api/items' },
    ]);
  });
});

describe('crashLine', () => {
  it('picks the error, not the stack', () => {
    const log = [
      'Server starting',
      'node:internal/modules/cjs/loader:1228',
      "Error: Cannot find module 'dotenv'",
      '    at Module._resolveFilename (node:internal)',
    ].join('\n');
    expect(crashLine(log)).toBe("Error: Cannot find module 'dotenv'");
  });
});
