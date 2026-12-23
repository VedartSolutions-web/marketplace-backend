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
  option3name: 'option3_name',
  option3value: 'option3_value',
  imageposition: 'image_position',
  variantimage: 'variant_image',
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
      message: 'Could not find Marketplace columns. The file needs at least "Handle", "Title" and "Variant SKU".',
    });
    return { rows: [], errors };
  }
  if (index.sku === undefined) {
    errors.push({ row: headerRow.line, message: 'Missing "Variant SKU" column.' });
    return { rows: [], errors };
  }

  const dataRows = parsed.slice(1);
  const cell = (row, key) => (index[key] === undefined ? '' : String(row.cells[index[key]] ?? '').trim());

  // Pass 1: Shopify exports one product as several rows sharing a handle. The
  // first row carries the title; later rows add variants (they have a SKU) or
  // just another image (no SKU). Collect every image per handle, in order.
  const galleries = new Map(); // handle -> [{ url, pos, order }]
  const optionNamesByHandle = new Map(); // handle -> [name1, name2, name3]
  const variantCount = new Map(); // handle -> number of rows that are variants
  let walkHandle = '';
  let order = 0;
  for (const row of dataRows) {
    const handle = cell(row, 'handle') || walkHandle;
    if (handle) walkHandle = handle;
    if (!handle) continue;
    if (cell(row, 'sku')) variantCount.set(handle, (variantCount.get(handle) || 0) + 1);
    const names = optionNamesByHandle.get(handle) || ['', '', ''];
    ['option1_name', 'option2_name', 'option3_name'].forEach((key, i) => {
      if (!names[i] && cell(row, key)) names[i] = cell(row, key);
    });
    optionNamesByHandle.set(handle, names);
    const pos = Number(cell(row, 'image_position'));
    for (const url of [cell(row, 'image_url'), cell(row, 'variant_image')]) {
      if (!url) continue;
      const list = galleries.get(handle) || [];
      if (!list.some((g) => g.url === url)) {
        list.push({ url, pos: Number.isFinite(pos) && pos > 0 ? pos : null, order: (order += 1) });
      }
      galleries.set(handle, list);
    }
  }
  const galleryFor = (handle) =>
    (galleries.get(handle) || [])
      .slice()
      .sort((a, b) => (a.pos ?? 1e6) - (b.pos ?? 1e6) || a.order - b.order)
      .map((g) => g.url);

  // Pass 2: one output row per variant (SKU), each carrying the full gallery.
  const rows = [];
  let currentHandle = '';
  let currentTitle = '';
  for (const row of dataRows) {
    const get = (key) => cell(row, key);
    const handle = get('handle') || currentHandle;
    const rawTitle = get('title');
    if (handle) currentHandle = handle;
    if (rawTitle) currentTitle = rawTitle;

    const sku = get('sku');
    const title = rawTitle || currentTitle;
    if (!sku && !title) continue;
    // Image-only row (no SKU, no title): its image was already collected above.
    if (!sku && !rawTitle && !get('price') && (get('image_url') || get('variant_image'))) continue;

    const isVariantGroup = handle && (variantCount.get(handle) || 0) > 1;
    // Option names come from the first row of the handle; this row supplies the
    // values. "Title / Default Title" is Shopify's placeholder, not a real option.
    const rawNames = optionNamesByHandle.get(handle) || ['', '', ''];
    const rawValues = [get('option1_value'), get('option2_value'), get('option3_value')];
    const optionNames = [];
    const optionValues = [];
    rawNames.forEach((name, i) => {
      const value = rawValues[i];
      if (!value || value.toLowerCase() === 'default title') return;
      if (String(name).toLowerCase() === 'title' && !isVariantGroup) return;
      optionNames.push(name || `Option ${i + 1}`);
      optionValues.push(value);
    });
    const hasOptions = Boolean(isVariantGroup && optionNames.length);
    const variantLabel = hasOptions ? optionValues.join(' / ') : '';
    // Variants of one product keep the same title; only unrelated rows that
    // share a handle but have no options get the old " - suffix".
    const suffix = isVariantGroup && !hasOptions && rawValues[0] ? ` - ${rawValues[0]}` : '';

    const published = get('published').toLowerCase();
    const rawStatus = get('status').toLowerCase();
    const status = rawStatus === 'draft' || published === 'false' ? 'draft' : 'active';

    const price = toNumber(get('price'));
    const compareAt = toNumber(get('compare_at_price'));
    const grams = toNumber(get('grams'));
    const stock = toNumber(get('stock'));

    const gallery = galleryFor(handle);
    // A variant's own image goes first so it is that variant's featured image.
    const own = get('variant_image');
    const images = own ? [own, ...gallery.filter((u) => u !== own)] : gallery;

    rows.push({
      line: row.line,
      handle: handle || null,
      title: title ? `${title}${suffix}` : '',
      base_title: title || '',
      variant_label: variantLabel,
      option_names: hasOptions ? optionNames : [],
      option_values: hasOptions ? optionValues : [],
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
      image_url: images[0] || '',
      images,
      status,
      option_name: get('option1_name') || null,
      option_value: get('option1_value') || null,
    });
  }

  return { rows, errors };
}