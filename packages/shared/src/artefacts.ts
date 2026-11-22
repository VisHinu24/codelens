/**
 * Object-storage layout: `s3://<bucket>/{org}/{evaluation}/...`.
 * Postgres stores these keys; the bucket name comes from config.
 */
export const artefactKeys = (orgId: string, evaluationId: string) => {
  const root = `${orgId}/${evaluationId}`;
  return {
    root,
    manifest: `${root}/manifest.json`,
    astIndexDir: `${root}/ast-index/`,
    astIndex: (file: string) => `${root}/ast-index/${file}`,
    logsDir: `${root}/logs/`,
    log: (name: string) => `${root}/logs/${name}`,
    apiTraces: `${root}/api-traces.jsonl`,
    reportJson: `${root}/report.json`,
    reportPdf: `${root}/report.pdf`,
    /** Install/setup outputs (result, evidence). */
    setupFile: (name: string) => `${root}/setup/${name}`,
    /** API test outputs (per-route results, evidence); traces are `apiTraces`. */
    apiFile: (name: string) => `${root}/api/${name}`,
    /** Runtime outputs (boot ladder result, evidence). */
    runtimeFile: (name: string) => `${root}/runtime/${name}`,
    /** Static analysis outputs (report, findings, evidence, ...). */
    staticFile: (name: string) => `${root}/static/${name}`,
    /** AI stage outputs (validated claims, rejected claims, `usage.json` with tokens and cost). */
    aiFile: (name: string) => `${root}/ai/${name}`,
    /** Raw output of one pipeline stage. */
    stageResult: (stage: string) => `${root}/stages/${stage}.json`,
  };
};
export type ArtefactKeys = ReturnType<typeof artefactKeys>;

/** LLM replies cached per commit, shared by every evaluation of the org (`<prefix><commit>/<hash>.json`). */
export const aiCachePrefix = (orgId: string) => `${orgId}/ai-cache/`;

/** Uploaded zips belong to the submission (re-runs reuse them), not to one evaluation. */
export const submissionZipKey = (orgId: string, uploadId: string) =>
  `${orgId}/uploads/${uploadId}/source.zip`;
