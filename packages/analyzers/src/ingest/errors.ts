export type IngestErrorCode =
  | 'repo_not_found'
  | 'branch_not_found'
  | 'commit_not_found'
  | 'clone_timeout'
  | 'too_many_files'
  | 'too_large'
  | 'invalid_zip'
  | 'unsafe_zip';

/**
 * A problem with the submission itself (bad URL, too big, unsafe zip). Retrying won't help,
 * and the message is shown to the evaluator as-is, so keep it plain.
 */
export class IngestError extends Error {
  constructor(
    readonly code: IngestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'IngestError';
  }
}
