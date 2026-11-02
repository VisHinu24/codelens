/**
 * Deterministic security checks (in-process equivalents of gitleaks and Semgrep's JS rules):
 * committed secrets and .env files, hard-coded JWT secrets, NoSQL-injection-prone queries,
 * permissive CORS, and write routes without auth middleware.
 * Secret values are always redacted before they are stored.
 */
import type { Route, Severity } from '@codelens/shared';
import { posix } from 'node:path';
import type { ProjectTree } from '../tree';
import { keyName, lineOf, memberPath, stringValue, unwrap, walk, type t } from './ast';
import { isCommittedEnvFile } from './env';
import type { FindingsBuilder } from './findings';
import type { ModuleIndex } from './modules';

/** Shows just enough to recognise a secret: `sk_l…(32 chars)`. */
export const redact = (s: string) => `${s.slice(0, 4)}…(${s.length} chars)`;

type SecretRule = { id: string; title: string; re: RegExp; severity: Severity };

const SECRET_RULES: SecretRule[] = [
  {
    id: 'aws-access-key',
    title: 'AWS access key',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    severity: 'critical',
  },
  {
    id: 'private-key',
    title: 'Private key',
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    severity: 'critical',
  },
  {
    id: 'github-token',
    title: 'GitHub token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g,
    severity: 'critical',
  },
  {
    id: 'stripe-live-key',
    title: 'Stripe live secret key',
    re: /\b(?:sk|rk)_live_[0-9a-zA-Z]{20,}\b/g,
    severity: 'critical',
  },
  {
    id: 'stripe-test-key',
    title: 'Stripe test secret key',
    re: /\bsk_test_[0-9a-zA-Z]{20,}\b/g,
    severity: 'low',
  },
  {
    id: 'google-api-key',
    title: 'Google API key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    severity: 'medium',
  },
  {
    id: 'slack-token',
    title: 'Slack token',
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    severity: 'high',
  },
  {
    id: 'sendgrid-key',
    title: 'SendGrid API key',
    re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g,
    severity: 'high',
  },
  {
    id: 'openai-key',
    title: 'OpenAI API key',
    re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/g,
    severity: 'high',
  },
  {
    id: 'mongodb-credentials',
    title: 'MongoDB connection string with password',
    re: /mongodb(?:\+srv)?:\/\/[^\s:'"`/@]+:([^\s'"`@]+)@[^\s'"`]+/g,
    severity: 'critical',
  },
];

const GENERIC =
  /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|jwt[_-]?secret)\b["']?\s*[:=]\s*["'`]([^"'`\s]{8,})["'`]/gi;
const PLACEHOLDER =
  /^(<.*>|\$\{.*\}|x{3,}|\*{3,}|your|changeme|change_me|example|placeholder|password|secret|test|dummy|sample|xxxx|process\.env)/i;
const SCAN_FILE =
  /\.(c|m)?[jt]sx?$|\.(json|ya?ml|env|txt|md|properties|ini|conf|config|sh|toml|html)$|(^|\/)\.env(\.[\w-]+)?$/i;
const SKIP_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|\.min\.js$/;

const isExampleFile = (f: string) =>
  /\.(example|sample|template|dist)$|(^|\/)(example|sample)\./i.test(f);
const isTestFile = (f: string) =>
  /(^|\/)(__tests__|tests?|spec|cypress|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(f);

export async function scanSecrets(tree: ProjectTree, fb: FindingsBuilder) {
  let count = 0;
  for (const file of tree.files) {
    if (!SCAN_FILE.test(file) || SKIP_FILE.test(file)) continue;
    const text = await tree.read(file);
    if (!text || text.length > 1_000_000) continue;
    const lines = text.split(/\r?\n/);

    if (isCommittedEnvFile(file)) {
      const keys = lines
        .map((l) => l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\S/)?.[1])
        .filter(Boolean);
      if (keys.length) {
        fb.add({
          ruleId: 'committed-env-file',
          category: 'security',
          severity: 'critical',
          title: `Committed ${posix.basename(file)} file`,
          detail: `${file} is in the repository with values for ${keys.length} variable(s): ${keys.slice(0, 10).join(', ')}. Real secrets must never be committed; use a .env.example with placeholders instead.`,
          evidence: [fb.file({ file, line: 1 }, `${keys.length} keys (values redacted)`)],
        });
        count++;
      }
      continue; // its values are covered by the finding above
    }

    lines.forEach((line, i) => {
      if (line.length > 2000) return;
      for (const rule of SECRET_RULES) {
        rule.re.lastIndex = 0;
        const m = rule.re.exec(line);
        if (!m) continue;
        if (rule.id === 'mongodb-credentials' && PLACEHOLDER.test(m[1] ?? '')) continue;
        const severity: Severity = isExampleFile(file) || isTestFile(file) ? 'low' : rule.severity;
        fb.add({
          ruleId: `secret-${rule.id}`,
          category: 'security',
          severity,
          title: `${rule.title} in source`,
          detail: `Found what looks like a ${rule.title.toLowerCase()} (${redact(m[0])}) in ${file}:${i + 1}. Move it to an environment variable and rotate it.`,
          evidence: [fb.file({ file, line: i + 1 }, line.replace(m[0], redact(m[0])))],
        });
        count++;
        return;
      }
      if (!/\.(c|m)?[jt]sx?$|\.(json|ya?ml|properties|ini|toml)$/i.test(file)) return;
      GENERIC.lastIndex = 0;
      const g = GENERIC.exec(line);
      if (g && !PLACEHOLDER.test(g[2]!) && !/process\.env|import\.meta/.test(line)) {
        fb.add({
          ruleId: 'secret-hardcoded-credential',
          category: 'security',
          severity: isTestFile(file) || isExampleFile(file) ? 'low' : 'medium',
          title: 'Hard-coded credential',
          detail: `"${g[1]}" is assigned a literal value (${redact(g[2]!)}) in ${file}:${i + 1}. Read it from an environment variable instead.`,
          evidence: [fb.file({ file, line: i + 1 }, line.replace(g[2]!, redact(g[2]!)))],
        });
        count++;
      }
    });
  }
  return count;
}

const QUERY_METHODS = new Set([
  'find',
  'findOne',
  'findOneAndUpdate',
  'findOneAndDelete',
  'findOneAndRemove',
  'findOneAndReplace',
  'updateOne',
  'updateMany',
  'deleteOne',
  'deleteMany',
  'countDocuments',
  'exists',
  'where',
  'replaceOne',
]);
const USER_INPUT = /^(req|request)\.(body|query|params)$/;

const isUserInput = (n: t.Node) => USER_INPUT.test(memberPath(unwrap(n)) ?? '');
const isUserField = (n: t.Node) => {
  const p = memberPath(unwrap(n));
  return !!p && /^(req|request)\.(body|query)\.\w+$/.test(p);
};

/** AST rules: NoSQL injection, CORS, hard-coded JWT secrets. */
export function scanCodePatterns(
  index: ModuleIndex,
  backendFiles: string[],
  deps: Set<string>,
  fb: FindingsBuilder,
) {
  const sanitized = [
    'express-mongo-sanitize',
    'mongo-sanitize',
    '@exortek/express-mongo-sanitize',
  ].some((d) => deps.has(d));
  let nosql = 0;
  for (const file of backendFiles) {
    const mod = index.modules.get(file);
    if (!mod) continue;
    walk(mod.ast.program, (n) => {
      if (n.type !== 'CallExpression') return;
      const callee = unwrap(n.callee);
      const name =
        callee.type === 'MemberExpression' && callee.property.type === 'Identifier'
          ? callee.property.name
          : null;
      const at = { file, line: lineOf(n) };

      // Model.find(req.body) / { email: req.body.email } / $where
      if (name && QUERY_METHODS.has(name) && n.arguments[0] && nosql < 30) {
        const arg = unwrap(n.arguments[0] as t.Node);
        let severity: Severity | null = null;
        let why = '';
        if (isUserInput(arg)) {
          severity = 'high';
          why = `passes ${memberPath(arg)} straight into ${name}()`;
        } else if (arg.type === 'ObjectExpression') {
          for (const p of arg.properties) {
            if (p.type !== 'ObjectProperty') continue;
            if (keyName(p.key) === '$where') {
              severity = 'high';
              why = `uses $where in ${name}()`;
              break;
            }
            if (isUserField(p.value as t.Node) && !sanitized) {
              severity = 'medium';
              why = `puts ${memberPath(unwrap(p.value as t.Node))} into a ${name}() filter without sanitising it, so a JSON body like {"$ne": null} becomes a query operator`;
            }
          }
        }
        if (severity) {
          nosql++;
          fb.add({
            ruleId: 'nosql-injection',
            category: 'security',
            severity,
            title: 'Query built from raw request data',
            detail: `${file}:${at.line} ${why}. Validate types (or cast with String()) and/or use express-mongo-sanitize.`,
            evidence: [fb.file(at)],
          });
        }
        return;
      }

      // cors() / cors({ origin: '*' }) / origin: true + credentials: true
      if (callee.type === 'Identifier' && mod.imports.get(callee.name)?.source === 'cors') {
        const opts = n.arguments[0] ? unwrap(n.arguments[0] as t.Node) : null;
        let severity: Severity | null = null;
        let detail = '';
        if (!opts) {
          severity = 'medium';
          detail = 'cors() with no options allows requests from any origin.';
        } else if (opts.type === 'ObjectExpression') {
          const get = (k: string) =>
            (
              opts.properties.find((p) => p.type === 'ObjectProperty' && keyName(p.key) === k) as
                t.ObjectProperty | undefined
            )?.value;
          const origin = get('origin');
          const creds = get('credentials');
          const anyOrigin =
            (origin && stringValue(origin as t.Node) === '*') ||
            (origin?.type === 'BooleanLiteral' && origin.value);
          if (anyOrigin && creds?.type === 'BooleanLiteral' && creds.value) {
            severity = 'high';
            detail =
              'CORS reflects any origin and allows credentials, so any website can make authenticated requests.';
          } else if (anyOrigin) {
            severity = 'medium';
            detail = 'CORS allows any origin ("*").';
          }
        }
        if (severity) {
          fb.add({
            ruleId: 'cors-any-origin',
            category: 'security',
            severity,
            title: 'CORS allows any origin',
            detail: `${detail} Restrict origin to the frontend's URL.`,
            evidence: [fb.file(at)],
          });
        }
        return;
      }

      // res.header('Access-Control-Allow-Origin', '*')
      if (name && (name === 'header' || name === 'setHeader' || name === 'set')) {
        const h = stringValue(n.arguments[0] as t.Node);
        if (
          h?.toLowerCase() === 'access-control-allow-origin' &&
          stringValue(n.arguments[1] as t.Node) === '*'
        ) {
          fb.add({
            ruleId: 'cors-any-origin',
            category: 'security',
            severity: 'medium',
            title: 'CORS allows any origin',
            detail: `${file}:${at.line} sets Access-Control-Allow-Origin: *.`,
            evidence: [fb.file(at)],
          });
        }
        return;
      }

      // jwt.sign(payload, 'literal') / jwt.verify(token, 'literal')
      if (name && (name === 'sign' || name === 'verify') && n.arguments[1]) {
        const secret = stringValue(n.arguments[1] as t.Node);
        const obj = callee.type === 'MemberExpression' ? memberPath(callee.object) : null;
        if (secret && obj && /jwt|jsonwebtoken/i.test(obj + (mod.imports.get(obj)?.source ?? ''))) {
          fb.add({
            ruleId: 'jwt-hardcoded-secret',
            category: 'security',
            severity: 'high',
            title: 'Hard-coded JWT secret',
            detail: `${file}:${at.line} signs/verifies tokens with a literal secret (${redact(secret)}). Anyone who reads the code can forge tokens; use an environment variable.`,
            evidence: [fb.file(at)],
          });
        }
      }
    });
  }
}

const AUTH_MIDDLEWARE =
  /auth|protect|verif|jwt|token|passport|guard|admin|login|session|require(d)?user|ensure|isLogged|isUser|permission|role|restrict/i;
const PUBLIC_PATH =
  /(login|signin|sign-in|register|signup|sign-up|logout|forgot|reset|verify|refresh|otp|contact|subscribe|newsletter|webhook|callback|oauth|auth\/google|feedback)/i;

/** POST/PUT/PATCH/DELETE routes with no auth-looking middleware anywhere in their chain. */
export function checkWriteRouteAuth(routes: Route[], fb: FindingsBuilder) {
  const unprotected = routes.filter(
    (r) =>
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method) &&
      !r.middleware.some((m) => AUTH_MIDDLEWARE.test(m)) &&
      !PUBLIC_PATH.test(r.path),
  );
  for (const r of unprotected.slice(0, 40)) {
    fb.add({
      ruleId: 'write-route-no-auth',
      category: 'security',
      severity: 'medium',
      title: `${r.method} ${r.path} has no auth middleware`,
      detail: `This route changes data but no authentication middleware runs before it${r.middleware.length ? ` (middleware: ${r.middleware.join(', ')})` : ''}. The handler may check auth itself; the API test stage will confirm.`,
      evidence: [fb.file(r.declaredAt)],
    });
  }
  return unprotected.length;
}
