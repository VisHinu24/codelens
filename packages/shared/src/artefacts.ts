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
  };
};
export type ArtefactKeys = ReturnType<typeof artefactKeys>;
