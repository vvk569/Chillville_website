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
import { revalidateTag, revalidatePath } from "next/cache";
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

type Result = {
  ok: boolean;
  error?: string;
  items?: number;
  categories?: number;
  staleDisabled?: number;
  skipped?: string[];
  changes?: string[];
};

function esc(s: string) {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));
}

/** A tiny confirmation page for the form-submit fallback (opens in a new tab). */
function renderHtml(d: Result): string {
  const head =
    "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>" +
    "<title>Menu sync</title><style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;background:#1a1613;color:#f3ead9;margin:0;padding:28px;}" +
    ".card{max-width:640px;margin:0 auto;}h1{font-size:20px;margin:0 0 8px}.ok{color:#9ccf8f}.err{color:#e6a07a}" +
    "ul{padding-left:18px}li{margin:2px 0}small{color:#b9ad97}</style><div class=card>";
  if (!d.ok) return head + `<h1 class=err>⚠️ ${esc(d.error || "Sync failed")}</h1><small>You can close this tab.</small></div>`;
  const ch = d.changes && d.changes.length
    ? "<p><b>Changes:</b></p><ul>" + d.changes.slice(0, 60).map((l) => `<li>${esc(l)}</li>`).join("") + "</ul>"
    : "<p>No changes since last sync.</p>";
  return (
    head +
    `<h1 class=ok>✅ Menu synced</h1>` +
    `<p>${d.items} items · ${d.categories} categories` +
    (d.staleDisabled ? ` · ${d.staleDisabled} marked out of stock` : "") +
    `</p>${ch}<small>Your website now reflects this menu. You can close this tab.</small></div>`
  );
}

function wantsHtml(req: Request) {
  return (req.headers.get("accept") || "").includes("text/html");
}

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: CORS });
}

/** Respond as JSON (fetch path) or a small HTML page (form-submit fallback). */
function respond(req: Request, data: Result, status = 200) {
  if (wantsHtml(req))
    return new NextResponse(renderHtml(data), {
      status,
      headers: { ...CORS, "content-type": "text/html; charset=utf-8" },
    });
  return json(data, status);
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
  if (!secret) return respond(req, { ok: false, error: "Menu sync is not configured on the server (MENU_SYNC_SECRET missing)." }, 503);

  // Accept a JSON body (direct fetch) or a form POST (CSP-safe fallback that
  // carries the menus as a `payload` field).
  let secretIn: unknown;
  let menusIn: unknown;
  const raw = await req.text();
  if ((req.headers.get("content-type") || "").includes("application/x-www-form-urlencoded")) {
    const p = new URLSearchParams(raw);
    secretIn = p.get("secret");
    try {
      menusIn = JSON.parse(p.get("payload") || "null");
    } catch {
      menusIn = null;
    }
  } else {
    try {
      const b = JSON.parse(raw) as { secret?: unknown; menus?: unknown; state?: unknown };
      secretIn = b.secret;
      menusIn = b.menus ?? b.state;
    } catch {
      return respond(req, { ok: false, error: "Invalid request body." }, 400);
    }
  }

  if (typeof secretIn !== "string" || secretIn !== secret)
    return respond(req, { ok: false, error: "Unauthorized — wrong or missing secret." }, 401);

  const result = transformMenus(menusIn);
  addFixedExtras(result);
  if (!result.items.length)
    return respond(
      req,
      { ok: false, error: "No menu items found. Open your Toast ordering page, let it finish loading, then tap again." },
      400
    );

  const db = getDb();
  if (!db) return respond(req, { ok: false, error: "Firestore is not configured on the server." }, 503);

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

    // Reconcile: any item no longer in this Toast pull → mark unavailable, so
    // the website always mirrors Toast. This covers Toast-synced items AND older
    // "untagged" leftovers (records written before syncedFrom tracking existed);
    // items explicitly sourced elsewhere (a future syncedFrom value) are left
    // alone. Fixed extras (e.g. Lunch Combo) are in liveIds, so they're kept.
    const stale = existingSnap.docs.filter((d) => {
      if (liveIds.has(d.id)) return false;
      const sf = (d.data() as ExistingItem).syncedFrom;
      return sf === "toast" || sf == null;
    });
    let staleDisabled = 0;
    for (let i = 0; i < stale.length; i += CHUNK) {
      batch = db.batch();
      for (const d of stale.slice(i, i + CHUNK)) {
        if ((d.data() as ExistingItem).isAvailable !== false) staleDisabled++;
        batch.set(d.ref, { isAvailable: false }, { merge: true });
      }
      await batch.commit();
    }

    // Bust the site's 30-minute menu cache (lib/menu-server.ts tags it "menu")
    // and the prerendered pages, so this sync shows on the website within
    // seconds instead of up to half an hour. Best-effort — never fail the sync.
    try {
      revalidateTag("menu");
      revalidatePath("/", "layout");
    } catch (e) {
      console.error("menu-sync revalidate failed (non-fatal):", e);
    }

    return respond(req, {
      ok: true,
      items: result.items.length,
      categories: result.categories.length,
      staleDisabled,
      skipped: result.skipped,
      changes,
    });
  } catch (e) {
    console.error("menu-sync write failed:", e);
    return respond(req, { ok: false, error: "Server error while writing the menu. Please try again." }, 500);
  }
}
