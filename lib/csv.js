/**
 * Minimal RFC-4180 CSV reader plus a Shopify product-export mapper.
 * Handles quoted fields, escaped quotes, CRLF and trailing empty lines.
 */
export function parseCsv(text) {
  const rows = [];
  let field = '';
  let record = [];
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  const pushField = () => {
    record.push(field);
    field = '';
  };
  const pushRecord = () => {
    pushField();
    if (record.some((c) => String(c).trim() !== '')) {
      rows.push({ cells: record, line: recordLine });
    }
    record = [];
    recordLine = line + 1;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line += 1;
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      pushField();
    } else if (ch === '\n') {
      line += 1;
      pushRecord();
    } else if (ch === '\r') {
      // ignore, \n handles the record
    } else {
      field += ch;
    }
  }
  if (field.length || record.length) pushRecord();
  return rows;
}

const normaliseHeader = (h) =>
  String(h)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

const stripHtml = (html) =>
  String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();

const toNumber = (value) => {
  const cleaned = String(value ?? '').replace(/[₹,\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
};

const HEADER_ALIASES = {
  handle: 'handle',
  title: 'title',
  bodyhtml: 'description',
  description: 'description',
  vendor: 'vendor',
  productcategory: 'category',
  category: 'category',
  type: 'product_type',
  producttype: 'product_type',
  tags: 'tags',
  status: 'status',
  published: 'published',
  option1name: 'option1_name',
  option1value: 'option1_value',
  option2name: 'option2_name',
  option2value: 'option2_value',
  variantsku: 'sku',
  sku: 'sku',
  variantgrams: 'grams',
  grams: 'grams',
  variantinventoryqty: 'stock',
  inventoryqty: 'stock',
  qty: 'stock',
  stock: 'stock',
  variantprice: 'price',
  price: 'price',
  variantcompareatprice: 'compare_at_price',
  compareatprice: 'compare_at_price',
  imagesrc: 'image_url',
  image: 'image_url',
  imageurl: 'image_url',
};

/**
 * Returns { rows: [...normalised products], errors: [{row, message}] }.
 * Each row with a Variant SKU becomes one product (variants are flattened,
 * with the option value appended to the title).
 */
export function parseShopifyCsv(text) {
  const errors = [];
  const parsed = parseCsv(text);
  if (!parsed.length) return { rows: [], errors: [{ row: 1, message: 'The file is empty.' }] };

  const headerRow = parsed[0];
  const headers = headerRow.cells.map(normaliseHeader);
  const index = {};
  headers.forEach((h, i) => {
    const key = HEADER_ALIASES[h];
    if (key && index[key] === undefined) index[key] = i;
  });

  if (index.title === undefined && index.handle === undefined) {
    errors.push({
      row: headerRow.line,
      message: 'Could not find Shopify columns. The file needs at least "Handle", "Title" and "Variant SKU".',
    });
    return { rows: [], errors };
  }
  if (index.sku === undefined) {
    errors.push({ row: headerRow.line, message: 'Missing "Variant SKU" column.' });
    return { rows: [], errors };
  }

  const dataRows = parsed.slice(1);
  const variantCount = new Map();
  for (const row of dataRows) {
    const handle = String(row.cells[index.handle] ?? '').trim();
    if (!handle) continue;
    variantCount.set(handle, (variantCount.get(handle) || 0) + 1);
  }

  const rows = [];
  let currentHandle = '';
  let currentTitle = '';
  for (const row of dataRows) {
    const get = (key) => (index[key] === undefined ? '' : String(row.cells[index[key]] ?? '').trim());
    const handle = get('handle') || currentHandle;
    const rawTitle = get('title');
    if (handle) currentHandle = handle;
    if (rawTitle) currentTitle = rawTitle;

    const sku = get('sku');
    const title = rawTitle || currentTitle;
    if (!sku && !title) continue;

    const optionValue = get('option1_value');
    const isVariantGroup = handle && (variantCount.get(handle) || 0) > 1;
    const optionName = get('option1_name');
    const suffix =
      isVariantGroup && optionValue
        ? ` - ${optionValue}`
        : '';

    const published = get('published').toLowerCase();
    const rawStatus = get('status').toLowerCase();
    const status = rawStatus === 'draft' || published === 'false' ? 'draft' : 'active';

    const price = toNumber(get('price'));
    const compareAt = toNumber(get('compare_at_price'));
    const grams = toNumber(get('grams'));
    const stock = toNumber(get('stock'));

    rows.push({
      line: row.line,
      handle: handle || null,
      title: title ? `${title}${suffix}` : '',
      sku,
      description: stripHtml(get('description')),
      vendor: get('vendor'),
      product_type: get('product_type'),
      category: get('category'),
      tags: get('tags'),
      price,
      compare_at_price: compareAt === null || Number.isNaN(compareAt) ? null : compareAt,
      grams: grams === null || Number.isNaN(grams) ? null : Math.round(grams),
      stock: stock === null || Number.isNaN(stock) ? 0 : Math.max(0, Math.round(stock)),
      image_url: get('image_url'),
      status,
      option_name: optionName || null,
      option_value: optionValue || null,
    });
  }

  return { rows, errors };
}
