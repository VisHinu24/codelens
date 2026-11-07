import { posix } from 'node:path';
import type { ProjectTree } from '../tree';

export type PackageJson = {
  name?: string;
  main?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: { node?: string };
  workspaces?: string[] | { packages?: string[] };
  packageManager?: string;
};

export type Pkg = {
  /** Directory relative to the repo root; `.` for the root. */
  dir: string;
  path: string;
  json: PackageJson;
  deps: Set<string>;
};

/** package.json files deeper than this are ignored (examples, fixtures, vendored code). */
const MAX_DEPTH = 4;

export const joinPath = (dir: string, file: string) =>
  dir === '.' ? posix.normalize(file) : posix.normalize(`${dir}/${file}`);

export const isInside = (child: string, parent: string) =>
  parent === '.' || child === parent || child.startsWith(`${parent}/`);

const asRecord = (v: unknown): Record<string, string> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string'))
    : {};

export async function readPackages(tree: ProjectTree, notes: string[]): Promise<Pkg[]> {
  // Hidden folders (".archive", ".github", ...) aren't part of the running app.
  const paths = tree.files.filter(
    (f) =>
      posix.basename(f) === 'package.json' &&
      f.split('/').length <= MAX_DEPTH + 1 &&
      !f.split('/').some((seg) => seg.startsWith('.')),
  );
  const pkgs: Pkg[] = [];
  for (const path of paths) {
    const text = await tree.read(path);
    if (text === null) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(text.startsWith('﻿') ? text.slice(1) : text); // strip a UTF-8 BOM
    } catch {
      notes.push(`Could not parse ${path}; it was ignored`);
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const json: PackageJson = {
      name: typeof raw.name === 'string' ? raw.name : undefined,
      main: typeof raw.main === 'string' ? raw.main : undefined,
      scripts: asRecord(raw.scripts),
      dependencies: asRecord(raw.dependencies),
      devDependencies: asRecord(raw.devDependencies),
      engines: asRecord(raw.engines),
      workspaces: raw.workspaces as PackageJson['workspaces'],
      packageManager: typeof raw.packageManager === 'string' ? raw.packageManager : undefined,
    };
    pkgs.push({
      dir: posix.dirname(path),
      path,
      json,
      deps: new Set([...Object.keys(json.dependencies!), ...Object.keys(json.devDependencies!)]),
    });
  }
  return pkgs;
}

export const isReactFrontend = (p: Pkg) =>
  p.deps.has('react') && !p.deps.has('react-native') && !p.deps.has('expo');

export const isExpressBackend = (p: Pkg) => p.deps.has('express');

export const declaresWorkspaces = (p: Pkg) => {
  const ws = p.json.workspaces;
  return Array.isArray(ws) ? ws.length > 0 : Boolean(ws && Array.isArray(ws.packages));
};
