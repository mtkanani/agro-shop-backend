const request = require('supertest');
const app = require('../src/app');
const { generateAccessToken } = require('../src/utils/jwt');
const { prisma } = require('../src/config/database');
const { socketAuthMiddleware } = require('../src/config/socket');
const {
  startOfDayIST, endOfDayIST, startOfMonthIST, endOfMonthIST, istDateKey,
} = require('../src/utils/dateRange');

const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1000)}`;

describe('Perf / correctness fixes', () => {
  let shop;
  let owner;
  let token;
  let category;

  async function createProductWithStock({ name, minStock, quantity }) {
    const tag = uniq();
    const product = await prisma.product.create({
      data: {
        shopId: shop.id,
        name,
        shortName: name,
        code: `PF_${tag}`,
        categoryId: category.id,
        minStock,
      },
    });
    const batch = await prisma.inventoryBatch.create({
      data: {
        shopId: shop.id,
        productId: product.id,
        batchNumber: `PFB_${tag}`,
        quantity,
        purchasePrice: 10,
        sellingPrice: 20,
        mrp: 25,
        expiryDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      },
    });
    return { product, batch };
  }

  beforeAll(async () => {
    const tag = uniq();
    shop = await prisma.shop.create({
      data: { shopName: 'Perf Fix Shop', code: `PFS_${tag}`, mobile: `+9193${tag.slice(-8)}`, status: 'ACTIVE' },
    });
    owner = await prisma.user.create({
      data: {
        shopId: shop.id,
        fullName: 'Perf Owner',
        email: `perf_owner_${tag}@shop.com`,
        mobile: shop.mobile,
        passwordHash: 'hash',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
    token = generateAccessToken(owner);
    category = await prisma.category.create({ data: { shopId: shop.id, name: 'Perf Category' } });
  });

  afterAll(async () => {
    try {
      await prisma.invoice.deleteMany({ where: { shopId: shop.id } });
      await prisma.shop.delete({ where: { id: shop.id } });
      await prisma.user.deleteMany({ where: { id: owner.id } });
    } catch (e) {
      // best-effort cleanup
    }
  });

  describe('Oversell guard', () => {
    it('rejects a bill whose lines together exceed the batch stock', async () => {
      const { product, batch } = await createProductWithStock({ name: 'Oversell A', minStock: 1, quantity: 5 });

      const res = await request(app)
        .post('/api/v1/billing')
        .set('Authorization', `Bearer ${token}`)
        .send({
          paymentMethod: 'CASH',
          items: [
            { productId: product.id, batchId: batch.id, quantity: 3, unitPrice: 20 },
            { productId: product.id, batchId: batch.id, quantity: 3, unitPrice: 20 },
          ],
        });

      expect(res.statusCode).toEqual(400);
      expect(res.body.message).toContain('Insufficient stock');
      const after = await prisma.inventoryBatch.findUnique({ where: { id: batch.id } });
      expect(after.quantity).toEqual(5);
    });

    it('never oversells under concurrent bills on the same batch', async () => {
      const { product, batch } = await createProductWithStock({ name: 'Oversell B', minStock: 1, quantity: 5 });

      const send = () => request(app)
        .post('/api/v1/billing')
        .set('Authorization', `Bearer ${token}`)
        .send({
          paymentMethod: 'CASH',
          items: [{ productId: product.id, batchId: batch.id, quantity: 2, unitPrice: 20 }],
        });

      const results = await Promise.all([send(), send(), send(), send()]);
      const ok = results.filter((r) => r.statusCode === 201);
      const rejected = results.filter((r) => r.statusCode === 400);

      expect(ok.length).toEqual(2);
      expect(rejected.length).toEqual(2);

      const after = await prisma.inventoryBatch.findUnique({ where: { id: batch.id } });
      expect(after.quantity).toEqual(1);

      // Every successful paid bill got its own invoice and payment number
      const invoiceNumbers = ok.map((r) => r.body.data.invoice.invoiceNumber);
      expect(new Set(invoiceNumbers).size).toEqual(invoiceNumbers.length);
      const paymentNumbers = ok.map((r) => r.body.data.payment && r.body.data.payment.paymentNumber).filter(Boolean);
      expect(new Set(paymentNumbers).size).toEqual(paymentNumbers.length);
    });
  });

  describe('Inventory status filter is applied before pagination', () => {
    it('paginates LOW_STOCK products with correct totals', async () => {
      // 3 low-stock products and 4 healthy ones
      for (let i = 0; i < 3; i++) {
        await createProductWithStock({ name: `PF Low ${i}`, minStock: 5, quantity: 1 });
      }
      for (let i = 0; i < 4; i++) {
        await createProductWithStock({ name: `PF Healthy ${i}`, minStock: 5, quantity: 100 });
      }

      const page1 = await request(app)
        .get('/api/v1/inventory?status=LOW_STOCK&search=PF%20Low&page=1&limit=2')
        .set('Authorization', `Bearer ${token}`);

      expect(page1.statusCode).toEqual(200);
      expect(page1.body.data.length).toEqual(2);
      expect(page1.body.data.every((p) => p.status === 'LOW_STOCK')).toBe(true);
      expect(page1.body.pagination.totalItems).toEqual(3);
      expect(page1.body.pagination.hasNextPage).toBe(true);

      const page2 = await request(app)
        .get('/api/v1/inventory?status=LOW_STOCK&search=PF%20Low&page=2&limit=2')
        .set('Authorization', `Bearer ${token}`);
      expect(page2.body.data.length).toEqual(1);
      expect(page2.body.pagination.hasNextPage).toBe(false);

      const healthy = await request(app)
        .get('/api/v1/inventory?status=IN_STOCK&search=PF%20Healthy&page=1&limit=10')
        .set('Authorization', `Bearer ${token}`);
      expect(healthy.body.pagination.totalItems).toEqual(4);
    });
  });

  describe('POS catalogue', () => {
    it('orders by name, pages by cursor without gaps, counts with search, returns availableStock', async () => {
      await createProductWithStock({ name: 'PF Cat C', minStock: 1, quantity: 7 });
      await createProductWithStock({ name: 'PF Cat A', minStock: 1, quantity: 3 });
      await createProductWithStock({ name: 'PF Cat B', minStock: 1, quantity: 5 });

      const page1 = await request(app)
        .get('/api/pos/catalogue?search=PF%20Cat&limit=2')
        .set('Authorization', `Bearer ${token}`);
      expect(page1.statusCode).toEqual(200);
      const p1 = page1.body.data;
      expect(p1.catalogue.map((p) => p.name)).toEqual(['PF Cat A', 'PF Cat B']);
      expect(p1.catalogue[0].availableStock).toEqual(3);
      expect(p1.pagination.totalCount).toEqual(3);
      expect(p1.pagination.hasNextPage).toBe(true);

      const page2 = await request(app)
        .get(`/api/pos/catalogue?search=PF%20Cat&limit=2&cursor=${p1.pagination.nextCursor}`)
        .set('Authorization', `Bearer ${token}`);
      expect(page2.body.data.catalogue.map((p) => p.name)).toEqual(['PF Cat C']);
      expect(page2.body.data.pagination.hasNextPage).toBe(false);
    });
  });

  describe('Socket.IO handshake auth', () => {
    const run = (handshake) => new Promise((resolve) => {
      const socket = { handshake, data: {} };
      socketAuthMiddleware(socket, (err) => resolve({ err, socket }));
    });

    it('rejects connections without a valid token', async () => {
      const { err } = await run({ auth: {}, query: {} });
      expect(err).toBeInstanceOf(Error);
      const bad = await run({ auth: { token: 'not-a-jwt' }, query: {} });
      expect(bad.err).toBeInstanceOf(Error);
    });

    it('accepts a valid access token and binds the user shop', async () => {
      const { err, socket } = await run({ auth: { token: `Bearer ${token}` }, query: {} });
      expect(err).toBeUndefined();
      expect(socket.data.user.shopId).toEqual(shop.id);
    });
  });

  describe('IST date range helpers', () => {
    it('computes Asia/Kolkata day and month boundaries', () => {
      // 2026-03-01 20:00 UTC is already 2026-03-02 01:30 IST
      const instant = new Date('2026-03-01T20:00:00.000Z');
      expect(istDateKey(instant)).toEqual('2026-03-02');
      expect(startOfDayIST(instant).toISOString()).toEqual('2026-03-01T18:30:00.000Z');
      expect(endOfDayIST(instant).toISOString()).toEqual('2026-03-02T18:29:59.999Z');
      expect(startOfMonthIST(2026, 2).toISOString()).toEqual('2026-02-28T18:30:00.000Z');
      expect(endOfMonthIST(2026, 2).toISOString()).toEqual('2026-03-31T18:29:59.999Z');
    });
  });
});
