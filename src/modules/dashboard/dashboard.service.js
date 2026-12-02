const { prisma } = require('../../config/database');
const reportService = require('../reports/reports.service');
const { memoryCache } = require('../../utils/cache');
const { getPagination, getPaginationMeta } = require('../../utils/pagination');
const { aggregateSoldItems, aggregateBatchPurchases } = require('../../utils/salesAggregates');
const { getStockStatusCounts, getLowStockPage } = require('../../utils/stockLevels');

async function getDashboardSummary(shopId, query = {}) {
  if (!shopId) {
    const err = new Error('Shop ID is required for dashboard summary');
    err.statusCode = 400;
    throw err;
  }

  const cacheKey = `dashboard:summary:${shopId}:${JSON.stringify(query)}`;
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  const dateRange = reportService.getDateRange(query.filter ? query : { filter: 'today' });
  const invoiceWhere = { shopId, paymentStatus: { not: 'CANCELLED' } };
  if (dateRange) invoiceWhere.createdAt = dateRange;

  const paymentWhere = { shopId };
  if (dateRange) paymentWhere.createdAt = dateRange;

  const [
    salesAgg,
    cogsRows,
    purchaseRows,
    farmerAgg,
    overdueAgg,
    farmersCount,
    productsCount,
    variantsCount,
    stockCounts,
  ] = await Promise.all([
    // Sales aggregation: totalAmount sum and bill count in O(1) DB query
    prisma.invoice.aggregate({
      where: invoiceWhere,
      _sum: { totalAmount: true },
      _count: { id: true },
    }),
    // COGS = SUM(qty * batch.purchasePrice), aggregated in the DB
    aggregateSoldItems({ shopId, dateRange }),
    // Restock batches value in date range, aggregated in the DB
    aggregateBatchPurchases({ shopId, dateRange }),
    // Outstanding farmer due
    prisma.farmer.aggregate({
      where: { shopId, khataBalance: { gt: 0 }, isActive: true },
      _sum: { khataBalance: true },
      _count: { id: true },
    }),
    // Overdue invoices aggregate in O(1) memory
    prisma.invoice.aggregate({
      where: {
        shopId,
        paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
        createdAt: { lte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      },
      _sum: { totalAmount: true, paidAmount: true },
    }),
    // Total active farmers count
    prisma.farmer.count({
      where: { shopId, isActive: true },
    }),
    // Total active products count
    prisma.product.count({
      where: { shopId, isActive: true },
    }),
    // Total product variants count
    prisma.productVariant.count({
      where: { product: { shopId, isActive: true } },
    }),
    // Low / out of stock counts computed in the DB
    getStockStatusCounts(shopId),
  ]);

  // 1. Sales Calculation
  const salesAmount = salesAgg._sum.totalAmount || 0;
  const invoiceCount = salesAgg._count.id || 0;

  const costOfGoodsSold = cogsRows[0] ? cogsRows[0].cost : 0;

  // 2. Purchases Calculation
  const purchasesAmount = purchaseRows[0] ? purchaseRows[0].amount : 0;
  const purchasesCount = purchaseRows[0] ? purchaseRows[0].count : 0;

  // 3. Profit Calculation
  const profitAmount = Math.max(0, salesAmount - costOfGoodsSold);

  // 4. Credit Calculation
  const outstanding = Math.max(0, farmerAgg._sum.khataBalance || 0);
  const farmersWithDue = farmerAgg._count.id || 0;
  const overdue = Math.max(0, (overdueAgg._sum.totalAmount || 0) - (overdueAgg._sum.paidAmount || 0));

  // 5. Inventory Stock Status
  const { lowStock, outOfStock } = stockCounts;

  const result = {
    sales: {
      amount: salesAmount,
      invoiceCount,
    },
    purchases: {
      amount: purchasesAmount,
      count: purchasesCount,
    },
    profit: {
      amount: profitAmount,
      isEstimated: false,
    },
    credit: {
      outstanding,
      overdue,
      farmersWithDue,
    },
    farmers: {
      total: farmersCount,
    },
    products: {
      total: productsCount,
      variants: variantsCount,
    },
    inventory: {
      lowStock,
      outOfStock,
    },
  };

  memoryCache.set(cacheKey, result, 30); // 30 seconds memory cache
  return result;
}

async function getSalesTrend(shopId, query = {}) {
  const cacheKey = `dashboard:salestrend:${shopId}:${JSON.stringify(query)}`;
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  const result = await reportService.getSalesTrend(shopId, query);
  memoryCache.set(cacheKey, result, 30);
  return result;
}

async function getTopProducts(shopId, query = {}) {
  const cacheKey = `dashboard:topproducts:${shopId}:${JSON.stringify(query)}`;
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  const report = await reportService.getProductSalesReport({ shopId, ...query });
  const limit = query.limit ? parseInt(query.limit, 10) : 5;
  const result = report.products.slice(0, limit);
  memoryCache.set(cacheKey, result, 30);
  return result;
}

/**
 * Low / out-of-stock products, paginated (default limit 20), lowest stock first.
 * Returns { alerts, pagination }.
 */
async function getLowStockProducts(shopId, query = {}) {
  const { page, limit, skip } = getPagination({ page: query.page, limit: query.limit || 20 });
  const cacheKey = `dashboard:lowstock:${shopId}:${page}:${limit}`;
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  const { rows, total } = await getLowStockPage(shopId, { skip, take: limit });
  const products = rows.length
    ? await prisma.product.findMany({
        where: { id: { in: rows.map((r) => r.id) } },
        select: {
          id: true,
          name: true,
          shortName: true,
          code: true,
          variants: { select: { variantName: true }, take: 1 },
        },
      })
    : [];
  const productMap = new Map(products.map((p) => [p.id, p]));

  const alerts = rows.map((r) => {
    const p = productMap.get(r.id) || { name: 'Unknown Product', variants: [] };
    return {
      productId: r.id,
      productName: p.name,
      shortName: p.shortName || p.name,
      code: p.code,
      variant: p.variants && p.variants.length > 0 ? p.variants[0].variantName : 'Default',
      currentStock: r.stock,
      minimumStock: r.minStock,
      status: r.stock <= 0 ? 'OUT_OF_STOCK' : 'LOW_STOCK',
    };
  });

  const result = { alerts, pagination: getPaginationMeta(total, page, limit) };
  memoryCache.set(cacheKey, result, 30);
  return result;
}

async function getCreditSummary(shopId) {
  const cacheKey = `dashboard:credit:${shopId}`;
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  const farmerCreditService = require('../farmer-credit/farmer-credit.service');
  const [overview, topFarmersList] = await Promise.all([
    farmerCreditService.getCreditOverview(shopId),
    prisma.farmer.findMany({
      where: { shopId, khataBalance: { gt: 0 }, isActive: true },
      select: { id: true, name: true, phone: true, village: true, khataBalance: true, creditLimit: true },
      orderBy: { khataBalance: 'desc' },
      take: 5,
    }),
  ]);

  const result = {
    ...overview,
    topFarmers: topFarmersList,
  };

  memoryCache.set(cacheKey, result, 30);
  return result;
}

async function getRecentSales(shopId, limit = 10) {
  const cacheKey = `dashboard:recentsales:${shopId}:${limit}`;
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  const invoices = await prisma.invoice.findMany({
    where: { shopId, paymentStatus: { not: 'CANCELLED' } },
    take: parseInt(limit, 10),
    orderBy: { createdAt: 'desc' },
    include: {
      farmer: { select: { id: true, name: true, phone: true } },
    },
  });

  const result = invoices.map((inv) => ({
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    farmerName: inv.farmer ? inv.farmer.name : 'Walk-in Customer',
    farmerPhone: inv.farmer ? inv.farmer.phone : 'N/A',
    totalAmount: inv.totalAmount,
    paidAmount: inv.paidAmount,
    dueAmount: Math.max(0, inv.totalAmount - inv.paidAmount),
    paymentStatus: inv.paymentStatus,
    paymentMethod: inv.paymentMethod,
    createdAt: inv.createdAt,
  }));

  memoryCache.set(cacheKey, result, 30);
  return result;
}

async function getRecentPayments(shopId, limit = 10) {
  const cacheKey = `dashboard:recentpayments:${shopId}:${limit}`;
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  const payments = await prisma.payment.findMany({
    where: { shopId },
    take: parseInt(limit, 10),
    orderBy: { createdAt: 'desc' },
    include: {
      farmer: { select: { id: true, name: true, phone: true } },
    },
  });

  const result = payments.map((p) => ({
    id: p.id,
    paymentNumber: p.paymentNumber,
    farmerName: p.farmer ? p.farmer.name : 'Walk-in Customer',
    amount: p.amount,
    method: p.method,
    txnRef: p.txnRef,
    createdAt: p.createdAt,
  }));

  memoryCache.set(cacheKey, result, 30);
  return result;
}

async function getRecentRestocks(shopId, limit = 10) {
  const cacheKey = `dashboard:recentrestocks:${shopId}:${limit}`;
  const cached = memoryCache.get(cacheKey);
  if (cached) return cached;

  const batches = await prisma.inventoryBatch.findMany({
    where: { shopId },
    take: parseInt(limit, 10),
    orderBy: { createdAt: 'desc' },
    include: {
      supplier: { select: { id: true, name: true, companyName: true } },
      product: { select: { id: true, name: true, shortName: true } },
    },
  });

  const result = batches.map((b) => ({
    id: b.id,
    batchNumber: b.batchNumber,
    supplierName: b.supplier ? (b.supplier.companyName || b.supplier.name) : 'Direct Intake',
    productName: b.product ? (b.product.shortName || b.product.name) : 'Unknown Product',
    quantity: b.quantity,
    purchasePrice: b.purchasePrice,
    totalCost: b.quantity * b.purchasePrice,
    createdAt: b.createdAt,
  }));

  memoryCache.set(cacheKey, result, 30);
  return result;
}

module.exports = {
  getDashboardSummary,
  getSalesTrend,
  getTopProducts,
  getLowStockProducts,
  getCreditSummary,
  getRecentSales,
  getRecentPayments,
  getRecentRestocks,
};
