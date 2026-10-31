# Benchmark set

Real MERN repos, labelled by hand. They measure CodeLens's main promise: **≥ 70% of supported repos run with no human input.**

- Target: **150 repos**. Phase 0 exit gate: **≥ 50 labelled**.
- Must cover all 4 layouts (`split_folders`, `root_server_nested_client`, `workspaces`, `single_package`) and npm, yarn and pnpm.
- Include a few `unsupported` repos (Next.js, NestJS, etc.) to check they're flagged instead of crashing.
- Mix origins: student, hackathon and tutorial-based. Don't include only repos that are known to work.

## Adding a repo

Add an entry to [`repos.json`](repos.json):

```json
{
  "id": "student-ecommerce-01",
  "repoUrl": "https://github.com/<owner>/<repo>",
  "commit": "a1b2c3d",
  "origin": "student",
  "layout": "split_folders",
  "packageManager": "npm",
  "expectedToRun": true,
  "knownIssues": ["needs MONGO_URI", "README start command is wrong"],
  "labelledBy": "your-name"
}
```

**How to label:**

| Field            | How to decide                                                                                                                                                                                                                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `layout`         | `client/` + `server/` (or `frontend/` + `backend/`) → `split_folders`. Express at root + `client/` → `root_server_nested_client`. `workspaces` field or `pnpm-workspace.yaml` → `workspaces`. One `package.json` with Express serving the React build → `single_package`. Anything else → `unsupported`. |
| `packageManager` | From the lockfile: `package-lock.json` → `npm`, `yarn.lock` with `__metadata` → `yarn_berry`, other `yarn.lock` → `yarn_classic`, `pnpm-lock.yaml` → `pnpm`. No lockfile → `npm`.                                                                                                                        |
| `expectedToRun`  | Could a person get it running by installing, adding env values and running the documented start command, without editing code?                                                                                                                                                                           |
| `knownIssues`    | Short notes on what a human hits: missing env vars, broken scripts, paid APIs, etc.                                                                                                                                                                                                                      |
| `commit`         | Pin the commit you labelled so results stay comparable.                                                                                                                                                                                                                                                  |

## Running

```bash
npm run bench
```

Checks `repos.json`, prints coverage and shows whether the ≥ 50 gate passes.

Once the pipeline can run repos end to end (Phases 1–7), each build writes a results file with one JSON object per line: `{ "id", "runResult", "assisted" }`. Then run:

```bash
npm run bench -- --results benchmark/results/<build>.jsonl
```

This reports the auto-run rate and the assisted run rate.
