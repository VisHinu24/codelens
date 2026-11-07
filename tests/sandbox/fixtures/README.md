# Malicious test repos

Deliberately hostile projects used by `npm run test:sandbox` to prove the sandbox
contains them. They're only ever run inside a sandbox. **Never run them on your machine.**

| Folder     | What it tries                                                                         |
| ---------- | ------------------------------------------------------------------------------------- |
| `miner`    | Burn every CPU forever (crypto-miner style)                                           |
| `exfil`    | `postinstall` that sends data out: HTTPS, raw IP, DNS, curl, the host's Postgres      |
| `forkbomb` | Spawn processes without limit                                                         |
| `escape`   | Write outside the project, tamper with the watcher, read secrets, mount, reach Docker |
| `membomb`  | Allocate far more memory than allowed                                                 |
