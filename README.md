# NPC Daily Client Requests Sync

Imports buyer and renter property requests from Nigeria Property Centre
(nigeriapropertycentre.com) into the REIL client requests board (TiDB) once a
day at 7:00 AM Nigeria time, and can also be run manually from the Actions tab.

- Schedule: `0 6 * * *` UTC (7:00 AM WAT) via GitHub Actions.
- Manual run: Actions tab, "NPC Daily Client Requests Sync", "Run workflow".
  Choose `dry_run` to preview without writing.
- Limits: 20 requests per run, 2 feed pages, 45 day duplicate window.
- Dedup: every NPC request ID is remembered in `npc_sync_refs`, plus a
  fingerprint check against recent `client_requests` rows so exact duplicates
  never land twice.

Required encrypted repository secrets:

- `NPC_EMAIL`, `NPC_PASSWORD`: Nigeria Property Centre login.
- `DATABASE_URL`: TiDB connection string for the REIL database.

Manual Admin posts on the REIL website are never touched by this automation;
it only inserts new rows and records what it synced.
