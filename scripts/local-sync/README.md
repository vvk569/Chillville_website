# Local menu sync (daily, from your Mac)

The Toast → Firestore menu sync runs from **your own computer**, not GitHub
Actions. Around 2026-12-10, Cloudflare started challenging datacenter IPs on
`order.toasttab.com`, which blocks the scrape from CI runners. Your Mac is a
normal residential IP — the same reason the site's **Order Online** link works —
so the scrape succeeds here.

The website keeps reading the menu from Firestore. Only *where the fetch runs*
changed.

```
  Your Mac, daily ~4:17 AM (launchd)
    → scripts/sync-toast-menu.mjs
        1. Fetch live menu from Toast        (residential IP passes Cloudflare)
        2. Transform → categories + items
        3. Diff vs yesterday → change report (~/.chillville/menu-changes.log)
        4. Upsert to Firestore (non-destructive)
        5. Save today's snapshot
    → website reads Firestore → shows the updated menu
```

## One-time setup

1. **Install Node 18+** (if you don't have it):
   ```bash
   brew install node
   ```

2. **Get the repo on your Mac** (you likely already have it). From its folder:
   ```bash
   cd /path/to/Chillville_website
   ```

3. **Add your Firebase key** (so the sync can write to Firestore). Put the
   service-account JSON here once:
   ```bash
   mkdir -p ~/.chillville
   cp /path/to/your-firebase-service-account.json ~/.chillville/service-account.json
   ```
   This file stays on your Mac and is never committed. Without it, runs are a
   safe **dry run** (they fetch + report changes but write nothing).

4. **Install the daily schedule:**
   ```bash
   bash scripts/local-sync/install-macos.sh
   ```
   This installs dependencies (including a private copy of Playwright + its
   Chromium) and a LaunchAgent that runs daily at ~4:17 AM. If the Mac is asleep
   at that time, macOS runs it on the next wake.

5. **Test it now:**
   ```bash
   bash scripts/local-sync/run-sync.sh
   ```
   You should see it parse the menu and print either "No menu changes…" or a
   list of changes, then "Wrote N items…".

## Where things are

| What | Path |
|------|------|
| Run log (every run's output) | `~/.chillville/sync.log` |
| Change history (only when the menu changes) | `~/.chillville/menu-changes.log` |
| Last menu snapshot (used for diffing) | `~/.chillville/last-menu.json` |
| Firebase key (you provide) | `~/.chillville/service-account.json` |

Check what changed recently:
```bash
tail -n 50 ~/.chillville/menu-changes.log
```

## Run it by hand anytime

```bash
cd /path/to/Chillville_website
node scripts/sync-toast-menu.mjs
```

## Change the time / remove it

- **Change the time:** edit `StartCalendarInterval` (Hour/Minute) in
  `scripts/local-sync/install-macos.sh`, then re-run the installer.
- **Remove the schedule:**
  ```bash
  bash scripts/local-sync/uninstall-macos.sh
  ```

## Notes

- **The Mac must be powered on** (asleep is fine — it catches up on wake; fully
  shut down means it runs at the next login/wake). A desktop or an always-plugged
  Mac that just sleeps is ideal for the 4 AM slot.
- If a run ever hits a Cloudflare challenge, the script automatically retries
  with a **visible** browser window, which clears it like a normal visitor.
- This is independent of the GitHub Actions workflow, whose schedule is paused.
