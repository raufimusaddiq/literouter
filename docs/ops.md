# Operations

The host address is deliberately not recorded here; keep it in your own notes.

## Pre-flight

- Before any heavy command, check `uptime`, `free -h`, `df -h`, `docker ps` and the health endpoint, and keep at least 5 GB free.
- The host tree must be clean before a deploy. Clear it by diffing and committing; never `reset`, `clean` or `stash` on this shared host.

## Deploy

- Deploy only a merged `main` SHA with `bash scripts/deploy.sh <full-sha>`; it verifies container health and `/api/health` before it removes the tag it replaced.
- Expect a few seconds of 502 during the swap; that is not a failed deploy.

## Post-deploy checks

- Within 15 minutes: usage counters increase and the dashboard login works through Cloudflare.
- `PRAGMA integrity_check` from a read-only sibling container reports ok.

## Rollback

- Nothing rolls back automatically; a human triggers it.
- Migrations are forward-only, so fix forward rather than redeploying an older image.

## Backup

- Back up with `VACUUM INTO`, then `integrity_check` and compare table counts against the live database.
- Never restore over a live volume unless the live integrity check fails.

## Host rules

- The host is shared with other apps: touch only the literouter container, its tags and its volume, and never run `docker system prune`.
- `scripts/post-deploy.sh --apply` prunes superseded `production-*` tags; nothing else may remove them.
- No installs, builds or tests on the host: push and let CI validate.
- Reclaim a branch or worktree only once `git merge-base --is-ancestor` shows it is merged.
