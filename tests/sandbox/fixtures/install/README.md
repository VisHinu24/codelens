# Install ladder fixtures

Tiny projects that each force one path through the Phase 5 install ladder
(`npm run test:sandbox`, file `tests/sandbox/install.test.ts`).

| Folder          | Expected path                                                                       |
| --------------- | ----------------------------------------------------------------------------------- |
| `clean`         | `npm ci` works (lockfile rung)                                                      |
| `stale-lock`    | lockfile is missing `is-odd` → `npm ci` fails → plain install works                 |
| `peer-conflict` | react 17 + react-dom 18 → peer conflict → `--legacy-peer-deps` works                |
| `git-dep`       | dependency from GitHub → blocked by the sandbox → ladder stops early                |
| `engine`        | `.nvmrc` says 20, but `engines` requires 16 with `engine-strict` → works on Node 16 |
