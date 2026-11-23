/**
 * The PDF's HTML: a static document printed with JavaScript off and no network. Every value is
 * escaped because names, paths and messages come from the evaluated project.
 */
import type { ReportFinding, ReportView, SectionState } from '@codelens/shared';
import { createHash } from 'node:crypto';

export const escapeHtml = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const e = escapeHtml;

/** Identifies the report's content, so an unchanged report reuses its PDF. */
export const reportHash = (report: ReportView) =>
  createHash('sha256').update(JSON.stringify(report)).digest('hex').slice(0, 32);

const STATE: Record<SectionState, string> = {
  completed: 'Completed',
  skipped: 'Skipped',
  failed: 'Failed',
  running: 'Running',
  pending: 'Waiting',
};

const CSS = `
@page { size: A4; margin: 16mm 14mm; }
* { box-sizing: border-box; }
body { margin: 0; color: #0b0b0c; font: 10.5pt/1.45 "Segoe UI", Arial, "Noto Sans", sans-serif; }
h1 { font-size: 22pt; line-height: 1.15; margin: 0; font-weight: 600; }
h2 { font-size: 13pt; margin: 20px 0 6px; font-weight: 600; break-after: avoid; }
.head { display: flex; justify-content: space-between; align-items: baseline; }
.state { color: #66666c; font-size: 8.5pt; font-weight: 400; }
.mono { font-family: Consolas, "Courier New", monospace; font-size: 8.5pt; color: #47474b; overflow-wrap: anywhere; }
.verdict { display: flex; margin: 14px 0; border: 1px solid #d5d5d3; border-radius: 8px; overflow: hidden; break-inside: avoid; }
.verdict .text { flex: 1; padding: 14px 16px; }
.verdict h2 { font-size: 20pt; margin: 0 0 4px; }
.slab { width: 150px; padding: 12px 16px; background: #c6f432; }
.slab.off { background: #ebebe9; }
.slab strong { display: block; font-size: 30pt; line-height: 1.1; font-weight: 600; }
.flag { background: #0b0b0c; color: #fff; padding: 7px 12px; border-radius: 6px; margin: 4px 0; font-weight: 600; break-inside: avoid; }
.note { background: #f0f0ee; padding: 7px 10px; border-radius: 6px; color: #47474b; }
table { width: 100%; border-collapse: collapse; font-size: 9pt; }
th { text-align: left; color: #66666c; font-weight: 400; padding: 4px 6px; border-bottom: 1px solid #b9b9b6; }
td { padding: 4px 6px; border-bottom: 1px solid #e3e3e1; vertical-align: top; overflow-wrap: anywhere; }
tr { break-inside: avoid; }
.r { text-align: right; white-space: nowrap; }
.sev { font-weight: 600; text-transform: capitalize; white-space: nowrap; }
.diagram { margin: 8px 0; text-align: center; break-inside: avoid; }
.diagram svg { max-width: 100%; height: auto; }
.foot { margin-top: 18px; color: #66666c; font-size: 8pt; }
`;

function heading(title: string, state: SectionState, reason: string | null) {
  return `<div class="head"><h2>${e(title)}</h2><span class="state">${STATE[state]}</span></div>${
    reason ? `<p class="note">${e(reason)}</p>` : ''
  }`;
}

const findingsTable = (rows: ReportFinding[]) =>
  `<table><thead><tr><th>Severity</th><th>Issue</th><th>Source</th><th>Where</th></tr></thead><tbody>${rows
    .map(
      (f) =>
        `<tr><td class="sev">${e(f.severity)}</td><td>${e(f.title)}${
          f.detail ? `<br><span class="state">${e(f.detail)}</span>` : ''
        }</td><td>${f.source === 'ai' ? 'AI' : 'Deterministic'}</td><td class="mono">${f.evidence
          .slice(0, 2)
          .map((x) => e(x.label))
          .join('<br>')}</td></tr>`,
    )
    .join('')}</tbody></table>`;

export type PdfDiagrams = { architecture: string | null; er: string | null };

/** `diagrams` are SVGs already rendered and sanitised, or null when that failed. */
export function reportHtml(report: ReportView, diagrams: PdfDiagrams): string {
  const { header: h, verdict: v, sections: s } = report;
  const out: string[] = [];
  const figure = (svg: string | null, source: string | null) =>
    svg
      ? `<div class="diagram">${svg}</div>`
      : source
        ? '<p class="note">This diagram could not be drawn.</p>'
        : '';

  out.push(
    `<h1>${e(h.submitterName)}</h1><div class="mono">${e(h.repoUrl ?? 'Zip upload')}${
      h.commitSha ? ` · ${e(h.commitSha.slice(0, 7))}` : ''
    } · ${e(h.createdAt.slice(0, 10))}</div>`,
    `<div class="verdict"><div class="text"><h2>${e(v.headline)}</h2><div>${e(v.summary)}</div>${
      v.adjusted ? '<div class="state">Adjusted by evaluator</div>' : ''
    }</div><div class="slab${v.total !== null && v.runResult !== 'failed' ? '' : ' off'}"><span class="state">Score of 100</span><strong>${
      v.total !== null ? v.total.toFixed(1) : '–'
    }</strong><span class="mono">${e(v.tierLabel ?? '')}</span></div></div>`,
    ...v.redFlags.map(
      (f) =>
        `<div class="flag">${f.kind === 'committed_secret' ? 'Committed secret' : 'Auth bypass'}: ${e(f.title)}</div>`,
    ),
  );

  out.push(heading('Scores', s.scores.state, s.scores.reason));
  if (s.scores.data) {
    out.push(
      `<table><thead><tr><th>Category</th><th class="r">Score</th><th class="r">Weight</th><th class="r">Points</th></tr></thead><tbody>${s.scores.data.categories
        .map(
          (c) =>
            `<tr><td>${e(c.label)}${c.adjusted ? ' (adjusted)' : ''}${
              c.overrideNote ? `<br><span class="state">${e(c.overrideNote)}</span>` : ''
            }</td><td class="r">${c.included ? c.effectiveRaw.toFixed(1) : '–'}</td><td class="r">${
              c.included ? c.weight.toFixed(1) : 'excluded'
            }</td><td class="r">${c.included ? c.weighted.toFixed(1) : '–'}</td></tr>`,
        )
        .join('')}</tbody></table>`,
    );
  }

  out.push(heading('Run status', s.run.state, s.run.reason));
  if (s.run.data) {
    const r = s.run.data;
    out.push(
      `<table><tbody><tr><td>Fallback tier</td><td>${e(r.tierLabel ?? '–')}</td></tr>${
        r.install
          ? `<tr><td>Install</td><td>${r.install.installed} of ${r.install.packages} packages</td></tr>`
          : ''
      }${r.backend ? `<tr><td>Backend</td><td>${r.backend.ok ? 'Healthy' : 'Not up'}</td></tr>` : ''}${
        r.frontend
          ? `<tr><td>Frontend</td><td>${r.frontend.ok ? 'Serves HTML' : 'Not up'}</td></tr>`
          : ''
      }${r.causes
        .map((c) => `<tr><td>Cause (${e(c.part)})</td><td>${e(c.detail)}</td></tr>`)
        .join('')}${r.mocks
        .map((m) => `<tr><td>Mocked service</td><td>${e(m.service)}, ${m.count} calls</td></tr>`)
        .join('')}</tbody></table>`,
    );
  }

  out.push(heading('Architecture', s.architecture.state, s.architecture.reason));
  if (s.architecture.data) {
    const a = s.architecture.data;
    out.push(
      ...a.summary.map((c) => `<p>${e(c.statement)} <span class="state">(AI)</span></p>`),
      figure(diagrams.architecture, a.diagrams.architecture),
      figure(diagrams.er, a.diagrams.er),
    );
  }

  out.push(heading('Feature map', s.features.state, s.features.reason));
  if (s.features.data?.length) {
    out.push(
      `<table><thead><tr><th>Feature</th><th>Page</th><th>Models</th><th>Status</th></tr></thead><tbody>${s.features.data
        .map(
          (f) =>
            `<tr><td>${e(f.name)}</td><td class="mono">${e(f.page ?? '–')}</td><td>${e(
              f.models.join(', ') || '–',
            )}</td><td>${e(f.status.replace('_', ' '))}</td></tr>`,
        )
        .join('')}</tbody></table>`,
    );
  }

  out.push(heading('API results', s.api.state, s.api.reason));
  if (s.api.data?.length) {
    out.push(
      `<table><thead><tr><th>Route</th><th>Result</th><th class="r">Latency</th></tr></thead><tbody>${s.api.data
        .map(
          (r) =>
            `<tr><td class="mono">${e(r.method)} ${e(r.path)}</td><td>${e(
              r.status.replace('_', ' '),
            )}</td><td class="r">${r.latencyMs === null ? '–' : `${r.latencyMs} ms`}</td></tr>`,
        )
        .join('')}</tbody></table>`,
    );
  }

  out.push(heading('Issues by severity', s.issues.state, s.issues.reason));
  if (s.issues.data?.length) out.push(findingsTable(s.issues.data));

  out.push(heading('Code quality (not scored)', s.quality.state, s.quality.reason));
  if (s.quality.data?.findings.length) out.push(findingsTable(s.quality.data.findings));

  out.push(heading('Viva', s.viva.state, s.viva.reason));
  if (s.viva.data) {
    out.push(
      s.viva.data.percent !== null
        ? `<p>Viva score ${s.viva.data.percent.toFixed(1)} of 100.</p>`
        : '<p>No viva score yet.</p>',
    );
  }

  out.push(
    '<p class="foot">CodeLens recommends, the evaluator decides. Every finding links to its evidence in the app.</p>',
  );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${e(
    h.submitterName,
  )} report</title><style>${CSS}</style></head><body>${out.join('')}</body></html>`;
}
