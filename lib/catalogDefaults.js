import { prisma } from '../db.js';
import { defaultsForCategory, defaultHsnList } from './productTypeDefaults.js';

/**
 * Makes sure the starter product types and HSN codes exist. Runs when the
 * server starts (and from Admin → Product types → Load starter list):
 *  - product types: added to every category that has none yet;
 *  - HSN codes: starter codes the platform list does not have yet are added.
 * Nothing an admin added or edited is changed, and it never adds duplicates.
 */
export async function ensureCatalogDefaults({ log = true } = {}) {
  const result = { productTypes: 0, hsnCodes: 0, categoriesWithoutList: [] };

  const categories = await prisma.category.findMany({
    include: { _count: { select: { productTypes: true } } },
  });
  for (const category of categories) {
    if (category._count.productTypes > 0) continue;
    const defaults = defaultsForCategory(category.name);
    if (!defaults.length) {
      result.categoriesWithoutList.push(category.name);
      continue;
    }
    const created = await prisma.productType.createMany({
      data: defaults.map(([name, hsnCode, gstRate, priceLimit, gstRateAbove, note], i) => ({
        categoryId: category.id,
        name,
        hsnCode,
        gstRate,
        priceLimit,
        gstRateAbove,
        note,
        sortOrder: i + 1,
      })),
      skipDuplicates: true,
    });
    result.productTypes += created.count;
  }

  // HSN codes: add starter entries (code + rate) the platform list lacks.
  // Hidden entries count as present, so an admin's choice to hide one sticks.
  const existing = await prisma.hsnCode.findMany({ where: { sellerId: null }, select: { code: true, gstRate: true } });
  const have = new Set(existing.map((h) => `${h.code}|${Number(h.gstRate)}`));
  const missing = defaultHsnList().filter((h) => !have.has(`${h.code}|${h.gstRate}`));
  if (missing.length) {
    const created = await prisma.hsnCode.createMany({
      data: missing.map((h) => ({ code: h.code, description: h.description, gstRate: h.gstRate })),
    });
    result.hsnCodes = created.count;
  }

  if (log) {
    const [types, hsn] = await Promise.all([
      prisma.productType.count({ where: { active: true } }),
      prisma.hsnCode.count({ where: { sellerId: null, active: true } }),
    ]);
    const added = [
      result.productTypes ? `added ${result.productTypes} starter product types` : null,
      result.hsnCodes ? `added ${result.hsnCodes} HSN codes` : null,
    ].filter(Boolean);
    console.log(
      `[catalog] ${types} product types, ${hsn} HSN codes${added.length ? ` (${added.join(', ')})` : ''}` +
        (result.categoriesWithoutList.length
          ? `. No starter list for: ${result.categoriesWithoutList.join(', ')} — add types in Admin → Product types.`
          : ''),
    );
  }
  return result;
}