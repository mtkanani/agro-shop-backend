/**
 * DB-side aggregation helpers for sales / COGS / purchase reporting.
 *
 * These replace patterns that loaded every invoice + item + batch into memory and summed in JS.
 * All money/quantity sums are cast to float8 and counts to int so node receives plain numbers
 * (Postgres SUM(int) returns bigint, which would arrive as BigInt).
 */
const { Prisma } = require('@prisma/client');
const { prisma } = require('../config/database');
const { IST_OFFSET_MINUTES } = require('./dateRange');

// Prisma stores DateTime as UTC in `timestamp(3) without time zone`; compare against the UTC wall value.
function ts(value) {
  return Prisma.sql`${new Date(value).toISOString()}::timestamp`;
}

function dateConds(column, dateRange) {
  const conds = [];
  if (dateRange && dateRange.gte) conds.push(Prisma.sql`${column} >= ${ts(dateRange.gte)}`);
  if (dateRange && dateRange.lte) conds.push(Prisma.sql`${column} <= ${ts(dateRange.lte)}`);
  if (dateRange && dateRange.lt) conds.push(Prisma.sql`${column} < ${ts(dateRange.lt)}`);
  return conds;
}

// IST calendar day ('YYYY-MM-DD') of a UTC timestamp column
function istDaySql(column) {
  return Prisma.sql`to_char(${column} + make_interval(mins => ${IST_OFFSET_MINUTES}::int), 'YYYY-MM-DD')`;
}

function whereSql(conds) {
  return conds.length ? Prisma.sql`WHERE ${Prisma.join(conds, ' AND ')}` : Prisma.empty;
}

const COST_BATCH = Prisma.sql`COALESCE(b."purchasePrice", 0)`;
// Batch purchase price, falling back to the product's first active variant purchase price when missing/zero
const COST_BATCH_OR_VARIANT = Prisma.sql`CASE WHEN COALESCE(b."purchasePrice", 0) <> 0 THEN b."purchasePrice" ELSE COALESCE((
    SELECT pv."purchasePrice" FROM product_variants pv
    WHERE pv."productId" = ii."productId" AND pv."isActive" = TRUE
    ORDER BY pv."createdAt" ASC, pv.id ASC LIMIT 1
  ), 0) END`;

/**
 * Aggregate sold invoice line items (non-cancelled invoices).
 *
 * @param {object} opts
 * @param {string} [opts.shopId]
 * @param {{gte?:Date,lte?:Date}} [opts.dateRange] - applied to invoice.createdAt
 * @param {string} [opts.categoryId]
 * @param {string} [opts.productId]
 * @param {'none'|'product'|'category'|'day'} [opts.groupBy='none']
 * @param {'batch'|'batchOrVariant'} [opts.costMode='batch']
 * @param {number} [opts.limit]
 * @param {'revenue'|'quantity'|'profit'} [opts.orderBy]
 * @returns {Promise<Array<{key?:string, categoryName?:string, quantity:number, revenue:number, cost:number, productCount:number}>>}
 */
async function aggregateSoldItems(opts = {}) {
  const {
    shopId, dateRange, categoryId, productId, groupBy = 'none', costMode = 'batch', limit, orderBy,
  } = opts;

  const conds = [Prisma.sql`i."paymentStatus" <> 'CANCELLED'`];
  if (shopId) conds.push(Prisma.sql`i."shopId" = ${shopId}`);
  conds.push(...dateConds(Prisma.sql`i."createdAt"`, dateRange));
  if (categoryId) conds.push(Prisma.sql`p."categoryId" = ${categoryId}`);
  if (productId) conds.push(Prisma.sql`ii."productId" = ${productId}`);

  const costExpr = costMode === 'batchOrVariant' ? COST_BATCH_OR_VARIANT : COST_BATCH;

  let keySelect = Prisma.empty;
  let groupSql = Prisma.empty;
  let extraJoin = Prisma.empty;
  if (groupBy === 'product') {
    keySelect = Prisma.sql`ii."productId" AS key,`;
    groupSql = Prisma.sql`GROUP BY ii."productId"`;
  } else if (groupBy === 'category') {
    keySelect = Prisma.sql`p."categoryId" AS key, MAX(c.name) AS "categoryName",`;
    groupSql = Prisma.sql`GROUP BY p."categoryId"`;
    extraJoin = Prisma.sql`LEFT JOIN categories c ON c.id = p."categoryId"`;
  } else if (groupBy === 'day') {
    keySelect = Prisma.sql`${istDaySql(Prisma.sql`i."createdAt"`)} AS key,`;
    groupSql = Prisma.sql`GROUP BY 1`;
  }

  let orderSql = Prisma.empty;
  if (groupBy === 'day') orderSql = Prisma.sql`ORDER BY 1 ASC`;
  else if (orderBy === 'quantity') orderSql = Prisma.sql`ORDER BY quantity DESC`;
  else if (orderBy === 'profit') orderSql = Prisma.sql`ORDER BY (SUM(ii."totalPrice") - SUM(ii.quantity * ${costExpr})) DESC`;
  else if (orderBy === 'revenue') orderSql = Prisma.sql`ORDER BY revenue DESC`;

  const limitSql = limit ? Prisma.sql`LIMIT ${Number(limit)}` : Prisma.empty;

  const rows = await prisma.$queryRaw`
    SELECT ${keySelect}
      COALESCE(SUM(ii.quantity), 0)::float8 AS quantity,
      COALESCE(SUM(ii."totalPrice"), 0)::float8 AS revenue,
      COALESCE(SUM(ii.quantity * ${costExpr}), 0)::float8 AS cost,
      COUNT(DISTINCT ii."productId")::int AS "productCount"
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii."invoiceId"
    JOIN products p ON p.id = ii."productId"
    LEFT JOIN inventory_batches b ON b.id = ii."batchId"
    ${extraJoin}
    ${whereSql(conds)}
    ${groupSql}
    ${orderSql}
    ${limitSql}`;

  return rows.map((r) => ({
    ...r,
    quantity: Number(r.quantity || 0),
    revenue: Number(r.revenue || 0),
    cost: Number(r.cost || 0),
    productCount: Number(r.productCount || 0),
  }));
}

/**
 * Per IST-day totals of non-cancelled invoices: [{ date, total, count }]
 */
async function invoiceDailyTotals({ shopId, dateRange } = {}) {
  const conds = [Prisma.sql`i."paymentStatus" <> 'CANCELLED'`];
  if (shopId) conds.push(Prisma.sql`i."shopId" = ${shopId}`);
  conds.push(...dateConds(Prisma.sql`i."createdAt"`, dateRange));

  const rows = await prisma.$queryRaw`
    SELECT ${istDaySql(Prisma.sql`i."createdAt"`)} AS date,
      COALESCE(SUM(i."totalAmount"), 0)::float8 AS total,
      COUNT(*)::int AS count
    FROM invoices i
    ${whereSql(conds)}
    GROUP BY 1
    ORDER BY 1 ASC`;
  return rows.map((r) => ({ date: r.date, total: Number(r.total || 0), count: Number(r.count || 0) }));
}

/**
 * Per IST-day sum of a numeric column of a shop-scoped table (e.g. expenses.amount by expenseDate).
 * `table`, `dateColumn` and `amountColumn` must be trusted identifiers.
 */
async function dailyColumnTotals({ table, dateColumn, amountColumn, shopId, dateRange }) {
  const col = Prisma.raw(`t."${dateColumn}"`);
  const conds = [];
  if (shopId) conds.push(Prisma.sql`t."shopId" = ${shopId}`);
  conds.push(...dateConds(col, dateRange));
  const rows = await prisma.$queryRaw`
    SELECT ${istDaySql(col)} AS date,
      COALESCE(SUM(${Prisma.raw(`t."${amountColumn}"`)}), 0)::float8 AS total
    FROM ${Prisma.raw(table)} t
    ${whereSql(conds)}
    GROUP BY 1
    ORDER BY 1 ASC`;
  return rows.map((r) => ({ date: r.date, total: Number(r.total || 0) }));
}

/**
 * Aggregate purchase value of inventory batches (value = quantity * purchasePrice).
 *
 * NOTE: `quantity` is the batch's *remaining* quantity (it is decremented by sales), so this
 * preserves the historical semantics of the purchase reports. See report notes.
 *
 * @param {'none'|'product'|'supplier'|'day'} groupBy
 * @returns {Promise<Array<{key?:string, amount:number, quantity:number, count:number, supplierCount:number, productCount:number}>>}
 */
async function aggregateBatchPurchases({ shopId, dateRange, groupBy = 'none', supplierOnly = false } = {}) {
  const conds = [];
  if (shopId) conds.push(Prisma.sql`b."shopId" = ${shopId}`);
  if (supplierOnly) conds.push(Prisma.sql`b."supplierId" IS NOT NULL`);
  conds.push(...dateConds(Prisma.sql`b."createdAt"`, dateRange));

  let keySelect = Prisma.empty;
  let groupSql = Prisma.empty;
  let orderSql = Prisma.empty;
  if (groupBy === 'product') {
    keySelect = Prisma.sql`b."productId" AS key,`;
    groupSql = Prisma.sql`GROUP BY b."productId"`;
    orderSql = Prisma.sql`ORDER BY amount DESC`;
  } else if (groupBy === 'supplier') {
    keySelect = Prisma.sql`b."supplierId" AS key,`;
    groupSql = Prisma.sql`GROUP BY b."supplierId"`;
    orderSql = Prisma.sql`ORDER BY amount DESC`;
  } else if (groupBy === 'day') {
    keySelect = Prisma.sql`${istDaySql(Prisma.sql`b."createdAt"`)} AS key,`;
    groupSql = Prisma.sql`GROUP BY 1`;
    orderSql = Prisma.sql`ORDER BY 1 ASC`;
  }

  const rows = await prisma.$queryRaw`
    SELECT ${keySelect}
      COALESCE(SUM(b.quantity * b."purchasePrice"), 0)::float8 AS amount,
      COALESCE(SUM(b.quantity), 0)::float8 AS quantity,
      COUNT(*)::int AS count,
      COUNT(DISTINCT b."supplierId")::int AS "supplierCount",
      COUNT(DISTINCT b."productId")::int AS "productCount"
    FROM inventory_batches b
    ${whereSql(conds)}
    ${groupSql}
    ${orderSql}`;

  return rows.map((r) => ({
    ...r,
    amount: Number(r.amount || 0),
    quantity: Number(r.quantity || 0),
    count: Number(r.count || 0),
    supplierCount: Number(r.supplierCount || 0),
    productCount: Number(r.productCount || 0),
  }));
}

module.exports = {
  aggregateSoldItems,
  invoiceDailyTotals,
  dailyColumnTotals,
  aggregateBatchPurchases,
};
