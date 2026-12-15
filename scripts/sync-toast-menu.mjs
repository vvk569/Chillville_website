// @ts-nocheck
/**
 * Toast → Firestore menu sync.
 *
 * Reads the live menu embedded in the restaurant's public Toast online-ordering
 * page (window.__OO_STATE__) and upserts it into the same Firestore collections
 * the website reads (`categories{SUFFIX}` / `menuItems{SUFFIX}` — see
 * lib/menu-firestore.ts).
 *
 * WHERE THIS RUNS: on a personal computer (a residential IP Cloudflare trusts),
 * scheduled daily — NOT on GitHub Actions. Around 2026-12-10 Cloudflare began
 * challenging datacenter IPs on order.toasttab.com, which blocks CI runners. A
 * home/shop machine is treated like any normal visitor, the same reason the
 * site's "Order Online" link works. See scripts/local-sync/README.md.
 *
 * Design goals:
 *  - Non-destructive: merges writes, never deletes. Items that disappear from
 *    Toast are marked isAvailable:false (so curated images/descriptions survive).
 *  - Curated-safe: the website resolves product photos by name from the bundled
 *    images on read, so this sync only needs names/prices/availability. It only
 *    writes a `description` when Toast actually has one (never blanks a curated
 *    ingredients line).
 *  - Price is authoritative from Toast; availability mirrors Toast's outOfStock.
 *  - Reports what changed since the last run (added / removed / price /
 *    availability / renamed / moved) and appends it to a local change log.
 *
 * Env:
 *   TOAST_ORDER_URL              (optional) the public order.toasttab.com/online/... URL
 *   FIREBASE_SERVICE_ACCOUNT     service-account JSON string, or
 *   FIREBASE_SERVICE_ACCOUNT_B64 the same, base64-encoded, or
 *   FIREBASE_SERVICE_ACCOUNT_FILE path to a JSON key file. If none of these are
 *                                set, the key is read from
 *                                <STATE_DIR>/service-account.json when present;
 *                                otherwise the script runs as a DRY RUN (prints a
 *                                summary + change report, writes
 *                                ./toast-sync-dryrun.json, touches no database).
 *   CHILLVILLE_STATE_DIR         (optional) where the last-menu snapshot, change
 *                                log and (optional) key live. Default ~/.chillville
 *   MENU_COLLECTION_SUFFIX       (optional) e.g. "_v2" to target a staging copy.
 *   CHROMIUM_PATH                (optional) explicit Chromium executable path.
 *   HEADLESS_ONLY=1              (optional) never fall back to a visible browser.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// playwright is imported lazily inside scrapeOnce() so the change-detection
// helpers can be imported (and tested) without it installed.

const TOAST_URL =
  process.env.TOAST_ORDER_URL ||
  "https://order.toasttab.com/online/urban-indulge-llc-1243-rossview-road-suite-102";
const SUFFIX = process.env.MENU_COLLECTION_SUFFIX ?? "";

// Local state (last menu snapshot + change log + optional key). Lives outside
// the repo so it survives re-clones and is never committed.
const STATE_DIR =
  process.env.CHILLVILLE_STATE_DIR || path.join(os.homedir(), ".chillville");
const SNAPSHOT_PATH = path.join(STATE_DIR, "last-menu.json");
const CHANGELOG_PATH = path.join(STATE_DIR, "menu-changes.log");

// Menu groups (sub-sections) to hide from the website. These are helper groups
// that exist in Toast only to power modifiers (so a combo can offer choices),
// plus any junk/test groups. Matched by exact group name.
const EXCLUDED_GROUPS = new Set(["Combo Boba Options", "fdgf"]);

// Toast top-level menu name  →  website category slug. Toast categories not
// listed here have no page on the site yet and are skipped (and reported).
const CATEGORY_MAP = {
  Boba: "boba",
  Cookies: "cookies",
  Donuts: "donuts",
  "Ice Cream": "ice-cream",
  Shakes: "ice-cream-shakes",
  Muffins: "muffins",
  "Cheese Cakes": "cheesecakes",
  Chocolates: "chocolates",
  Brownies: "brownies",
  Indian: "indian",
  Croissant: "croissant",
  Breads: "breads",
  Bakery: "bakery",
};

// Accent + display name + order per slug, mirroring lib/menu.ts.
const CATEGORY_META = {
  boba: { name: "Boba", accent: "#c9a26b", order: 1 },
  cookies: { name: "Cookies", accent: "#a4713f", order: 2 },
  donuts: { name: "Donuts", accent: "#d9b486", order: 3 },
  "ice-cream-shakes": { name: "Milkshakes", accent: "#c58f6a", order: 4 },
  "ice-cream": { name: "Ice Cream", accent: "#d9b486", order: 5 },
  muffins: { name: "Muffins", accent: "#c7a978", order: 6 },
  cheesecakes: { name: "Cheesecakes", accent: "#c9a26b", order: 7 },
  chocolates: { name: "Chocolates", accent: "#8fae7b", order: 8 },
  brownies: { name: "Brownies", accent: "#7a4a2b", order: 9 },
  indian: { name: "Indian", accent: "#b5793f", order: 10 },
  croissant: { name: "Croissant", accent: "#d9b486", order: 11 },
  breads: { name: "Breads", accent: "#c7a978", order: 12 },
  bakery: { name: "Bakery", accent: "#cf9f66", order: 13 },
};

async function scrapeOnce({ headful = false } = {}) {
  const { chromium } = await import("playwright");
  const launchOpts = { headless: !headful, args: ["--no-sandbox"] };
  if (process.env.CHROMIUM_PATH) launchOpts.executablePath = process.env.CHROMIUM_PATH;
  const browser = await chromium.launch(launchOpts);
  try {
    const page = await browser.newPage({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      locale: "en-US",
      viewport: { width: 1366, height: 900 },
      extraHTTPHeaders: {
        "Accept-Language": "en-US,en;q=0.9",
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      },
    });
    // The menu lives in an inline script in the initial HTML, so we only need
    // the document — not "networkidle", which never settles because Toast keeps
    // background connections open.
    await page.goto(TOAST_URL, { waitUntil: "domcontentloaded", timeout: 90000 });
    // Wait until the embedded menu state is populated with Menu groups. A visible
    // (headful) browser may need a few extra seconds to clear a Cloudflare
    // interstitial first, so give it a longer window.
    await page
      .waitForFunction(
        () => {
          const s = window.__OO_STATE__;
          return (
            s &&
            Object.values(s).some(
              (v) => v && v.__typename === "Menu" && Array.isArray(v.groups)
            )
          );
        },
        { timeout: headful ? 45000 : 30000 }
      )
      .catch(() => {});
    const state = await page.evaluate(() => window.__OO_STATE__ || null);
    if (!state) {
      // Diagnostic: show what we actually got (likely a bot-challenge page).
      const info = await page.evaluate(() => ({
        title: document.title,
        text: (document.body ? document.body.innerText : "").slice(0, 300),
      }));
      console.log("DIAGNOSTIC title:", JSON.stringify(info.title));
      console.log("DIAGNOSTIC body:", JSON.stringify(info.text.replace(/\s+/g, " ")));
      throw new Error("window.__OO_STATE__ not found on the Toast page");
    }
    return state;
  } finally {
    await browser.close();
  }
}

/**
 * Scrape with retries, then (on a personal machine) one visible-browser attempt.
 * Toast fronts its page with Cloudflare; a headless retry clears the occasional
 * blip, and a final headful attempt clears a sticky interstitial the way a real
 * user would. The headful fallback is skipped on CI (no display) and when
 * HEADLESS_ONLY=1.
 */
async function scrapeToast() {
  const attempts = 4;
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await scrapeOnce({ headful: false });
    } catch (e) {
      lastErr = e;
      console.log(`Scrape attempt ${i}/${attempts} (headless) failed: ${e.message}`);
      if (i < attempts) {
        const waitMs = 5000 * i; // 5s, 10s, 15s
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  if (!process.env.CI && process.env.HEADLESS_ONLY !== "1") {
    try {
      console.log("Retrying with a visible browser window (headful)…");
      return await scrapeOnce({ headful: true });
    } catch (e) {
      lastErr = e;
      console.log(`Headful attempt failed: ${e.message}`);
    }
  }
  throw lastErr;
}

/** Walk the Toast cache into flat category + item records. */
function transform(state) {
  const menus = Object.values(state).filter(
    (v) => v && v.__typename === "Menu" && Array.isArray(v.groups)
  );

  const items = [];
  const usedSlugs = new Set();
  const skipped = new Set();
  let sortOrder = 0;

  for (const menu of menus) {
    const slug = CATEGORY_MAP[menu.name];
    if (!slug) {
      skipped.add(menu.name);
      continue;
    }
    usedSlugs.add(slug);
    for (const group of menu.groups) {
      // Skip helper/utility groups that exist only to power Toast modifiers
      // (e.g. "Combo Boba Options" feeds the Lunch Combo boba picker) or junk
      // groups — they must not appear as sections on the website.
      if (EXCLUDED_GROUPS.has((group.name || "").trim())) continue;
      for (const it of group.items || []) {
        if (!it || !it.name) continue;
        const priceNum = Array.isArray(it.prices) ? it.prices[0] : undefined;
        items.push({
          id: it.guid,
          categorySlug: slug,
          name: it.name,
          subcategory: group.name || null,
          description: (it.description || "").trim(), // only written when non-empty
          priceInCents:
            typeof priceNum === "number" ? Math.round(priceNum * 100) : null,
          isAvailable: it.outOfStock !== true,
          sortOrder: sortOrder++,
        });
      }
    }
  }

  const categories = [...usedSlugs]
    .map((slug) => ({ id: slug, slug, ...CATEGORY_META[slug], active: true }))
    .sort((a, b) => a.order - b.order);

  return { categories, items, skipped: [...skipped] };
}

/** Load the Firebase service account from env (string/base64/file) or STATE_DIR. */
function loadServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  if (raw && raw.trim()) return JSON.parse(raw);
  if (b64 && b64.trim()) return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  // Local runs: read the key from a file on this machine (never committed).
  const file =
    process.env.FIREBASE_SERVICE_ACCOUNT_FILE ||
    path.join(STATE_DIR, "service-account.json");
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  return null;
}

function getDb() {
  const svc = loadServiceAccount();
  if (!svc) return null;
  // Imported lazily so a dry run never needs firebase-admin installed.
  return import("firebase-admin/app").then(async ({ cert, getApps, initializeApp }) => {
    const { getFirestore } = await import("firebase-admin/firestore");
    const app = getApps()[0] ?? initializeApp({ credential: cert(svc) });
    return getFirestore(app);
  });
}

async function writeFirestore(db, { categories, items }) {
  const catCol = `categories${SUFFIX}`;
  const itemCol = `menuItems${SUFFIX}`;

  // Upsert categories.
  let batch = db.batch();
  for (const c of categories) {
    const { id, ...data } = c;
    batch.set(db.collection(catCol).doc(id), data, { merge: true });
  }
  await batch.commit();

  // Upsert items (merge; omit empty description so curated text survives).
  const liveIds = new Set(items.map((i) => i.id));
  const CHUNK = 400;
  for (let i = 0; i < items.length; i += CHUNK) {
    batch = db.batch();
    for (const it of items.slice(i, i + CHUNK)) {
      const { id, description, ...rest } = it;
      const data = { ...rest, syncedFrom: "toast", syncedAt: Date.now() };
      if (description) data.description = description;
      batch.set(db.collection(itemCol).doc(id), data, { merge: true });
    }
    await batch.commit();
  }

  // Reconcile: anything in Firestore not in this Toast pull → mark unavailable.
  // This read is best-effort: the prices/availability writes above already
  // succeeded, so a transient failure here (e.g. a Firestore quota blip) must
  // NOT fail the whole run. We log it and move on; the next run reconciles.
  let staleDisabled = 0;
  try {
    const existing = await db.collection(itemCol).get();
    const stale = existing.docs.filter(
      (d) => d.data().syncedFrom === "toast" && !liveIds.has(d.id)
    );
    for (let i = 0; i < stale.length; i += CHUNK) {
      batch = db.batch();
      for (const d of stale.slice(i, i + CHUNK)) {
        batch.set(d.ref, { isAvailable: false }, { merge: true });
      }
      await batch.commit();
    }
    staleDisabled = stale.length;
  } catch (e) {
    console.log(`Reconcile skipped (non-fatal): ${e.message}`);
  }
  return { catCol, itemCol, staleDisabled };
}

/**
 * Items/categories that Toast won't reliably expose to the scrape (e.g. a
 * time-limited "Lunch Combo" menu served only 10:30 AM–3:30 PM) are written to
 * Firestore here on every run so they always appear on the site. The image and
 * `fit` are resolved from the bundled static menu by name (lib/menu-firestore).
 */
function addFixedExtras(result) {
  if (!result.categories.some((c) => c.slug === "lunch-combo")) {
    result.categories.push({
      id: "lunch-combo",
      slug: "lunch-combo",
      name: "Lunch Combo",
      accent: "#c58f6a",
      order: 14,
      active: true,
    });
  }
  result.items.push({
    id: "fixed-lunch-combo-sausage-braid",
    categorySlug: "lunch-combo",
    name: "Sausage Braid + Any Boba Drink",
    subcategory: "Available daily · 9:00 AM – 3:30 PM",
    description: "Cheesy sausage braid + any boba drink · marinara dip",
    priceInCents: 1099,
    isAvailable: true,
    sortOrder: 1000,
  });
}

// ---------------------------------------------------------------------------
// Change detection: compare today's menu with the last successful local sync.
// ---------------------------------------------------------------------------

function formatPrice(c) {
  return c == null ? "—" : `$${(c / 100).toFixed(2)}`;
}

/** Reduce a transform() result to a stable snapshot keyed by id/slug. */
export function buildSnapshot(result) {
  const items = {};
  for (const it of result.items) {
    items[it.id] = {
      name: it.name,
      categorySlug: it.categorySlug,
      subcategory: it.subcategory ?? null,
      priceInCents: it.priceInCents ?? null,
      isAvailable: it.isAvailable !== false,
    };
  }
  const categories = {};
  for (const c of result.categories) {
    categories[c.slug] = { name: c.name, order: c.order };
  }
  return { generatedAt: new Date().toISOString(), categories, items };
}

function readSnapshot() {
  try {
    return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, "utf8"));
  } catch {
    return null;
  }
}

/** Human-readable list of differences between two snapshots. */
export function diffSnapshots(prev, next) {
  const lines = [];
  const pc = (prev && prev.categories) || {};
  const nc = next.categories;
  for (const slug of Object.keys(nc))
    if (!(slug in pc)) lines.push(`+ Category added: ${nc[slug].name} (${slug})`);
  for (const slug of Object.keys(pc))
    if (!(slug in nc)) lines.push(`- Category removed: ${pc[slug].name} (${slug})`);

  const pi = (prev && prev.items) || {};
  const ni = next.items;
  for (const id of Object.keys(ni)) {
    if (id in pi) continue;
    const it = ni[id];
    lines.push(`+ Item added: ${it.name} [${it.categorySlug}] ${formatPrice(it.priceInCents)}`);
  }
  for (const id of Object.keys(pi)) {
    if (id in ni) continue;
    const it = pi[id];
    lines.push(`- Item removed: ${it.name} [${it.categorySlug}]`);
  }
  for (const id of Object.keys(ni)) {
    if (!(id in pi)) continue;
    const a = pi[id];
    const b = ni[id];
    if (a.name !== b.name)
      lines.push(`~ Renamed: "${a.name}" → "${b.name}" [${b.categorySlug}]`);
    if ((a.priceInCents ?? null) !== (b.priceInCents ?? null))
      lines.push(
        `~ Price: ${b.name} ${formatPrice(a.priceInCents)} → ${formatPrice(b.priceInCents)}`
      );
    if ((a.isAvailable !== false) !== (b.isAvailable !== false))
      lines.push(`~ ${b.isAvailable !== false ? "Back in stock" : "Out of stock"}: ${b.name}`);
    const aSec = `${a.categorySlug}/${a.subcategory ?? ""}`;
    const bSec = `${b.categorySlug}/${b.subcategory ?? ""}`;
    if (aSec !== bSec) lines.push(`~ Moved: ${b.name} (${aSec} → ${bSec})`);
  }
  return lines;
}

/** Persist the snapshot and append changes to the log (after a successful write). */
function persistState(snapshot, changes) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2));
  } catch (e) {
    console.log(`Could not save snapshot: ${e.message}`);
  }
  if (changes && changes.length) {
    const entry =
      `\n[${new Date().toISOString()}] ${changes.length} change(s):\n` +
      changes.map((l) => "  " + l).join("\n") +
      "\n";
    try {
      fs.appendFileSync(CHANGELOG_PATH, entry);
    } catch (e) {
      console.log(`Could not write change log: ${e.message}`);
    }
  }
}

async function main() {
  console.log(`Scraping Toast menu: ${TOAST_URL}`);
  const state = await scrapeToast();
  const result = transform(state);
  addFixedExtras(result);
  console.log(
    `Parsed ${result.items.length} items across ${result.categories.length} categories.`
  );
  if (result.skipped.length)
    console.log(`Skipped (no site page): ${result.skipped.join(", ")}`);

  // Change detection vs the last successful local sync.
  const snapshot = buildSnapshot(result);
  const prev = readSnapshot();
  const changes = prev ? diffSnapshots(prev, snapshot) : [];
  if (!prev) console.log("No prior snapshot — treating this run as the baseline.");
  else if (!changes.length) console.log("No menu changes since last sync.");
  else {
    console.log(`Menu changes (${changes.length}):`);
    changes.forEach((l) => console.log("  " + l));
  }

  const dbPromise = getDb();
  if (!dbPromise) {
    fs.writeFileSync("toast-sync-dryrun.json", JSON.stringify(result, null, 2));
    console.log(
      "DRY RUN (no Firebase credentials found). Wrote toast-sync-dryrun.json; no database or snapshot touched."
    );
    return;
  }
  const db = await dbPromise;
  const info = await writeFirestore(db, result);
  console.log(
    `Wrote ${result.items.length} items to ${info.itemCol} and ${result.categories.length} categories to ${info.catCol}. Disabled ${info.staleDisabled} stale items.`
  );

  // Save snapshot + change log only after a successful database write.
  persistState(snapshot, changes);
}

// Run only when invoked directly (so the diff helpers can be imported in tests).
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((e) => {
    console.error("Sync failed:", e);
    process.exit(1);
  });
}
