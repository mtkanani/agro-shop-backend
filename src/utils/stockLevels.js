/**
 * DB-side stock level helpers.
 *
 * A product's stock = SUM(inventory_batches.quantity) over batches with quantity > 0.
 *   OUT_OF_STOCK : stock = 0
 *   LOW_STOCK    : 0 < stock <= product.minStock
 *   IN_STOCK     : stock > product.minStock
 */
const { Prisma } = require('@prisma/client');
const { prisma } = require('../config/database');

const STOCK_STATUSES = ['IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK'];

function stockStatusCondition(status) {
  switch (status) {
    case 'OUT_OF_STOCK':
      return Prisma.sql`COALESCE(s.qty, 0) <= 0`;
    case 'LOW_STOCK':
      return Prisma.sql`COALESCE(s.qty, 0) > 0 AND COALESCE(s.qty, 0) <= p."minStock"`;
    case 'IN_STOCK':
      return Prisma.sql`COALESCE(s.qty, 0) > p."minStock"`;
    case 'LOW_OR_OUT':
      return Prisma.sql`COALESCE(s.qty, 0) <= p."minStock"`;
    default:
      return Prisma.sql`TRUE`;
  }
}

function stockJoin(shopId) {
  const shopFilter = shopId ? Prisma.sql`AND b."shopId" = ${shopId}` : Prisma.empty;
  return Prisma.sql`
    LEFT JOIN (
      SELECT b."productId", SUM(b.quantity)::int AS qty
      FROM inventory_batches b
      WHERE b.quantity > 0 ${shopFilter}
      GROUP BY b."productId"
    ) s ON s."productId" = p.id`;
}

/**
 * Count active products that are low on stock / out of stock for a shop, in one query.
 * @returns {Promise<{lowStock:number,outOfStock:number}>}
 */
async function getStockStatusCounts(shopId) {
  const rows = await prisma.$queryRaw`
    SELECT
      COUNT(*) FILTER (WHERE COALESCE(s.qty, 0) <= 0)::int AS "outOfStock",
      COUNT(*) FILTER (WHERE COALESCE(s.qty, 0) > 0 AND COALESCE(s.qty, 0) <= p."minStock")::int AS "lowStock"
    FROM products p
    ${stockJoin(shopId)}
    WHERE p."shopId" = ${shopId} AND p."isActive" = TRUE`;
  const row = rows[0] || {};
  return { lowStock: Number(row.lowStock || 0), outOfStock: Number(row.outOfStock || 0) };
}

/**
 * IDs of active products in a shop matching a stock status
 * ('IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK' | 'LOW_OR_OUT').
 * @returns {Promise<string[]>}
 */
async function getProductIdsByStockStatus(shopId, status) {
  const shopFilter = shopId ? Prisma.sql`AND p."shopId" = ${shopId}` : Prisma.empty;
  const rows = await prisma.$queryRaw`
    SELECT p.id
    FROM products p
    ${stockJoin(shopId)}
    WHERE p."isActive" = TRUE ${shopFilter} AND ${stockStatusCondition(status)}`;
  return rows.map((r) => r.id);
}

/**
 * Paginated low/out-of-stock products (stock <= minStock), ordered by current stock ascending.
 * @returns {Promise<{rows: Array<{id:string, stock:number, minStock:number}>, total:number}>}
 */
async function getLowStockPage(shopId, { skip = 0, take = null } = {}) {
  const limitSql = take ? Prisma.sql`LIMIT ${take} OFFSET ${skip}` : Prisma.empty;
  const [rows, countRows] = await Promise.all([
    prisma.$queryRaw`
      SELECT p.id, COALESCE(s.qty, 0)::int AS stock, p."minStock"
      FROM products p
      ${stockJoin(shopId)}
      WHERE p."shopId" = ${shopId} AND p."isActive" = TRUE AND ${stockStatusCondition('LOW_OR_OUT')}
      ORDER BY COALESCE(s.qty, 0) ASC, p.name ASC
      ${limitSql}`,
    prisma.$queryRaw`
      SELECT COUNT(*)::int AS total
      FROM products p
      ${stockJoin(shopId)}
      WHERE p."shopId" = ${shopId} AND p."isActive" = TRUE AND ${stockStatusCondition('LOW_OR_OUT')}`,
  ]);
  return {
    rows: rows.map((r) => ({ id: r.id, stock: Number(r.stock), minStock: Number(r.minStock) })),
    total: Number((countRows[0] || {}).total || 0),
  };
}

module.exports = {
  STOCK_STATUSES,
  getStockStatusCounts,
  getProductIdsByStockStatus,
  getLowStockPage,
};
