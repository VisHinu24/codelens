/**
 * Picks the files most worth a careful review (PRD M7): the largest, the most complex, the most
 * imported, and auth / payment code. Each pick says why it was picked.
 */
import { classifier, isFrontendLayer, type Layer } from '@codelens/understanding';
import type { ReviewInput } from './input';

export type RiskReason =
  | { kind: 'large'; lines: number }
  | { kind: 'complex'; function: string; complexity: number }
  | { kind: 'imported'; by: number }
  | { kind: 'auth' }
  | { kind: 'payment' }
  /** Nothing stands out (a small project): one of its biggest, most connected files. */
  | { kind: 'main'; lines: number };

export type RiskFile = {
  file: string;
  lines: number;
  layer: string;
  score: number;
  reasons: RiskReason[];
};

const SOURCE = /\.(c|m)?(j|t)sx?$/;
const SKIP_FILE =
  /(\.min\.|\.d\.ts$|(^|\/)(reportWebVitals|setupTests|serviceWorker|vite\.config|webpack\.config|tailwind\.config|postcss\.config|eslint\.config|babel\.config|jest\.config)\.)/;
const SKIP_DIR =
  /(^|\/)(data|seed|seeds|seeders|migrations|fixtures|mocks?|__mocks__|dist|build|public|vendor)\//i;
const MIN_LINES = 15;

const AUTH_PATH = /(auth|login|signin|signup|register|passport|jwt|session|password|token)/i;
const AUTH_CODE = /\b(jsonwebtoken|bcrypt(js)?|passport|jwt\.(sign|verify)|argon2)\b/;
const PAY_PATH = /(payment|checkout|stripe|paypal|razorpay|billing|invoice)/i;
const PAY_CODE = /\b(stripe|paypal|razorpay|braintree|paymentIntent|checkout\.sessions)\b/i;

export const reasonText = (r: RiskReason) =>
  r.kind === 'large'
    ? `large file (${r.lines} lines)`
    : r.kind === 'complex'
      ? `complex function ${r.function} (complexity ${r.complexity})`
      : r.kind === 'imported'
        ? `imported by ${r.by} files`
        : r.kind === 'auth'
          ? 'authentication code'
          : r.kind === 'payment'
            ? 'payment code'
            : `one of the main files (${r.lines} lines)`;

export function pickRiskFiles(input: ReviewInput, count = 6): RiskFile[] {
  const layerOf = classifier(input.manifest);
  const importedBy = new Map<string, number>();
  for (const deps of Object.values(input.importGraph))
    for (const d of deps) importedBy.set(d, (importedBy.get(d) ?? 0) + 1);
  const topFn = new Map<string, { name: string; complexity: number }>();
  for (const f of input.functions) {
    const cur = topFn.get(f.file);
    if (!cur || f.complexity > cur.complexity)
      topFn.set(f.file, { name: f.name, complexity: f.complexity });
  }

  const candidates = [...input.lineCounts.entries()].filter(
    ([f, n]) =>
      SOURCE.test(f) &&
      n >= MIN_LINES &&
      !SKIP_FILE.test(f) &&
      !SKIP_DIR.test(f) &&
      layerOf(f) !== 'test',
  );
  if (!candidates.length) return [];
  const maxLines = Math.max(...candidates.map(([, n]) => n));
  const maxCx = Math.max(1, ...candidates.map(([f]) => topFn.get(f)?.complexity ?? 0));
  const maxImp = Math.max(1, ...candidates.map(([f]) => importedBy.get(f) ?? 0));

  const scored: RiskFile[] = candidates.map(([file, lines]) => {
    const text = input.fileText(file) ?? '';
    const fn = topFn.get(file);
    const imp = importedBy.get(file) ?? 0;
    // What the code does counts; a file name alone only counts on the backend
    // (`CheckoutSteps.jsx` is a progress bar, `controllers/payment.js` is payment code).
    const backend = !isFrontendLayer(layerOf(file));
    const auth = AUTH_CODE.test(text) || (backend && AUTH_PATH.test(file));
    const payment = PAY_CODE.test(text) || (backend && PAY_PATH.test(file));
    const reasons: RiskReason[] = [];
    if (lines >= 200 || lines === maxLines) reasons.push({ kind: 'large', lines });
    if (fn && fn.complexity >= 10)
      reasons.push({ kind: 'complex', function: fn.name, complexity: fn.complexity });
    if (imp >= 5) reasons.push({ kind: 'imported', by: imp });
    if (auth) reasons.push({ kind: 'auth' });
    if (payment) reasons.push({ kind: 'payment' });
    const score =
      lines / maxLines +
      (fn?.complexity ?? 0) / maxCx +
      imp / maxImp +
      (auth ? 0.8 : 0) +
      (payment ? 0.8 : 0);
    return { file, lines, layer: layerOf(file), score: Number(score.toFixed(3)), reasons };
  });
  scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  // The top auth and payment files always get in (backend first), then the rest by score, with
  // at least half the picks from the backend when it has enough files: server code is where
  // a bug costs most.
  const picked: RiskFile[] = [];
  const add = (f: RiskFile | undefined) => {
    if (f && picked.length < count && !picked.includes(f)) picked.push(f);
  };
  const isBackend = (f: RiskFile) => !isFrontendLayer(f.layer as Layer);
  const has = (kind: RiskReason['kind']) => (f: RiskFile) => f.reasons.some((r) => r.kind === kind);
  add(scored.find((f) => has('auth')(f) && isBackend(f)) ?? scored.find(has('auth')));
  add(scored.find((f) => has('payment')(f) && isBackend(f)) ?? scored.find(has('payment')));
  const backendQuota = Math.ceil(count / 2);
  for (const f of scored.filter(isBackend))
    if (picked.filter(isBackend).length < backendQuota) add(f);
  for (const f of scored) add(f);
  for (const f of picked) if (!f.reasons.length) f.reasons.push({ kind: 'main', lines: f.lines });
  return picked.sort((a, b) => b.score - a.score);
}
