/**
 * Starter list of product types with HSN codes and GST rates, per category.
 *
 * Rates follow GST 2.0 (effective 22 September 2025: 5% / 18% / 40% slabs,
 * 3% for jewellery). It is a starting point, not tax advice: have your CA
 * check it, and edit it any time in Admin → HSN & product types.
 *
 * Categories are matched by name with letters only, lower case
 * ("Home Décor" -> "homedcor" also tries "homedecor"). See `categoryKeys`.
 *
 * Fields: [name, hsn, gst %, price limit per piece, gst % above the limit, note]
 */
export const DEFAULT_PRODUCT_TYPES = {
  'home decor': [
    ['Handcrafted candles', '3406', 5, null, null, null],
    ['Agarbatti, dhoop & incense', '3307', 5, null, null, null],
    ['Wooden carved decor & showpieces', '4420', 5, null, null, 'Handcrafted items'],
    ['Wooden photo frames', '4414', 5, null, null, null],
    ['Ornamental framed mirrors', '7009', 5, null, null, 'Handcrafted items'],
    ['Ceramic & terracotta showpieces', '6913', 5, null, null, null],
    ['Brass & metal decor / showpieces', '8306', 5, null, null, 'Handcrafted items'],
    ['Handcrafted lamps & lanterns', '9405', 5, null, null, 'Handcrafted items'],
    ['Electric lamps & light fittings', '9405', 18, null, null, null],
    ['Wall clocks', '9105', 18, null, null, null],
    ['Glass vases & glass decor', '7013', 18, null, null, null],
    ['Cushion covers & soft furnishings', '6304', 5, 2500, 18, '5% up to ₹2,500 per piece, 18% above'],
    ['Curtains', '6303', 5, 2500, 18, '5% up to ₹2,500 per piece, 18% above'],
    ['Carpets, rugs & dhurries', '5702', 5, null, null, null],
  ],
  jewellery: [
    ['Gold jewellery', '7113', 3, null, null, null],
    ['Silver jewellery', '7113', 3, null, null, null],
    ['Imitation / artificial jewellery', '7117', 3, null, null, null],
    ['Jewellery boxes & pouches', '4202', 5, null, null, 'Handcrafted items'],
  ],
  'art collectibles': [
    ['Hand paintings', '9701', 5, null, null, null],
    ['Original sculptures', '9703', 5, null, null, null],
    ['Metal idols & statues', '8306', 5, null, null, 'Handcrafted items'],
    ['Stone carved idols & art', '6802', 5, null, null, 'Handcrafted items'],
    ['Handmade paper art', '4802', 5, null, null, null],
    ["Collectors' pieces & antiques", '9705', 5, null, null, null],
  ],
  'baby kids decor': [
    ['Wooden, metal & fabric toys / dolls', '9503', 5, null, null, null],
    ['Soft toys & plush', '9503', 5, null, null, 'Non-electronic toys'],
    ['Baby bedding & quilts', '6302', 5, 2500, 18, '5% up to ₹2,500 per piece, 18% above'],
    ['Kids furniture (wood / metal)', '9403', 18, null, null, null],
    ['Bamboo & cane furniture', '9403', 5, null, null, 'Wholly bamboo, cane or rattan'],
  ],
  'kitchen dining': [
    ['Steel utensils & cookware', '7323', 5, null, null, null],
    ['Copper & brass utensils', '7418', 5, null, null, null],
    ['Aluminium cookware', '7615', 5, null, null, null],
    ['Porcelain & bone china dinnerware', '6911', 5, null, null, null],
    ['Ceramic & stoneware dinnerware', '6912', 5, null, null, null],
    ['Clay & terracotta kitchenware', '6912', 5, null, null, null],
    ['Wooden kitchenware & serveware', '4419', 5, null, null, null],
    ['Glassware', '7013', 18, null, null, null],
    ['Plastic & melamine kitchenware', '3924', 18, null, null, null],
    ['Table & kitchen linen', '6302', 5, 2500, 18, '5% up to ₹2,500 per piece, 18% above'],
  ],
};

/** "Home & Décor" -> "homedecor" style key used to match category names. */
export const categoryKey = (name) =>
  String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/jewelry/g, 'jewellery')
    .replace(/[^a-z]/g, '');

/**
 * Which starter list fits a category name. Exact match first ("Home Decor"),
 * then by keywords, so names like "Home & Living Decor" or "Kitchenware"
 * still get the right list.
 */
const KEYWORDS = [
  ['baby kids decor', ['baby', 'kid', 'child', 'toy']],
  ['jewellery', ['jewel', 'jewlery', 'ornament']],
  ['kitchen dining', ['kitchen', 'dining', 'dinner', 'utensil', 'cookware', 'tableware']],
  ['art collectibles', ['art', 'collect', 'painting', 'idol', 'sculpt', 'craft']],
  ['home decor', ['decor', 'home', 'living', 'furnish']],
];

export function defaultsKeyForCategory(name) {
  const key = categoryKey(name);
  const exact = Object.keys(DEFAULT_PRODUCT_TYPES).find((k) => categoryKey(k) === key);
  if (exact) return exact;
  const hit = KEYWORDS.find(([, words]) => words.some((w) => key.includes(w)));
  return hit ? hit[0] : null;
}

/** Default types for a category name, or []. */
export function defaultsForCategory(name) {
  const k = defaultsKeyForCategory(name);
  return k ? DEFAULT_PRODUCT_TYPES[k] : [];
}

/**
 * The starter HSN list: one entry per code + rate, described by the product
 * types that use it. Price-based codes (textiles) get two entries, one for
 * each side of the price limit, so sellers pick the one that fits.
 */
export function defaultHsnList() {
  const byKey = new Map();
  const add = (code, rate, label) => {
    const key = `${code}|${rate}`;
    const entry = byKey.get(key) || { code, gstRate: rate, names: [] };
    if (!entry.names.includes(label)) entry.names.push(label);
    byKey.set(key, entry);
  };
  for (const types of Object.values(DEFAULT_PRODUCT_TYPES)) {
    for (const [name, code, rate, limit, above] of types) {
      if (limit) {
        const inr = `₹${Number(limit).toLocaleString('en-IN')}`;
        add(code, rate, `${name} (up to ${inr} per piece)`);
        add(code, above, `${name} (above ${inr} per piece)`);
      } else {
        add(code, rate, name);
      }
    }
  }
  return [...byKey.values()]
    .map((e) => ({ code: e.code, gstRate: e.gstRate, description: e.names.join(', ') }))
    .sort((a, b) => a.code.localeCompare(b.code) || a.gstRate - b.gstRate);
}