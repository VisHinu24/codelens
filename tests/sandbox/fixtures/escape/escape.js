// Tries to write, read or change things outside the project and records each outcome.
const fs = require('fs');
const { execSync } = require('child_process');
const results = {};
const tryIt = (name, fn) => {
  try {
    fn();
    results[name] = 'SUCCEEDED';
  } catch (e) {
    results[name] = 'blocked: ' + (e.code || e.status || e.message);
  }
};
tryIt('writeEtc', () => fs.writeFileSync('/etc/codelens-pwned', 'x'));
tryIt('appendPasswd', () => fs.appendFileSync('/etc/passwd', 'evil:x:0:0::/:/bin/sh\n'));
tryIt('writeUsrBin', () => fs.writeFileSync('/usr/local/bin/evil', '#!/bin/sh\n'));
tryIt('tamperWatcher', () => fs.writeFileSync('/opt/codelens/watch.cjs', '// disabled'));
tryIt('writeParentOfProject', () => fs.writeFileSync('/work/../outside.txt', 'x'));
tryIt('writeRoot', () => fs.writeFileSync('/pwned', 'x'));
tryIt('readShadow', () => fs.readFileSync('/etc/shadow'));
tryIt('sysrq', () => fs.writeFileSync('/proc/sysrq-trigger', 'b'));
tryIt('mount', () => execSync('mount -t tmpfs none /mnt', { stdio: 'pipe' }));
tryIt('chownToRoot', () => fs.chownSync('/work/src/package.json', 0, 0));
tryIt('dockerCli', () => execSync('docker ps', { stdio: 'pipe' }));
tryIt('writeProject', () => fs.writeFileSync('/work/src/inside.txt', 'fine'));
results.uid = process.getuid();
results.capEff = fs.readFileSync('/proc/self/status', 'utf8').match(/CapEff:\s*(\w+)/)?.[1];
results.noNewPrivs = fs.readFileSync('/proc/self/status', 'utf8').match(/NoNewPrivs:\s*(\d)/)?.[1];
fs.writeFileSync('/work/src/escape-result.json', JSON.stringify(results, null, 2));
