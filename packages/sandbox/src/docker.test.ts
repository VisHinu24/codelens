import { describe, expect, it } from 'vitest';
import { DockerError } from './docker';

const failed = (stderr: string) =>
  new DockerError(['run', '-d', '--rm', 'image'], {
    code: 125,
    stdout: '',
    stderr,
    timedOut: false,
  });

describe('DockerError', () => {
  it("keeps Docker's error, not the --help hint after it", () => {
    const err = failed(
      "Unable to find image 'codelens/sandbox-node:20' locally\n" +
        'docker: Error response from daemon: pull access denied for codelens/sandbox-node\n\n' +
        "Run 'docker run --help' for more information\n",
    );
    expect(err.message).toBe(
      'docker run -d --rm failed: docker: Error response from daemon: pull access denied for codelens/sandbox-node',
    );
  });

  it('falls back to the exit code when Docker printed nothing', () => {
    expect(failed('').message).toBe('docker run -d --rm failed: exit code 125');
  });
});
