/**
 * Pure transform from Toast's online-ordering menu objects (the `Menu` entries
 * in the page's `window.__OO_STATE__`) into the website's Firestore shape
 * (`categories` / `menuItems`, see lib/menu-firestore.ts).
 *
 * This is shared by the /api/menu-sync route handler (fed by the "Sync Menu"
 * bookmarklet). It has no browser or Firestore dependencies, so it's easy to
 * unit-test and safe to import anywhere on the server.
 */

export type ToastMenuItem = {
  id: string;
  categorySlug: string;
  name: string;
  subcategory: string | null;
  description: string;
  priceInCents: number | null;
  isAvailable: boolean;
  sortOrder: number;
};

export type ToastCategory = {
  id: string;
  slug: string;
  name: string;
  accent: string;
  order: number;
  active: boolean;
};

export type TransformResult = {
  categories: ToastCategory[];
  items: ToastMenuItem[];
  skipped: string[];
};

// Menu groups (sub-sections) to hide from the website — helper groups that
// exist in Toast only to power modifiers, plus any junk/test groups.
const EXCLUDED_GROUPS = new Set(["Combo Boba Options", "fdgf"]);

// Toast top-level menu name → website category slug. Unlisted Toast menus have
// no page on the site yet and are skipped (and reported).
const CATEGORY_MAP: Record<string, string> = {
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
const CATEGORY_META: Record<string, { name: string; accent: string; order: number }> = {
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

type RawItem = {
  guid?: string;
  name?: string;
  description?: string;
  prices?: number[];
  outOfStock?: boolean;
};
type RawGroup = { name?: string; items?: RawItem[] };
type RawMenu = { __typename?: string; name?: string; groups?: RawGroup[] };

/** Accept either an array of Menu objects or the whole __OO_STATE__ object. */
export function extractMenus(input: unknown): RawMenu[] {
  const isMenu = (v: unknown): v is RawMenu =>
    !!v &&
    typeof v === "object" &&
    (v as RawMenu).__typename === "Menu" &&
    Array.isArray((v as RawMenu).groups);
  if (Array.isArray(input)) return input.filter(isMenu);
  if (input && typeof input === "object") return Object.values(input as Record<string, unknown>).filter(isMenu);
  return [];
}

/** Walk Toast menus into flat category + item records. */
export function transformMenus(input: unknown): TransformResult {
  const menus = extractMenus(input);

  const items: ToastMenuItem[] = [];
  const usedSlugs = new Set<string>();
  const skipped = new Set<string>();
  let sortOrder = 0;

  for (const menu of menus) {
    const slug = CATEGORY_MAP[menu.name ?? ""];
    if (!slug) {
      if (menu.name) skipped.add(menu.name);
      continue;
    }
    usedSlugs.add(slug);
    for (const group of menu.groups ?? []) {
      if (EXCLUDED_GROUPS.has((group.name ?? "").trim())) continue;
      for (const it of group.items ?? []) {
        if (!it || !it.name || !it.guid) continue;
        const priceNum = Array.isArray(it.prices) ? it.prices[0] : undefined;
        items.push({
          id: it.guid,
          categorySlug: slug,
          name: it.name,
          subcategory: group.name || null,
          description: (it.description || "").trim(),
          priceInCents: typeof priceNum === "number" ? Math.round(priceNum * 100) : null,
          isAvailable: it.outOfStock !== true,
          sortOrder: sortOrder++,
        });
      }
    }
  }

  const categories: ToastCategory[] = [...usedSlugs]
    .map((slug) => ({ id: slug, slug, ...CATEGORY_META[slug], active: true }))
    .sort((a, b) => a.order - b.order);

  return { categories, items, skipped: [...skipped] };
}

/**
 * Items/categories Toast won't reliably expose (e.g. the time-limited Lunch
 * Combo) are always written so they appear on the site. Image/fit are resolved
 * from the bundled static menu by name on read (lib/menu-firestore).
 */
export function addFixedExtras(result: TransformResult): void {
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
