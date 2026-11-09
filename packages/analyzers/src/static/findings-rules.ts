/**
 * M2 findings from the computed metrics, the tools (ESLint, npm audit) and project meta
 * (README, .env documentation, tests). Each function only adds findings to `fb`.
 */
import { packageJsonOf, type FindingsBuilder, type ProjectManifest } from '@codelens/shared';
import type { AuditReport } from './audit';
import type { EslintReport } from './eslint';
import type { findClones, FunctionMetric } from './metrics';
import type { detectTests, ReadmeReport } from './meta';

export const COMPLEX = 15;
const VERY_COMPLEX = 25;
export const LONG_FUNCTION = 80;
export const LARGE_FILE = 500;

/** Complex / long functions, large files, duplicated code. */
export function qualityFindings(
  fb: FindingsBuilder,
  functions: FunctionMetric[],
  largeFiles: Array<[string, number]>,
  clones: ReturnType<typeof findClones>['clones'],
) {
  for (const f of functions
    .filter((f) => f.complexity > COMPLEX)
    .sort((a, b) => b.complexity - a.complexity)
    .slice(0, 20)) {
    fb.add({
      ruleId: 'complexity',
      category: 'code_quality',
      severity: f.complexity > VERY_COMPLEX ? 'medium' : 'low',
      title: `Complex function: ${f.name} (complexity ${f.complexity})`,
      detail: `${f.file}:${f.line} has cyclomatic complexity ${f.complexity} over ${f.lines} lines. Splitting it into smaller functions makes it easier to test and explain.`,
      evidence: [fb.file({ file: f.file, line: f.line, endLine: f.line + f.lines - 1 })],
    });
  }
  for (const f of functions
    .filter((f) => f.lines > LONG_FUNCTION)
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 10)) {
    fb.add({
      ruleId: 'long-function',
      category: 'code_quality',
      severity: 'low',
      title: `Long function: ${f.name} (${f.lines} lines)`,
      detail: `${f.file}:${f.line} is ${f.lines} lines long.`,
      evidence: [fb.file({ file: f.file, line: f.line, endLine: f.line + f.lines - 1 })],
    });
  }
  for (const [file, n] of largeFiles.slice(0, 10)) {
    fb.add({
      ruleId: 'large-file',
      category: 'code_quality',
      severity: 'low',
      title: `Large file: ${file} (${n} lines)`,
      detail: `${file} has ${n} lines; large files usually mix several responsibilities.`,
      evidence: [fb.file({ file, line: 1, endLine: n })],
    });
  }
  for (const c of clones.slice(0, 15)) {
    fb.add({
      ruleId: 'duplication',
      category: 'code_quality',
      severity: 'low',
      title: `Duplicated code (${c.b.endLine - c.b.startLine + 1} lines)`,
      detail: `${c.b.file}:${c.b.startLine}-${c.b.endLine} repeats ${c.a.file}:${c.a.startLine}-${c.a.endLine} (${c.tokens} tokens).`,
      evidence: [
        fb.file({ file: c.a.file, line: c.a.startLine, endLine: c.a.endLine }),
        fb.file({ file: c.b.file, line: c.b.startLine, endLine: c.b.endLine }),
      ],
    });
  }
}

/** ESLint rules and npm audit vulnerabilities. */
export function toolFindings(
  fb: FindingsBuilder,
  eslint: EslintReport | undefined,
  audit: AuditReport,
) {
  if (eslint) {
    const toolEvidence = fb.tool('eslint', 'static/eslint.json');
    for (const rule of eslint.rules.slice(0, 25)) {
      fb.add({
        ruleId: `eslint-${rule.ruleId}`,
        category: 'code_quality',
        severity: rule.severity === 2 ? 'medium' : 'low',
        title: `ESLint ${rule.ruleId}: ${rule.count} occurrence(s)`,
        detail: rule.examples.map((e) => `${e.file}:${e.line} ${e.message}`).join('\n'),
        evidence: [
          toolEvidence,
          ...rule.examples.slice(0, 3).map((e) => fb.file({ file: e.file, line: e.line })),
        ],
      });
    }
  }
  if (audit.status === 'completed') {
    const auditEvidence = fb.tool('npm-audit', 'static/audit.json');
    for (const r of audit.results) {
      const pkgJson = packageJsonOf(r.dir);
      const serious = r.vulnerabilities.filter(
        (v) => v.severity === 'critical' || v.severity === 'high',
      );
      for (const v of serious.slice(0, 15)) {
        fb.add({
          ruleId: `npm-audit-${v.name}`,
          category: 'security',
          severity: v.severity === 'critical' ? 'critical' : 'high',
          title: `Vulnerable dependency: ${v.name} (${v.severity})`,
          detail: `${v.name} ${v.range} in ${r.dir}: ${v.via.join('; ') || 'see npm audit'}.${v.fixAvailable ? ' A fix is available.' : ''}${v.isDirect ? '' : ' (indirect dependency)'}`,
          evidence: [auditEvidence, fb.file({ file: pkgJson })],
        });
      }
      const rest = r.vulnerabilities.length - serious.length;
      if (rest > 0) {
        fb.add({
          ruleId: `npm-audit-minor-${r.dir}`,
          category: 'security',
          severity: 'low',
          title: `${rest} moderate/low dependency vulnerabilities in ${r.dir}`,
          detail: r.vulnerabilities
            .filter((v) => v.severity !== 'critical' && v.severity !== 'high')
            .slice(0, 10)
            .map((v) => `${v.name} (${v.severity})`)
            .join(', '),
          evidence: [auditEvidence, fb.file({ file: pkgJson })],
        });
      }
    }
  }
}

/** README, .env documentation and tests. */
export function metaFindings(
  fb: FindingsBuilder,
  manifest: ProjectManifest,
  readme: ReadmeReport,
  envVars: ProjectManifest['envVars'],
  tests: ReturnType<typeof detectTests>,
) {
  if (!readme.file) {
    const any = manifest.packages[0];
    fb.add({
      ruleId: 'no-readme',
      category: 'engineering',
      severity: 'medium',
      title: 'No README',
      detail: 'The project has no README, so there are no setup or run instructions.',
      evidence: [
        fb.file({
          file: any ? packageJsonOf(any.dir) : '.',
        }),
      ],
    });
  } else if (!readme.hasInstallSteps || !readme.hasRunSteps) {
    fb.add({
      ruleId: 'readme-missing-setup',
      category: 'engineering',
      severity: 'low',
      title: 'README lacks setup instructions',
      detail: `${readme.file} is missing ${[!readme.hasInstallSteps && 'install steps', !readme.hasRunSteps && 'run commands'].filter(Boolean).join(' and ')}.`,
      evidence: [fb.file({ file: readme.file, line: 1 })],
    });
  }
  if (readme.undocumentedEnv.length) {
    const first = envVars.find((e) => e.key === readme.undocumentedEnv[0]);
    fb.add({
      ruleId: readme.hasEnvExample ? 'env-undocumented' : 'no-env-example',
      category: 'engineering',
      severity: readme.hasEnvExample ? 'low' : 'medium',
      title: readme.hasEnvExample ? 'Environment variables not documented' : 'No .env.example',
      detail: `The backend reads ${readme.undocumentedEnv.length} variable(s) that aren't in a .env.example or the README: ${readme.undocumentedEnv.slice(0, 12).join(', ')}.`,
      evidence: [fb.file(first?.sources[0] ?? { file: '.' })],
    });
  }
  if (tests.testFiles.length === 0) {
    const any = manifest.packages.find((p) => p.role === 'backend') ?? manifest.packages[0];
    if (any) {
      fb.add({
        ruleId: 'no-tests',
        category: 'engineering',
        severity: 'low',
        title: 'No automated tests',
        detail: 'No test files were found.',
        evidence: [fb.file({ file: packageJsonOf(any.dir) })],
      });
    }
  }
}
