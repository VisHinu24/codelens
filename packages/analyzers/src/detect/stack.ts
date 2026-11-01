import type { Pkg } from './packages';

type Rule = { deps: string[]; reason: (dep: string) => string };

/** Stacks V1 explicitly doesn't support (PRD "Out of scope for V1"). */
const ALWAYS_UNSUPPORTED: Rule[] = [
  { deps: ['next'], reason: () => 'Next.js app (Next.js is out of scope for V1)' },
  { deps: ['@nestjs/core'], reason: () => 'NestJS backend (NestJS is out of scope for V1)' },
  {
    deps: ['react-native', 'expo'],
    reason: () => 'React Native / Expo mobile app (out of scope for V1)',
  },
  {
    deps: ['gatsby', '@remix-run/react', '@remix-run/node'],
    reason: (d) => `${d.startsWith('@remix') ? 'Remix' : 'Gatsby'} app (out of scope for V1)`,
  },
  {
    deps: [
      'apollo-server',
      'apollo-server-express',
      '@apollo/server',
      'graphql-yoga',
      'express-graphql',
      'graphql-http',
      'mercurius',
      'type-graphql',
    ],
    reason: (d) => `GraphQL-first API (${d}); V1 tests REST endpoints only`,
  },
];

const OTHER_FRONTENDS: Record<string, string> = {
  vue: 'Vue',
  nuxt: 'Nuxt',
  '@angular/core': 'Angular',
  svelte: 'Svelte',
  'solid-js': 'Solid',
};
const OTHER_BACKENDS: Record<string, string> = {
  fastify: 'Fastify',
  koa: 'Koa',
  '@hapi/hapi': 'hapi',
  hapi: 'hapi',
};
const SQL_DRIVERS = [
  'pg',
  'mysql',
  'mysql2',
  'sequelize',
  '@prisma/client',
  'typeorm',
  'knex',
  'sqlite3',
  'better-sqlite3',
  'drizzle-orm',
];

const firstDep = (pkgs: Pkg[], deps: string[]) => {
  for (const p of pkgs) for (const d of deps) if (p.deps.has(d)) return d;
  return null;
};

export function unsupportedReasons(opts: {
  pkgs: Pkg[];
  frontends: Pkg[];
  backends: Pkg[];
  notes: string[];
}): string[] {
  const { pkgs, frontends, backends } = opts;
  const reasons: string[] = [];

  if (pkgs.length === 0) {
    return ['No package.json found, so this is not a Node.js project'];
  }

  for (const rule of ALWAYS_UNSUPPORTED) {
    const dep = firstDep(pkgs, rule.deps);
    if (dep) reasons.push(rule.reason(dep));
  }

  if (frontends.length === 0) {
    const other = firstDep(pkgs, Object.keys(OTHER_FRONTENDS));
    if (other) reasons.push(`Frontend uses ${OTHER_FRONTENDS[other]}, not React`);
    else if (!reasons.some((r) => /Next|Native|Gatsby|Remix/.test(r))) {
      reasons.push('No React frontend found');
    }
  }

  if (backends.length === 0) {
    const other = firstDep(pkgs, Object.keys(OTHER_BACKENDS));
    if (other) reasons.push(`Backend uses ${OTHER_BACKENDS[other]}, not Express`);
    else if (!reasons.some((r) => /NestJS|Next/.test(r))) reasons.push('No Express backend found');
  } else if (backends.length > 1) {
    reasons.push(
      `More than one Express backend (${backends.map((b) => b.dir).join(', ')}); V1 supports one`,
    );
  }

  const backendDeps = backends.length ? backends : pkgs;
  const sql = firstDep(backendDeps, SQL_DRIVERS);
  const mongo = firstDep(backendDeps, ['mongoose', 'mongodb']);
  if (sql && !mongo) reasons.push(`Uses a SQL database (${sql}), not MongoDB`);
  else if (sql && mongo) opts.notes.push(`Uses both MongoDB and a SQL driver (${sql})`);

  return reasons;
}
