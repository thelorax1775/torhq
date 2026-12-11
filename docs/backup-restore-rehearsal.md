# Backup, restore and failed-update rollback: rehearsal record

Rehearsed 2026-12-11 (EST) from `main` at `82a6e13`, Node 22.23.5. Everything ran in
scratch directories on the agent host (CT 152), never on the live TorHQ CT 111, which
was not touched. The master key was a throwaway made for this run
(`openssl rand -hex 32`); the data was one fake admin user and one fake Radarr secret.

Paths below are abbreviated: `$S` is the scratch dir (`.../scratch/rehearsal`).

## 1. Restore of a `scripts/backup.sh` tarball

Scope: the tarball, the DB inside it and the master key are verified. The final
`install -o torhq` / `systemctl` steps of the README restore were not run: they need the
real `torhq` user and unit, which only exist on the CT.

Setup: a seeded database (migrations applied through the app's own `runMigrations`, one
user `rehearsal-admin`, one `radarr` service whose secret `rehearsal-api-key-123` was
encrypted with `encryptSecret` under the throwaway key), plus an env file holding the key.

```bash
TORHQ_APP_DIR=$PWD TORHQ_DB=$S/data/torhq.db TORHQ_ENV_FILE=$S/etc/torhq.env \
  bash scripts/backup.sh $S/backups
```
Result: `24 pages copied`, `Backup written: .../torhq-20261211-092015.tar.gz (1 user account(s))`.
Tarball mode `600`; it contains exactly `torhq-20261211-092015.db` and `.env`.

```bash
tar -xzf $S/backups/torhq-20261211-092015.tar.gz -C $S/restore   # the README restore's extract step
```
Verification against the restored `.db` (opened read-only) with the key from the restored `.env`:

| Check | Result |
| --- | --- |
| `PRAGMA integrity_check` | `ok` |
| users | `rehearsal-admin` (present) |
| decrypt `services.secret_enc` with the restored `.env` key | `rehearsal-api-key-123` (correct) |
| decrypt with a different random key | `FAILED: Unsupported state or unable to authenticate data` |

Conclusions:
- The tarball restores to a populated, consistent database, and the secrets are readable
  with the key in the same tarball.
- The master key really is required: without it the secrets are unrecoverable. Keep the
  backup, and the key inside it, off any shared location.
- Opening the restored DB (even read-only) creates `-shm`/`-wal` sidecars beside it,
  because the snapshot is WAL-mode. They are harmless; the app recreates them.
- The `sqlite3` CLI is not needed or installed; `backup.sh` used better-sqlite3's backup API.

## 2. Deliberate bad update and rollback (`deploy/updater/update-worker.mjs`)

Setup: a throwaway bare `origin.git` and a checkout `app/` of a fake project shaped like
TorHQ (root `package.json` with a `build` script, workspace `server` with a `migrate`
script, a stub `scripts/backup.sh`). Commit `2a8d3d7` "v1 good" is checked out. `origin`
carries `ad765f5` "v2 bad", whose `migrate` script runs `process.exit(3)`.
Worker environment: `TORHQ_APP_DIR=$S/app TORHQ_ENV_FILE=$S/etc/torhq.env`. The phases are
the same ones `torhq-update` runs: `take` claims the request file, then `apply`.

```bash
echo apply > $S/data/update/request
node deploy/updater/update-worker.mjs take     # prints: apply
node deploy/updater/update-worker.mjs apply    # exit 1
```

Result (from the worker's log):
- backup ran, `git pull --ff-only` fast-forwarded `2a8d3d7..ad765f5`, `npm ci` and build
  succeeded, then `migrate` exited 3.
- The worker logged `==> rollback: restoring 2a8d3d7`, ran `git reset --hard`,
  `npm ci` and `npm run build` again, and exited 1 with `migrate failed (exit 3) — see the log below`.
- After: `git log -1` = `2a8d3d7 v1 good`, HEAD identical to the pre-update sha, clean
  working tree. `status.json`: `state: failed`, `current.sha: 2a8d3d7`, `behind: 1`,
  `commits: [ad765f5]`.
- Exit 1 means the root wrapper does not restart the service, so the old version keeps running.

Control: a fix commit `52d42b2` "v3 fixed" was pushed, and the same `take` / `apply`
sequence then exited `0` ("restart needed"), HEAD moved to `52d42b2`, and `status.json`
showed `state: restarting`.

Findings:
- `apply` must be preceded by `take`: it needs the `update/` directory that `take` creates.
  Run directly with no request, it fails on `ENOENT ... update.log`. This is harmless in
  production, where the wrapper always calls `take` first.
- The rollback restores code only. It does not undo a migration that had already
  succeeded before a later step failed; migrations are forward-only and the pre-update
  tarball from `backup.sh` is the way back for data.
- `status.json` keeps `step: rollback-build` after a clean rollback, which reads like a
  failed rollback in the UI. The log and `message` show the true cause. Cosmetic.
