/**
 * Menu sync intake for the "Sync Menu" bookmarklet.
 *
 * The bookmarklet runs in the owner's real browser on the Toast ordering page
 * (which passes Cloudflare because it's a genuine human session), reads the
 * live menu from `window.__OO_STATE__`, and POSTs the `Menu` objects here with
 * a shared secret. This route transforms them and upserts the same Firestore
 * collections the website reads (`categories` / `menuItems`) — non-destructively:
 * prices/availability are updated, items that vanish are marked unavailable, and
 * curated images/descriptions survive.
 *
 * Why this exists: Toast's Cloudflare now challenges every automated/non-browser
 * request, so the menu can only be captured from a real browser session. See
 * scripts/local-sync/README.md for the history.
 *
 * Config (Vercel env):
 *   MENU_SYNC_SECRET          required — shared secret the bookmarklet sends.
 *   FIREBASE_SERVICE_ACCOUNT  already set (powers the site's Firestore reads).
 *   MENU_COLLECTION_SUFFIX     optional — e.g. "_v2" for a staging copy.
 */
import { NextResponse } from "next/server";
import { getDb } from "@/lib/firebase-admin";
import { transformMenus, addFixedExtras, type ToastMenuItem } from "@/lib/toast-menu";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SUFFIX = process.env.MENU_COLLECTION_SUFFIX ?? "";
const CHUNK = 400;

// The bookmarklet posts from the order.toasttab.com origin, so allow CORS so it
// can read the result it shows you. The request itself is a simple text/plain
// POST (no preflight); OPTIONS is handled defensively.
const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
};

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: CORS });
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

type ExistingItem = {
  name?: string;
  priceInCents?: number | null;
  isAvailable?: boolean;
  syncedFrom?: string;
};

const fmt = (c: number | null | undefined) => (c == null ? "—" : `$${(c / 100).toFixed(2)}`);

/** Human-readable change report vs. what's currently in Firestore. */
function diff(prev: Map<string, ExistingItem>, next: ToastMenuItem[]): string[] {
  const lines: string[] = [];
  const nextIds = new Set(next.map((i) => i.id));
  for (const it of next) {
    const a = prev.get(it.id);
    if (!a) {
      lines.push(`+ Added: ${it.name} [${it.categorySlug}] ${fmt(it.priceInCents)}`);
      continue;
    }
    if (a.name && a.name !== it.name) lines.push(`~ Renamed: "${a.name}" → "${it.name}"`);
    if ((a.priceInCents ?? null) !== (it.priceInCents ?? null))
      lines.push(`~ Price: ${it.name} ${fmt(a.priceInCents)} → ${fmt(it.priceInCents)}`);
    const aAvail = a.isAvailable !== false;
    const bAvail = it.isAvailable !== false;
    if (aAvail !== bAvail) lines.push(`~ ${bAvail ? "Back in stock" : "Out of stock"}: ${it.name}`);
  }
  for (const [id, a] of prev) {
    if (a.syncedFrom === "toast" && !nextIds.has(id) && a.isAvailable !== false)
      lines.push(`- Removed: ${a.name ?? id}`);
  }
  return lines;
}

export async function POST(req: Request) {
  const secret = process.env.MENU_SYNC_SECRET;
  if (!secret) return json({ ok: false, error: "Menu sync is not configured on the server (MENU_SYNC_SECRET missing)." }, 503);

  let body: { secret?: unknown; menus?: unknown; state?: unknown };
  try {
    body = JSON.parse(await req.text());
  } catch {
    return json({ ok: false, error: "Invalid request body." }, 400);
  }

  if (!body || typeof body.secret !== "string" || body.secret !== secret)
    return json({ ok: false, error: "Unauthorized — wrong or missing secret." }, 401);

  const result = transformMenus(body.menus ?? body.state);
  addFixedExtras(result);
  if (!result.items.length)
    return json(
      { ok: false, error: "No menu items found. Open your Toast ordering page, let it finish loading, then tap again." },
      400
    );

  const db = getDb();
  if (!db) return json({ ok: false, error: "Firestore is not configured on the server." }, 503);

  const catCol = `categories${SUFFIX}`;
  const itemCol = `menuItems${SUFFIX}`;

  try {
    // Baseline snapshot (for the change report + reconcile) — one read.
    const existingSnap = await db.collection(itemCol).get();
    const existing = new Map<string, ExistingItem>();
    existingSnap.docs.forEach((d) => existing.set(d.id, d.data() as ExistingItem));
    const changes = diff(existing, result.items);

    // Upsert categories.
    let batch = db.batch();
    for (const c of result.categories) {
      const { id, ...data } = c;
      batch.set(db.collection(catCol).doc(id), data, { merge: true });
    }
    await batch.commit();

    // Upsert items (merge; omit empty description so curated text survives).
    const liveIds = new Set(result.items.map((i) => i.id));
    for (let i = 0; i < result.items.length; i += CHUNK) {
      batch = db.batch();
      for (const it of result.items.slice(i, i + CHUNK)) {
        const { id, description, ...rest } = it;
        const data: Record<string, unknown> = { ...rest, syncedFrom: "toast", syncedAt: Date.now() };
        if (description) data.description = description;
        batch.set(db.collection(itemCol).doc(id), data, { merge: true });
      }
      await batch.commit();
    }

    // Reconcile: Toast-sourced items no longer present → mark unavailable.
    const stale = existingSnap.docs.filter(
      (d) => (d.data() as ExistingItem).syncedFrom === "toast" && !liveIds.has(d.id)
    );
    let staleDisabled = 0;
    for (let i = 0; i < stale.length; i += CHUNK) {
      batch = db.batch();
      for (const d of stale.slice(i, i + CHUNK)) {
        if ((d.data() as ExistingItem).isAvailable !== false) staleDisabled++;
        batch.set(d.ref, { isAvailable: false }, { merge: true });
      }
      await batch.commit();
    }

    return json({
      ok: true,
      items: result.items.length,
      categories: result.categories.length,
      staleDisabled,
      skipped: result.skipped,
      changes,
    });
  } catch (e) {
    console.error("menu-sync write failed:", e);
    return json({ ok: false, error: "Server error while writing the menu. Please try again." }, 500);
  }
}
