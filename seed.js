import { prisma, disconnect } from './db.js';
import { hashPassword } from './lib/auth.js';
import { createOrder } from './lib/orders.js';

const CATEGORIES = [
  ['Hardware & Tools', 'hardware-tools', 18],
  ['Power Tools', 'power-tools', 18],
  ['Safety & PPE', 'safety-ppe', 18],
  ['Industrial Supplies', 'industrial-supplies', 18],
  ['Automotive Parts', 'automotive-parts', 28],
  ['Electrical & Solar', 'electrical-solar', 18],
  ['Office & Packaging', 'office-packaging', 18],
  ['Apparel & Uniforms', 'apparel-uniforms', 5],
  ['Books & Stationery', 'books-stationery', 12],
  ['Agriculture Equipment', 'agriculture-equipment', 12],
  ['Home & Kitchen', 'home-kitchen', 18],
  ['Other', 'other', 18],
];

export async function seedDatabase() {
  // This script TRUNCATES every table and creates accounts with known
  // passwords. It must never run against a production database by accident.
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_PRODUCTION_SEED !== 'yes') {
    throw new Error('Refusing to seed: NODE_ENV=production. Set ALLOW_PRODUCTION_SEED=yes only if you are sure.');
  }
  console.log('[seed] resetting marketplace tables…');
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE payouts, order_events, order_items, orders, products,
                   seller_profiles, email_otps, users, categories,
                   shopify_sync_logs, shopify_connections
    RESTART IDENTITY CASCADE
  `);
  await prisma.platformSetting.upsert({
    where: { id: 1 },
    update: {
      platformFeePercent: 5,
      mechitrakarShippingFee: 79,
      freeShippingThreshold: 999,
    },
    create: {
      id: 1,
      platformFeePercent: 5,
      mechitrakarShippingFee: 79,
      freeShippingThreshold: 999,
    },
  });

  for (let i = 0; i < CATEGORIES.length; i += 1) {
    const [name, slug, gstRate] = CATEGORIES[i];
    await prisma.category.upsert({
      where: { slug },
      update: { name, gstRate, sortOrder: i },
      create: { name, slug, gstRate, sortOrder: i },
    });
  }
  const categoryRows = await prisma.category.findMany();
  const cat = (slug) => categoryRows.find((c) => c.slug === slug);

  async function addUser({ name, email, password, role = 'seller', verified = true }) {
    return prisma.user.create({
      data: {
        name,
        email,
        passwordHash: await hashPassword(password),
        role,
        emailVerifiedAt: verified ? new Date() : null,
      },
    });
  }

  const admin = await addUser({
    name: 'Mechitrakar Admin',
    email: 'admin@mechitrakar.com',
    password: 'Admin@12345',
    role: 'admin',
  });

  const sellerA = await addUser({
    name: 'Ravi Sharma',
    email: 'seller@mechitrakar.com',
    password: 'Seller@12345',
  });
  const sellerB = await addUser({
    name: 'Neha Verma',
    email: 'neha@mechitrakar.com',
    password: 'Seller@12345',
  });
  const sellerC = await addUser({
    name: 'Amit Patel',
    email: 'newshop@mechitrakar.com',
    password: 'Seller@12345',
  });
  const sellerD = await addUser({
    name: 'Sana Khan',
    email: 'sana@mechitrakar.com',
    password: 'Seller@12345',
  });

  const gstDefaults = () => {
    const obj = {};
    for (const c of categoryRows) obj[String(c.id)] = Number(c.gstRate);
    return obj;
  };

  async function addProfile(
    user,
    {
      business_name,
      business_type = 'Proprietorship',
      gstin,
      pan,
      address = { line: 'Unit 14, Sunbeam Industrial Estate', city: 'Pune', state: 'Maharashtra', pin: '411019' },
      seller_name,
      phone,
      shipping_mode = 'seller',
      pickup = null,
      bank = {},
      status = 'complete',
    },
  ) {
    const pk = pickup || address;
    await prisma.sellerProfile.create({
      data: {
        userId: user.id,
        status,
        businessName: business_name,
        businessType: business_type,
        gstin,
        pan,
        businessAddress: address.line,
        businessCity: address.city,
        businessState: address.state,
        businessPincode: address.pin,
        sellerName: seller_name,
        sellerPhone: phone,
        sellerDesignation: 'Owner',
        shippingMode: shipping_mode,
        pickupContactName: seller_name,
        pickupAddress: pk.line,
        pickupCity: pk.city,
        pickupState: pk.state,
        pickupPincode: pk.pin,
        pickupPhone: phone,
        bankAccountName: bank.name || business_name,
        bankAccountNumber: bank.account || '50100234567891',
        bankIfsc: bank.ifsc || 'HDFC0001234',
        bankName: bank.bank || 'HDFC Bank',
        bankUpi: bank.upi || null,
        gstDefaults: gstDefaults(),
        packingKitRequested: status === 'complete',
        packingKitRequestedAt: status === 'complete' ? new Date() : null,
        completedAt: status === 'complete' ? new Date() : null,
      },
    });
  }

  await addProfile(sellerA, {
    business_name: 'Sharma Tools & Hardware',
    gstin: '27ABCDE1234F1Z5',
    pan: 'ABCDE1234F',
    address: { line: 'Shop 4, Bhosari Industrial Estate', city: 'Pune', state: 'Maharashtra', pin: '411026' },
    seller_name: 'Ravi Sharma',
    phone: '9822011234',
    shipping_mode: 'seller',
    bank: { name: 'Sharma Tools & Hardware', account: '50100234567891', ifsc: 'HDFC0001234', bank: 'HDFC Bank', upi: 'sharmatools@okhdfcbank' },
  });

  await addProfile(sellerB, {
    business_name: 'Verma Industrial Supplies',
    business_type: 'Private Limited',
    gstin: '29PQRSX5678G2Z1',
    pan: 'PQRSX5678G',
    address: { line: 'Plot 22, Peenya Industrial Area', city: 'Bengaluru', state: 'Karnataka', pin: '560058' },
    seller_name: 'Neha Verma',
    phone: '9845012345',
    shipping_mode: 'mechitrakar',
    pickup: { line: 'Warehouse B, Peenya Phase 2', city: 'Bengaluru', state: 'Karnataka', pin: '560058' },
    bank: { name: 'Verma Industrial Supplies Pvt Ltd', account: '918273645012', ifsc: 'ICIC0004567', bank: 'ICICI Bank' },
  });

  // Verified seller who has not completed the profile wizard yet.
  await prisma.sellerProfile.create({
    data: { userId: sellerC.id, status: 'pending', gstDefaults: gstDefaults(), shippingMode: 'seller' },
  });

  await addProfile(sellerD, {
    business_name: 'Al-Noor Safety Mart',
    business_type: 'Partnership',
    gstin: '07LMNOP9012H3Z9',
    pan: 'LMNOP9012H',
    address: { line: '12/4, Karol Bagh Market', city: 'New Delhi', state: 'Delhi', pin: '110005' },
    seller_name: 'Sana Khan',
    phone: '9811056789',
    shipping_mode: 'seller',
    bank: { name: 'Al-Noor Safety Mart', account: '773344556677', ifsc: 'SBIN0009876', bank: 'State Bank of India' },
  });

  const productSeed = [
    {
      seller: sellerA,
      sku: 'MT-DRILL-01',
      title: 'HSS Twist Drill Bit Set (1–10mm, 19 pcs)',
      description: 'Cobalt-coated HSS drill bits for steel, wood and plastic. 19 sizes from 1mm to 10mm in a metal index case.',
      category: 'hardware-tools',
      price: 649,
      compare: 899,
      stock: 120,
      grams: 480,
      image: 'https://images.unsplash.com/photo-1572981779307-38b8cabb2407?auto=format&fit=crop&w=600&q=70',
      vendor: 'Sharma Tools',
    },
    {
      seller: sellerA,
      sku: 'MT-GLOVE-02',
      title: 'Cut Resistant Safety Gloves — Level 5',
      description: 'HPPE knit gloves with PU coating. ANSI A5 cut protection for sheet metal and glass handling.',
      category: 'safety-ppe',
      price: 349,
      compare: 499,
      stock: 300,
      grams: 120,
      image: 'https://images.unsplash.com/photo-1591955506264-3f5a6834570a?auto=format&fit=crop&w=600&q=70',
      vendor: 'Sharma Tools',
    },
    {
      seller: sellerA,
      sku: 'MT-GRIND-03',
      title: 'Angle Grinder 850W with 5 Cutting Discs',
      description: '850W copper motor, 11000 RPM, 100mm disc. Includes side handle, spanner and five cutting discs.',
      category: 'power-tools',
      price: 2899,
      compare: 3499,
      stock: 45,
      grams: 2600,
      image: 'https://images.unsplash.com/photo-1504148455328-c376907d081c?auto=format&fit=crop&w=600&q=70',
      vendor: 'Sharma Tools',
    },
    {
      seller: sellerA,
      sku: 'MT-HEX-04',
      title: 'Hex Key Set, 9 pcs Ball End',
      description: 'Chrome vanadium ball-end hex keys, 1.5mm to 10mm, in a folding holder.',
      category: 'hardware-tools',
      price: 429,
      stock: 88,
      grams: 320,
      image: 'https://images.unsplash.com/photo-1530124566582-a618bc2615dc?auto=format&fit=crop&w=600&q=70',
      vendor: 'Sharma Tools',
    },
    {
      seller: sellerB,
      sku: 'MT-LUBE-05',
      title: 'Industrial Chain Lubricant Spray, 500ml',
      description: 'Heavy duty penetrating lubricant for chains, bearings and conveyor systems. 500ml aerosol.',
      category: 'industrial-supplies',
      price: 549,
      stock: 160,
      grams: 500,
      image: 'https://images.unsplash.com/photo-1581092160562-40aa08e78837?auto=format&fit=crop&w=600&q=70',
      vendor: 'Verma Industrial',
    },
    {
      seller: sellerB,
      sku: 'MT-WELD-06',
      title: 'Welding Electrodes 3.15mm (5kg pack)',
      description: 'E6013 general purpose mild steel electrodes for arc welding. 5kg vacuum sealed pack.',
      category: 'industrial-supplies',
      price: 1299,
      stock: 70,
      grams: 5000,
      image: 'https://images.unsplash.com/photo-1565688527174-775059ac429c?auto=format&fit=crop&w=600&q=70',
      vendor: 'Verma Industrial',
    },
    {
      seller: sellerB,
      sku: 'MT-SOLAR-07',
      title: 'Solar Charge Controller 30A MPPT',
      description: '30A MPPT charge controller with LCD display, USB output and temperature compensation.',
      category: 'electrical-solar',
      price: 3499,
      compare: 4199,
      stock: 22,
      grams: 900,
      image: 'https://images.unsplash.com/photo-1509391366360-2e959784a276?auto=format&fit=crop&w=600&q=70',
      vendor: 'Verma Industrial',
    },
    {
      seller: sellerD,
      sku: 'MT-HELMET-08',
      title: 'Industrial Safety Helmet with Ratchet',
      description: 'ISI marked ABS shell helmet with 6-point suspension and ratchet adjustment. Assorted colours.',
      category: 'safety-ppe',
      price: 399,
      stock: 210,
      grams: 380,
      image: 'https://images.unsplash.com/photo-1581091215367-59ab6b5b1b8b?auto=format&fit=crop&w=600&q=70',
      vendor: 'Al-Noor Safety',
    },
    {
      seller: sellerD,
      sku: 'MT-JACKET-09',
      title: 'High Visibility Reflective Jacket',
      description: 'Fluorescent polyester mesh jacket with 2 inch reflective tape. Sizes M to XXL.',
      category: 'apparel-uniforms',
      price: 549,
      stock: 140,
      grams: 300,
      image: 'https://images.unsplash.com/photo-1521737711867-e3b97375f902?auto=format&fit=crop&w=600&q=70',
      vendor: 'Al-Noor Safety',
    },
  ];

  const products = [];
  for (const p of productSeed) {
    const category = cat(p.category);
    const product = await prisma.product.create({
      data: {
        sellerId: p.seller.id,
        categoryId: category.id,
        title: p.title,
        description: p.description,
        handle: p.sku.toLowerCase(),
        vendor: p.vendor,
        productType: category.name,
        tags: 'industrial,mechitrakar',
        sku: p.sku,
        price: p.price,
        compareAtPrice: p.compare ?? null,
        stock: p.stock,
        weightGrams: p.grams,
        gstRate: Number(category.gstRate),
        imageUrl: p.image,
        status: 'active',
      },
    });
    products.push(product);
  }

  const product = (sku) => products.find((p) => p.sku === sku);
  const line = (sku, quantity) => {
    const p = product(sku);
    return {
      product_id: p.id,
      seller_id: p.sellerId,
      title: p.title,
      sku: p.sku,
      quantity,
      unit_price: Number(p.price),
      gst_rate: Number(p.gstRate),
    };
  };

  const addressFor = (c) => ({
    name: c.name,
    line1: c.line1,
    line2: c.line2,
    city: c.city,
    state: c.state,
    pincode: c.pin,
    country: 'India',
    phone: c.phone,
  });

  const orders = [
    {
      customer: {
        name: 'Rohit Mehra',
        email: 'rohit.mehra@example.com',
        phone: '9812345670',
        line1: 'B-402, Sunrise Residency',
        line2: 'Near Metro Mall',
        city: 'Pune',
        state: 'Maharashtra',
        pin: '411045',
      },
      fulfillmentBy: 'mechitrakar',
      status: 'packed',
      lines: [line('MT-DRILL-01', 2), line('MT-LUBE-05', 1)],
    },
    {
      customer: {
        name: 'Priya Nair',
        email: 'priya.nair@example.com',
        phone: '9823456781',
        line1: 'Flat 7C, Marine Heights',
        line2: 'Kakkanad',
        city: 'Kochi',
        state: 'Kerala',
        pin: '682024',
      },
      fulfillmentBy: 'seller',
      status: 'shipped',
      lines: [line('MT-GRIND-03', 1), line('MT-GLOVE-02', 2)],
    },
    {
      customer: {
        name: 'Arjun Desai',
        email: 'arjun.desai@example.com',
        phone: '9834567892',
        line1: '14, Shivalik Bungalows',
        line2: 'Satellite Road',
        city: 'Ahmedabad',
        state: 'Gujarat',
        pin: '380015',
      },
      fulfillmentBy: 'mechitrakar',
      status: 'delivered',
      lines: [line('MT-WELD-06', 1), line('MT-HEX-04', 1)],
    },
    {
      customer: {
        name: 'Meera Joshi',
        email: 'meera.joshi@example.com',
        phone: '9845678903',
        line1: 'House 221, Sector 21',
        line2: 'Near Community Centre',
        city: 'Gurugram',
        state: 'Haryana',
        pin: '122016',
      },
      fulfillmentBy: 'seller',
      status: 'pending',
      lines: [line('MT-SOLAR-07', 1)],
    },
    {
      customer: {
        name: 'Vikram Singh',
        email: 'vikram.singh@example.com',
        phone: '9856789014',
        line1: 'C-9, Transport Nagar',
        line2: '',
        city: 'Jaipur',
        state: 'Rajasthan',
        pin: '302003',
      },
      fulfillmentBy: 'mechitrakar',
      status: 'delivered',
      lines: [line('MT-HELMET-08', 3), line('MT-JACKET-09', 2)],
    },
    {
      customer: {
        name: 'Kavya Reddy',
        email: 'kavya.reddy@example.com',
        phone: '9867890125',
        line1: 'Plot 45, Hitec City',
        line2: 'Madhapur',
        city: 'Hyderabad',
        state: 'Telangana',
        pin: '500081',
      },
      fulfillmentBy: 'seller',
      status: 'cancelled',
      lines: [line('MT-GLOVE-02', 1)],
    },
    {
      // Below the free-shipping threshold: Mechitrakar shipping charge applies.
      customer: {
        name: 'Farhan Qureshi',
        email: 'farhan.q@example.com',
        phone: '9876501234',
        line1: '22, Raja Street',
        line2: 'T Nagar',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pin: '600017',
      },
      fulfillmentBy: 'mechitrakar',
      status: 'processing',
      lines: [line('MT-GLOVE-02', 1)],
    },
  ];

  for (const o of orders) {
    await createOrder({
      customer: {
        name: o.customer.name,
        email: o.customer.email,
        phone: o.customer.phone,
      },
      address: addressFor(o.customer),
      lines: o.lines,
      fulfillmentBy: o.fulfillmentBy,
      source: 'website',
      status: o.status,
      actor: 'seed',
    });
  }

  const [sellers, productCount, orderCount, payoutCount] = await Promise.all([
    prisma.user.count({ where: { role: 'seller' } }),
    prisma.product.count(),
    prisma.order.count(),
    prisma.payout.count(),
  ]);

  console.log(
    `[seed] done: ${sellers} sellers, ${productCount} products, ${orderCount} orders, ${payoutCount} payouts`,
  );
  console.log(`[seed] admin  → ${admin.email} / Admin@12345`);
  console.log('[seed] seller → seller@mechitrakar.com / Seller@12345 (profile complete)');
  console.log('[seed] seller → newshop@mechitrakar.com / Seller@12345 (profile pending)');

  return { sellers, products: productCount, orders: orderCount, payouts: payoutCount };
}

const isDirectRun = process.argv[1] && process.argv[1].endsWith('seed.js');
if (isDirectRun) {
  seedDatabase()
    .then(() => disconnect())
    .catch(async (err) => {
      console.error('[seed] failed:', err);
      await disconnect();
      process.exit(1);
    });
}
