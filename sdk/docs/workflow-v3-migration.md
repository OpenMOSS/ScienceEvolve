# Workflow v3 offline migration

Stop workspace writers and make a restorable backup of the private data directory and its registered SQLite database. Run from `sdk/` using the project's Node version and installed dependencies. Build the SDK first with `npm run build`. Pass one workspace data directory, or a single JSON template containing an `orchestration` field.

```sh
node scripts/migrate-workflow-v3.mjs /absolute/path/to/workspace-data
node scripts/migrate-workflow-v3.mjs /absolute/path/to/workspace-data --apply
```

The first command previews each project and configuration file. The second converts eligible records. Repeating it reports zero changes for converted records. Keep the JSON report. An error includes the affected ID and leaves that project's original data in place. Other eligible projects may already have committed.

Each flat group's members become scoped Agent nodes with parallel input edges. Main coordinates these groups. Project migration appends a workflow revision and updates the authoritative checkpoint in one SQLite transaction. It retains prior revisions, events and files. Draft, preset and scoped-workflow envelope versions keep their own contracts.

Resolve multiple Worker or Leader sessions for one Agent, missing checkpoints, unmapped checkouts and unfinished v2 execution or recovery ownership offline before starting the service. Preserve the original files and session records while investigating. A queued project with a verified initial node can start on v3. Completed projects retain their results.
