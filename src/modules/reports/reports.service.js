const { prisma } = require('../../config/database');
const { getPagination, getPaginationMeta } = require('../../utils/pagination');
const {
  startOfDayIST, endOfDayIST, startOfMonthIST, endOfMonthIST, istMidnight, istParts, addDays, istDateKey,
} = require('../../utils/dateRange');
const { aggregateSoldItems, invoiceDailyTotals, aggregateBatchPurchases } = require('../../utils/salesAggregates');

async function fetchProductsMap(productIds, select) {
  if (!productIds.length) return new Map();
  const rows = await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, ...select } });
  return new Map(rows.map((p) => [p.id, p]));
}

function getDateRange(query = {}) {
  const { filter, fromDate, toDate, startDate, endDate } = query;
  const now = new Date();

  // Day boundaries are computed in shop-local time (IST, UTC+05:30), not server time
  const start = (queryDate) => startOfDayIST(queryDate);
  const end = (queryDate) => endOfDayIST(queryDate);

  if (filter === 'today') {
    return { gte: start(now), lte: end(now) };
  }

  if (filter === 'yesterday') {
    const y = addDays(now, -1);
    return { gte: start(y), lte: end(y) };
  }

  const day = istParts(now).weekday || 7; // Monday = 1 ... Sunday = 7

  if (filter === 'this_week' || filter === 'week') {
    const s = addDays(now, -(day - 1));
    return { gte: start(s), lte: end(now) };
  }

  if (filter === 'last_week') {
    const s = addDays(now, -day - 6);
    const e = addDays(s, 6);
    return { gte: start(s), lte: end(e) };
  }

  const { year, month } = istParts(now);

  if (filter === 'this_month' || filter === 'month') {
    return { gte: startOfMonthIST(year, month), lte: end(now) };
  }

  if (filter === 'last_month') {
    return { gte: startOfMonthIST(year, month - 1), lte: endOfMonthIST(year, month - 1) };
  }

  if (filter === 'this_year' || filter === 'year') {
    return { gte: istMidnight(year, 0, 1), lte: end(now) };
  }

  const customFrom = fromDate || startDate;
  const customTo = toDate || endDate;

  if (customFrom || customTo) {
    const range = {};
    if (customFrom) range.gte = start(customFrom);
    if (customTo) range.lte = end(customTo);
    return range;
  }

  return null;
}

// 1. Sales Report
async function getSalesReport(query = {}) {
  const where = { paymentStatus: { not: 'CANCELLED' } };
  if (query.shopId) where.shopId = query.shopId;
  const dateRange = getDateRange(query);
  if (dateRange) where.createdAt = dateRange;

  const { page, limit, skip } = getPagination(query);

  const [total, activeInvoices, cancelledCount] = await Promise.all([
    prisma.invoice.count({ where }),
    prisma.invoice.findMany({
      where,
      skip,
      take: limit,
      include: {
        farmer: { select: { id: true, name: true, phone: true, village: true } },
        items: { include: { product: { select: { id: true, name: true, shortName: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.invoice.count({
      where: {
        ...(query.shopId ? { shopId: query.shopId } : {}),
        paymentStatus: 'CANCELLED',
        ...(dateRange ? { createdAt: dateRange } : {}),
      },
    }),
  ]);

  // Total shop-wide sales aggregation for period in O(1) memory
  const salesReturnsWhere = { status: 'COMPLETED' };
  if (query.shopId) salesReturnsWhere.shopId = query.shopId;
  if (dateRange) salesReturnsWhere.createdAt = dateRange;

  const [salesAgg, salesReturnAgg] = await Promise.all([
    prisma.invoice.aggregate({
      where,
      _sum: { subTotal: true, discount: true, totalAmount: true, paidAmount: true },
      _count: { id: true },
    }),
    prisma.salesReturn.aggregate({
      where: salesReturnsWhere,
      _sum: { returnAmount: true },
    }),
  ]);

  const totalBills = salesAgg._count.id || 0;
  const subTotalSum = salesAgg._sum.subTotal || 0;
  const discountSum = salesAgg._sum.discount || 0;
  const grossNetSales = salesAgg._sum.totalAmount || 0;
  const paidAmount = salesAgg._sum.paidAmount || 0;
  const grossSales = subTotalSum + discountSum;
  const creditSales = Math.max(0, grossNetSales - paidAmount);
  const salesReturnsAmount = salesReturnAgg._sum.returnAmount || 0;
  const netSales = Math.max(0, grossNetSales - salesReturnsAmount);

  return {
    period: query.filter || 'all',
    summary: {
      totalBills,
      grossSales,
      discount: discountSum,
      tax: 0, // No tax
      netSales,
      salesReturnsAmount,
      paidAmount,
      creditSales,
      cancelledSales: cancelledCount,
    },
    invoices: activeInvoices,
    pagination: getPaginationMeta(total, page, limit),
  };
}

// 2. Purchase Report
async function getPurchasesReport(query = {}) {
  const where = {};
  if (query.shopId) where.shopId = query.shopId;
  const dateRange = getDateRange(query);
  if (dateRange) where.createdAt = dateRange;

  const { page, limit, skip } = getPagination(query);

  const [total, batches] = await Promise.all([
    prisma.inventoryBatch.count({ where }),
    prisma.inventoryBatch.findMany({
      where,
      skip,
      take: limit,
      include: {
        product: { select: { id: true, name: true, shortName: true, code: true } },
        supplier: { select: { id: true, name: true, companyName: true, phone: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const purchaseReturnsWhere = { status: 'COMPLETED' };
  if (query.shopId) purchaseReturnsWhere.shopId = query.shopId;
  if (dateRange) purchaseReturnsWhere.createdAt = dateRange;

  // Totals aggregated in the DB. Value = remaining batch quantity * purchase price (historical semantics kept).
  const [batchAggRows, purchaseReturnAgg] = await Promise.all([
    aggregateBatchPurchases({ shopId: query.shopId, dateRange }),
    prisma.purchaseReturn.aggregate({
      where: purchaseReturnsWhere,
      _sum: { returnAmount: true },
    }),
  ]);
  const batchAgg = batchAggRows[0] || { amount: 0, quantity: 0, count: 0, supplierCount: 0 };
  const purchaseReturnsAmount = purchaseReturnAgg._sum.returnAmount || 0;

  const grossPurchases = batchAgg.amount;
  const totalQuantityPurchased = batchAgg.quantity;

  const netPurchases = Math.max(0, grossPurchases - purchaseReturnsAmount);

  return {
    period: query.filter || 'all',
    summary: {
      totalPurchases: grossPurchases,
      purchaseReturnsAmount,
      netPurchases,
      totalRestocks: batchAgg.count,
      supplierCount: batchAgg.supplierCount,
      totalQuantityPurchased,
    },
    batches,
    pagination: getPaginationMeta(total, page, limit),
  };
}

// 3. Profit Report
async function getProfitReport(query = {}) {
  const where = { paymentStatus: { not: 'CANCELLED' } };
  if (query.shopId) where.shopId = query.shopId;
  const dateRange = getDateRange(query);
  if (dateRange) where.createdAt = dateRange;

  const [salesAgg, productRows] = await Promise.all([
    prisma.invoice.aggregate({ where, _sum: { totalAmount: true } }),
    aggregateSoldItems({ shopId: query.shopId, dateRange, groupBy: 'product' }),
  ]);
  const productsMap = await fetchProductsMap(productRows.map((r) => r.key), { name: true, shortName: true });

  const netSales = salesAgg._sum.totalAmount || 0;
  let costOfGoodsSold = 0;
  const productProfitMap = {};

  for (const r of productRows) {
    costOfGoodsSold += r.cost;
    const product = productsMap.get(r.key);
    productProfitMap[r.key] = {
      productId: r.key,
      name: product ? product.name : 'Unknown Product',
      shortName: product ? (product.shortName || product.name) : 'Unknown Product',
      quantitySold: r.quantity,
      salesAmount: r.revenue,
      costAmount: r.cost,
      grossProfit: r.revenue - r.cost,
    };
  }

  const grossProfit = Math.max(0, netSales - costOfGoodsSold);
  const marginPercentage = netSales > 0 ? (grossProfit / netSales) * 100 : 0;

  const productProfits = Object.values(productProfitMap).map((p) => ({
    ...p,
    marginPercentage: p.salesAmount > 0 ? Number(((p.grossProfit / p.salesAmount) * 100).toFixed(2)) : 0,
  }));

  productProfits.sort((a, b) => b.grossProfit - a.grossProfit);

  return {
    period: query.filter || 'all',
    summary: {
      netSales,
      costOfGoodsSold,
      grossProfit,
      marginPercentage: Number(marginPercentage.toFixed(2)),
      isEstimated: false,
    },
    products: productProfits,
  };
}

// 4. Product Sales Report
async function getProductSalesReport(query = {}) {
  const dateRange = getDateRange(query);

  // productId / categoryId filters are applied in the DB query
  const rows = await aggregateSoldItems({
    shopId: query.shopId,
    dateRange,
    productId: query.productId,
    categoryId: query.categoryId,
    groupBy: 'product',
  });
  const productsMap = await fetchProductsMap(rows.map((r) => r.key), {
    name: true, shortName: true, code: true, category: { select: { name: true } },
  });

  const products = rows.map((r) => {
    const product = productsMap.get(r.key);
    return {
      productId: r.key,
      name: product ? product.name : 'Unknown Product',
      shortName: product ? (product.shortName || product.name) : 'Unknown Product',
      code: product ? product.code : 'N/A',
      category: product && product.category ? product.category.name : 'Uncategorized',
      quantitySold: r.quantity,
      revenue: r.revenue,
      discount: 0,
      tax: 0,
      profit: r.revenue - r.cost,
    };
  });

  const sortBy = query.sortBy || 'revenue';
  if (sortBy === 'quantity') products.sort((a, b) => b.quantitySold - a.quantitySold);
  else if (sortBy === 'profit') products.sort((a, b) => b.profit - a.profit);
  else products.sort((a, b) => b.revenue - a.revenue);

  return {
    period: query.filter || 'all',
    products,
  };
}

// 5. Product Purchase Report
async function getProductPurchasesReport(query = {}) {
  const dateRange = getDateRange(query);

  const rows = await aggregateBatchPurchases({ shopId: query.shopId, dateRange, groupBy: 'product' });
  const productsMap = await fetchProductsMap(rows.map((r) => r.key), {
    name: true, shortName: true, category: { select: { name: true } },
  });

  const products = rows.map((r) => {
    const product = productsMap.get(r.key);
    return {
      productId: r.key,
      name: product ? product.name : 'Unknown Product',
      shortName: product ? (product.shortName || product.name) : 'Unknown Product',
      category: product && product.category ? product.category.name : 'Uncategorized',
      quantityPurchased: r.quantity,
      purchaseCost: r.amount,
    };
  }).sort((a, b) => b.purchaseCost - a.purchaseCost);

  return {
    period: query.filter || 'all',
    products,
  };
}

// 6. Category Sales Report
async function getCategorySalesReport(query = {}) {
  const dateRange = getDateRange(query);

  const rows = await aggregateSoldItems({ shopId: query.shopId, dateRange, groupBy: 'category' });

  const categories = rows.map((r) => ({
    categoryName: r.categoryName || 'Uncategorized',
    productsCount: r.productCount,
    quantitySold: r.quantity,
    revenue: r.revenue,
    profit: r.revenue - r.cost,
  })).sort((a, b) => b.revenue - a.revenue);

  return {
    period: query.filter || 'all',
    categories,
  };
}

// 7. Farmer Sales Report
async function getFarmerSalesReport(query = {}) {
  const where = { paymentStatus: { not: 'CANCELLED' }, farmerId: { not: null } };
  if (query.shopId) where.shopId = query.shopId;
  const dateRange = getDateRange(query);
  if (dateRange) where.createdAt = dateRange;

  const grouped = await prisma.invoice.groupBy({
    by: ['farmerId'],
    where,
    _sum: { totalAmount: true, paidAmount: true },
    _count: { id: true },
    orderBy: {
      _sum: {
        totalAmount: 'desc',
      },
    },
  });

  const farmerIds = grouped.map((g) => g.farmerId).filter(Boolean);
  const farmersList = farmerIds.length > 0
    ? await prisma.farmer.findMany({
        where: { id: { in: farmerIds } },
        select: { id: true, name: true, phone: true, village: true },
      })
    : [];
  const farmerMap = new Map(farmersList.map((f) => [f.id, f]));

  const farmers = grouped.map((g) => {
    const f = farmerMap.get(g.farmerId);
    const totalPurchases = g._sum.totalAmount || 0;
    const paidAmount = g._sum.paidAmount || 0;
    return {
      farmerId: g.farmerId,
      name: f ? f.name : 'Unknown Farmer',
      phone: f ? f.phone : 'N/A',
      village: f ? f.village : 'N/A',
      billsCount: g._count.id || 0,
      totalPurchases,
      paidAmount,
      dueAmount: Math.max(0, totalPurchases - paidAmount),
    };
  });

  return {
    period: query.filter || 'all',
    topFarmers: farmers.slice(0, 10),
    farmers,
  };
}

// 8. Supplier Purchase Report
async function getSupplierPurchasesReport(query = {}) {
  const dateRange = getDateRange(query);

  const rows = await aggregateBatchPurchases({ shopId: query.shopId, dateRange, groupBy: 'supplier', supplierOnly: true });
  const supplierIds = rows.map((r) => r.key).filter(Boolean);
  const supplierRows = supplierIds.length
    ? await prisma.supplier.findMany({
        where: { id: { in: supplierIds } },
        select: { id: true, name: true, companyName: true, phone: true },
      })
    : [];
  const supplierMap = new Map(supplierRows.map((sp) => [sp.id, sp]));

  const suppliers = rows.map((r) => {
    const sp = supplierMap.get(r.key);
    return {
      supplierId: r.key,
      name: sp ? sp.name : 'Unknown Supplier',
      companyName: sp ? sp.companyName : 'N/A',
      phone: sp ? sp.phone : 'N/A',
      restocksCount: r.count,
      productsSuppliedCount: r.productCount,
      totalPurchaseAmount: r.amount,
    };
  }).sort((a, b) => b.totalPurchaseAmount - a.totalPurchaseAmount);

  return {
    period: query.filter || 'all',
    topSuppliers: suppliers.slice(0, 10),
    suppliers,
  };
}

// 9. Payment Collection Report
async function getPaymentCollectionReport(query = {}) {
  const where = {};
  if (query.shopId) where.shopId = query.shopId;
  const dateRange = getDateRange(query);
  if (dateRange) where.createdAt = dateRange;

  const payments = await prisma.payment.findMany({
    where,
    include: {
      farmer: { select: { id: true, name: true, phone: true } },
      invoice: { select: { id: true, invoiceNumber: true } },
    },
    orderBy: { createdAt: 'desc' },
  });

  const byMethod = { CASH: 0, UPI: 0, CARD: 0, BANK_TRANSFER: 0, CHEQUE: 0, CREDIT: 0 };
  let totalCollected = 0;

  payments.forEach((p) => {
    const method = p.method.toUpperCase();
    if (byMethod[method] !== undefined) byMethod[method] += p.amount;
    else byMethod.CASH += p.amount;

    totalCollected += p.amount;
  });

  return {
    period: query.filter || 'all',
    summary: {
      totalCollected,
      byMethod,
    },
    payments,
  };
}

// 10. Credit Report
async function getCreditReport(query = {}) {
  const farmerCreditService = require('../farmer-credit/farmer-credit.service');
  return farmerCreditService.getCreditOverview(query.shopId);
}

// 11. Inventory Movement Report
async function getInventoryMovementReport(query = {}) {
  const where = {};
  if (query.shopId) where.shopId = query.shopId;
  const dateRange = getDateRange(query);
  if (dateRange) where.createdAt = dateRange;

  const transactions = await prisma.stockTransaction.findMany({
    where,
    include: {
      product: { select: { id: true, name: true, shortName: true, code: true, uom: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  const map = {};
  transactions.forEach((tx) => {
    const pId = tx.productId;
    if (!map[pId]) {
      map[pId] = {
        productId: pId,
        name: tx.product ? tx.product.name : 'Unknown Product',
        shortName: tx.product ? (tx.product.shortName || tx.product.name) : 'Unknown Product',
        unit: tx.product ? tx.product.uom : 'UNIT',
        openingStock: 0,
        stockIn: 0,
        stockOut: 0,
        adjustments: 0,
        closingStock: 0,
      };
    }

    const q = Math.abs(tx.quantity);
    if (tx.type === 'RESTOCK' || tx.type === 'STOCK_IN' || tx.type === 'OPENING_STOCK') {
      map[pId].stockIn += q;
      map[pId].closingStock += q;
    } else if (tx.type === 'SALE' || tx.type === 'STOCK_OUT') {
      map[pId].stockOut += q;
      map[pId].closingStock -= q;
    } else if (tx.type === 'ADJUSTMENT' || tx.type === 'DAMAGE') {
      const adj = tx.quantity;
      map[pId].adjustments += adj;
      map[pId].closingStock += adj;
    }
  });

  return {
    period: query.filter || 'all',
    movements: Object.values(map),
  };
}

// 12. Daily & Monthly Summary
/**
 * One-pass period summary used by the daily / monthly endpoints. Every figure is a DB aggregate
 * and nothing is computed twice.
 */
async function computePeriodSummary(shopId, range, { topProductsLimit = 0 } = {}) {
  const invoiceWhere = { shopId, paymentStatus: { not: 'CANCELLED' }, createdAt: range };

  const [salesAgg, salesReturnAgg, purchaseRows, costRows, paymentAgg, byMethod, topProductRows] = await Promise.all([
    prisma.invoice.aggregate({
      where: invoiceWhere,
      _sum: { totalAmount: true, paidAmount: true },
      _count: { id: true },
    }),
    prisma.salesReturn.aggregate({
      where: { shopId, status: 'COMPLETED', createdAt: range },
      _sum: { returnAmount: true },
    }),
    aggregateBatchPurchases({ shopId, dateRange: range }),
    aggregateSoldItems({ shopId, dateRange: range }),
    prisma.payment.aggregate({ where: { shopId, createdAt: range }, _sum: { amount: true } }),
    // Cash / online split across ALL invoices of the period (previously capped at the first 100 invoices)
    prisma.invoice.groupBy({ by: ['paymentMethod'], where: invoiceWhere, _sum: { paidAmount: true } }),
    topProductsLimit > 0
      ? aggregateSoldItems({ shopId, dateRange: range, groupBy: 'product', orderBy: 'revenue', limit: topProductsLimit })
      : Promise.resolve([]),
  ]);

  const grossNetSales = salesAgg._sum.totalAmount || 0;
  const paidAmount = salesAgg._sum.paidAmount || 0;
  const salesReturnsAmount = salesReturnAgg._sum.returnAmount || 0;
  const cogs = costRows[0] ? costRows[0].cost : 0;

  let cashSales = 0;
  let onlineSales = 0;
  byMethod.forEach((g) => {
    const method = (g.paymentMethod || '').toUpperCase();
    const paid = g._sum.paidAmount || 0;
    if (method === 'CASH') cashSales += paid;
    else if (['UPI', 'ONLINE', 'BANK_TRANSFER', 'CARD'].includes(method)) onlineSales += paid;
  });

  let topSellingProducts = [];
  if (topProductRows.length) {
    const productsMap = await fetchProductsMap(topProductRows.map((r) => r.key), { name: true });
    topSellingProducts = topProductRows.map((r) => ({
      productId: r.key,
      productName: (productsMap.get(r.key) || {}).name || 'Agro Product',
      quantitySold: r.quantity,
      revenue: r.revenue,
    }));
  }

  return {
    totalBills: salesAgg._count.id || 0,
    netSales: Math.max(0, grossNetSales - salesReturnsAmount),
    creditSales: Math.max(0, grossNetSales - paidAmount),
    purchases: purchaseRows[0] ? purchaseRows[0].amount : 0,
    grossProfit: Math.max(0, grossNetSales - cogs),
    paymentsCollected: paymentAgg._sum.amount || 0,
    cashSales,
    onlineSales,
    topSellingProducts,
  };
}

async function getDailySummary(shopId, targetDate) {
  const startOfDay = startOfDayIST(targetDate || new Date());
  const endOfDay = endOfDayIST(startOfDay);

  const s = await computePeriodSummary(shopId, { gte: startOfDay, lte: endOfDay });

  return {
    date: istDateKey(startOfDay),
    billsCount: s.totalBills,
    totalInvoices: s.totalBills,
    sales: s.netSales,
    totalSales: s.netSales,
    purchases: s.purchases,
    profit: s.grossProfit,
    grossProfit: s.grossProfit,
    netProfit: s.grossProfit,
    paymentsCollected: s.paymentsCollected,
    creditGiven: s.creditSales,
    creditSales: s.creditSales,
    cashSales: s.cashSales,
    onlineSales: s.onlineSales,
  };
}

async function getMonthlySummary(shopId, year, month) {
  const nowParts = istParts(new Date());
  const y = year ? parseInt(year, 10) : nowParts.year;
  const m = month ? parseInt(month, 10) - 1 : nowParts.month;

  const startOfMonth = startOfMonthIST(y, m);
  const endOfMonth = endOfMonthIST(y, m);

  const s = await computePeriodSummary(shopId, { gte: startOfMonth, lte: endOfMonth }, { topProductsLimit: 5 });

  return {
    month: `${y}-${String(m + 1).padStart(2, '0')}`,
    year: y,
    sales: s.netSales,
    totalSales: s.netSales,
    purchases: s.purchases,
    grossProfit: s.grossProfit,
    netProfit: s.grossProfit,
    billsCount: s.totalBills,
    totalOrders: s.totalBills,
    creditSales: s.creditSales,
    totalCreditGiven: s.creditSales,
    totalCreditCollected: s.paymentsCollected,
    topSellingProducts: s.topSellingProducts,
  };
}

// 13. Trend Chart APIs (days are bucketed in IST)
async function getSalesTrend(shopId, query = {}) {
  const dateRange = getDateRange(query);
  const rows = await invoiceDailyTotals({ shopId, dateRange });
  return rows.map((r) => ({ date: r.date, salesAmount: r.total, billsCount: r.count }));
}

async function getPurchasesTrend(shopId, query = {}) {
  const dateRange = getDateRange(query);
  const rows = await aggregateBatchPurchases({ shopId, dateRange, groupBy: 'day' });
  return rows.map((r) => ({ date: r.key, purchaseAmount: r.amount, restocksCount: r.count }));
}

async function getProfitTrend(shopId, query = {}) {
  const dateRange = getDateRange(query);
  const [revenueRows, costRows] = await Promise.all([
    invoiceDailyTotals({ shopId, dateRange }),
    aggregateSoldItems({ shopId, dateRange, groupBy: 'day' }),
  ]);
  const costMap = new Map(costRows.map((r) => [r.key, r.cost]));

  return revenueRows.map((r) => {
    const cost = costMap.get(r.date) || 0;
    return { date: r.date, revenue: r.total, cost, profit: r.total - cost };
  });
}

module.exports = {
  getDateRange,
  getSalesReport,
  getPurchasesReport,
  getProfitReport,
  getProductSalesReport,
  getProductPurchasesReport,
  getCategorySalesReport,
  getFarmerSalesReport,
  getSupplierPurchasesReport,
  getPaymentCollectionReport,
  getCreditReport,
  getInventoryMovementReport,
  getDailySummary,
  getMonthlySummary,
  getSalesTrend,
  getPurchasesTrend,
  getProfitTrend,
};
