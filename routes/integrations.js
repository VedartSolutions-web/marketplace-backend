import express from 'express';
import { prisma, num } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { createOrder } from '../lib/orders.js';

const router = express.Router();

/**
 * Order intake for shop.mechitrakar.com.
 *
 * Accepts a Shopify order payload (or a simplified equivalent) and routes each
 * line to the seller who owns the SKU. Authenticate with the x-api-key header
 * whose value is INTEGRATION_API_KEY.
 *
 * POST /api/integrations/orders
 * {
 *   "id": 4857291034,                       // Shopify order id (dedupe key)
 *   "name": "#1042",                        // optional display number
 *   "email": "buyer@example.com",
 *   "customer": { "first_name": "Ravi", "last_name": "K", "phone": "9876543210" },
 *   "shipping_address": { "name": "Ravi K", "address1": "...", "city": "Pune",
 *                          "province": "Maharashtra", "zip": "411001", "phone": "..." },
 *   "fulfillment_by": "mechitrakar",        // "seller" (default) or "mechitrakar"
 *   "line_items": [{ "sku": "MT-DRILL-01", "quantity": 2, "price": "499.00" }],
 *   "financial_status": "paid"
 * }
 */
router.post(
  '/orders',
  asyncHandler(async (req, res) => {
    const expected = process.env.INTEGRATION_API_KEY || 'dev-integration-key';
    const provided = req.headers['x-api-key'];
    if (!provided || provided !== expected) {
      throw new ApiError(401, 'Invalid integration API key.', 'BAD_API_KEY');
    }

    const body = req.body || {};
    const externalId = body.id ? String(body.id) : body.order_number ? String(body.order_number) : null;

    if (externalId) {
      const existing = await prisma.order.findFirst({
        where: { externalId },
        select: { id: true, orderNumber: true },
      });
      if (existing) {
        return res.status(200).json({
          ok: true,
          duplicate: true,
          order_id: existing.id,
          order_number: existing.orderNumber,
        });
      }
    }

    const lineItems = Array.isArray(body.line_items) ? body.line_items : Array.isArray(body.items) ? body.items : [];
    if (!lineItems.length) throw new ApiError(400, 'line_items is required.', 'EMPTY_ORDER');

    const skus = lineItems
      .map((li) => String(li.sku || '').trim())
      .filter(Boolean);
    if (!skus.length) throw new ApiError(400, 'Every line item needs a SKU.', 'MISSING_SKU');

    const products = await prisma.product.findMany({
      where: {
        status: 'active',
        sku: { in: skus, mode: 'insensitive' },
      },
      include: { seller: { select: { name: true } } },
    });

    const lines = [];
    const unmatched = [];
    for (const li of lineItems) {
      const sku = String(li.sku || '').trim().toLowerCase();
      const product = products.find((p) => p.sku.toLowerCase() === sku);
      if (!product) {
        unmatched.push(li.sku || '(missing sku)');
        continue;
      }
      const quantity = Math.max(1, Number(li.quantity) || 1);
      lines.push({
        product_id: product.id,
        seller_id: product.sellerId,
        title: product.title,
        sku: product.sku,
        quantity,
        unit_price: li.price !== undefined ? num(li.price) : num(product.price),
        gst_rate: num(product.gstRate),
      });
    }

    if (!lines.length) {
      throw new ApiError(422, `No live products matched the SKUs: ${unmatched.join(', ')}`, 'NO_MATCHING_SKUS', {
        unmatched,
      });
    }

    const address = body.shipping_address || {};
    const customer = {
      name:
        address.name ||
        body.customer_name ||
        [body.customer?.first_name, body.customer?.last_name].filter(Boolean).join(' ') ||
        'Guest customer',
      email: body.email || body.customer?.email || null,
      phone: address.phone || body.customer?.phone || body.phone || null,
    };

    const order = await createOrder({
      customer,
      address: {
        name: address.name || customer.name,
        line1: address.address1 || address.line1 || '',
        line2: address.address2 || address.line2 || '',
        city: address.city || '',
        state: address.province || address.state || '',
        pincode: address.zip || address.pincode || '',
        country: address.country || 'India',
      },
      lines,
      fulfillmentBy: body.fulfillment_by === 'mechitrakar' ? 'mechitrakar' : 'seller',
      source: 'shopify',
      externalId,
      status: 'pending',
      paymentStatus: (body.financial_status || 'paid') === 'paid' ? 'paid' : 'pending',
      paymentMethod: body.gateway || 'prepaid',
      actor: 'integration:shopify',
    });

    res.status(201).json({
      ok: true,
      order_id: order.id,
      order_number: order.order_number,
      matched_items: lines.length,
      unmatched,
      totals: {
        subtotal: order.subtotal,
        tax: order.tax_total,
        shipping: order.shipping_total,
        platform_fee: order.platform_fee_total,
        total: order.total,
      },
    });
  }),
);

export default router;
