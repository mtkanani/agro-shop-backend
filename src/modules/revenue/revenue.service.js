const { prisma } = require('../../config/database');
const {
  startOfDayIST, endOfDayIST, startOfMonthIST, endOfMonthIST, istMidnight, istParts, addDays,
} = require('../../utils/dateRange');
const { aggregateSoldItems, invoiceDailyTotals, dailyColumnTotals } = require('../../utils/salesAggregates');

const round2 = (n) => Math.round((n || 0) * 100) / 100;

/**
 * Resolves date ranges from either ISO date strings or preset timeframes.
 * Day / month boundaries are computed in shop-local time (IST).
 */
function resolveDateRange(fromDate, toDate, timeframe) {
  const now = new Date();
  const { year, month, weekday } = istParts(now);

  if (timeframe) {
    switch (timeframe.toUpperCase()) {
      case 'TODAY':
        return { gte: startOfDayIST(now), lte: endOfDayIST(now) };
      case 'YESTERDAY': {
        const y = addDays(now, -1);
        return { gte: startOfDayIST(y), lte: endOfDayIST(y) };
      }
      case 'THIS_WEEK': {
        const monday = addDays(now, weekday === 0 ? -6 : 1 - weekday);
        return { gte: startOfDayIST(monday), lte: endOfDayIST(now) };
      }
      case 'THIS_MONTH':
        return { gte: startOfMonthIST(year, month), lte: endOfMonthIST(year, month) };
      case 'LAST_MONTH':
        return { gte: startOfMonthIST(year, month - 1), lte: endOfMonthIST(year, month - 1) };
      case 'THIS_QUARTER': {
        const quarterMonth = Math.floor(month / 3) * 3;
        return { gte: startOfMonthIST(year, quarterMonth), lte: endOfMonthIST(year, quarterMonth + 2) };
      }
      case 'THIS_YEAR':
        return { gte: istMidnight(year, 0, 1), lte: new Date(istMidnight(year + 1, 0, 1).getTime() - 1) };
      default:
        break;
    }
  }

  if (fromDate || toDate) {
    const range = {};
    if (fromDate) range.gte = startOfDayIST(fromDate);
    if (toDate) range.lte = endOfDayIST(toDate);
    return range;
  }

  return undefined;
}

/**
 * 1. Comprehensive Revenue, COGS, Profit & Loss Summary
 */
async function getRevenueSummary(shopId, query = {}) {
  const dateRange = resolveDateRange(query.fromDate, query.toDate, query.timeframe);

  const invoiceWhere = { shopId, paymentStatus: { not: 'CANCELLED' } };
  if (dateRange) invoiceWhere.createdAt = dateRange;
  if (query.categoryId) {
    invoiceWhere.items = { some: { product: { categoryId: query.categoryId } } };
  }

  const returnWhere = { shopId, status: { not: 'REVERSED' } };
  if (dateRange) returnWhere.createdAt = dateRange;

  const expenseWhere = { shopId };
  if (dateRange) expenseWhere.expenseDate = dateRange;

  const [invoiceAgg, itemRows, returnAgg, expenseAgg, dealerExpensesAgg] = await Promise.all([
    // 1. Invoice sales aggregates (cancelled invoices excluded)
    prisma.invoice.aggregate({
      where: invoiceWhere,
      _count: { id: true },
      _sum: {
        totalAmount: true,
        subTotal: true,
        discount: true,
        taxAmount: true,
        paidAmount: true,
      },
    }),
    // 2. COGS + units sold aggregated in the DB (batch cost, falling back to variant purchase price)
    aggregateSoldItems({ shopId, dateRange, categoryId: query.categoryId, costMode: 'batchOrVariant' }),
    // 3. Sales returns deductions
    prisma.salesReturn.aggregate({
      where: returnWhere,
      _count: { id: true },
      _sum: { returnAmount: true },
    }),
    // 4. Operating expenses & dealer inward logistics
    prisma.expense.aggregate({
      where: expenseWhere,
      _count: { id: true },
      _sum: { amount: true },
    }),
    prisma.expense.aggregate({
      where: {
        ...expenseWhere,
        category: { in: ['DEALER_PROCUREMENT', 'FREIGHT_TRANSPORT', 'LABOR_HAMALI'] },
      },
      _sum: { amount: true },
    }),
  ]);

  const grossRevenue = round2(invoiceAgg._sum.totalAmount);
  const invoicedSubTotal = round2(invoiceAgg._sum.subTotal);
  const totalDiscount = round2(invoiceAgg._sum.discount);
  const totalTaxCollected = round2(invoiceAgg._sum.taxAmount);
  const totalPaidAmount = round2(invoiceAgg._sum.paidAmount);
  const totalInvoicesCount = invoiceAgg._count.id || 0;

  const itemAgg = itemRows[0] || { cost: 0, quantity: 0 };
  const totalCOGS = round2(itemAgg.cost);

  const grossProfit = round2(grossRevenue - totalCOGS);
  const grossMarginPercentage = grossRevenue > 0
    ? Math.round(((grossProfit / grossRevenue) * 100) * 10) / 10
    : 0;

  const totalReturnedAmount = round2(returnAgg._sum.returnAmount);
  const netRevenue = Math.max(0, round2(grossRevenue - totalReturnedAmount));

  const totalExpensesAmount = round2(expenseAgg._sum.amount);

  const dealerInwardExpenses = Math.round((dealerExpensesAgg._sum.amount || 0) * 100) / 100;
  const generalStoreExpenses = Math.max(0, Math.round((totalExpensesAmount - dealerInwardExpenses) * 100) / 100);

  // 5. True Net Store Profit (Bottom Line = Gross Profit - Operating Expenses)
  const netStoreProfit = Math.round((grossProfit - totalExpensesAmount) * 100) / 100;
  const netMarginPercentage = grossRevenue > 0
    ? Math.round(((netStoreProfit / grossRevenue) * 100) * 10) / 10
    : 0;

  return {
    revenue: {
      grossRevenue,
      invoicedSubTotal,
      netRevenue,
      totalPaidAmount,
      balanceDue: Math.max(0, Math.round((grossRevenue - totalPaidAmount) * 100) / 100),
      totalDiscount,
      totalTaxCollected,
      totalInvoicesCount,
      totalUnitsSold: itemAgg.quantity,
    },
    costs: {
      costOfGoodsSold: totalCOGS,
      totalOperatingExpenses: totalExpensesAmount,
      dealerInwardExpenses,
      generalStoreExpenses,
      totalReturnedDeductions: totalReturnedAmount,
      returnsCount: returnAgg._count.id || 0,
    },
    profitability: {
      grossProfit,
      grossMarginPercentage,
      netStoreProfit,
      netMarginPercentage,
      status: netStoreProfit >= 0 ? 'PROFITABLE' : 'OPERATING_LOSS',
    },
  };
}

/**
 * 2. Revenue and Margins Broken Down by Category (Fertilizers, Pesticides, Seeds, Equipment)
 */
async function getRevenueByCategory(shopId, query = {}) {
  const dateRange = resolveDateRange(query.fromDate, query.toDate, query.timeframe);

  const rows = await aggregateSoldItems({ shopId, dateRange, groupBy: 'category', costMode: 'batchOrVariant' });

  const categoryMap = new Map();
  let overallRevenue = 0;
  for (const r of rows) {
    const catId = r.key || 'uncategorized';
    categoryMap.set(catId, {
      categoryId: catId,
      categoryName: r.categoryName || 'General Input',
      totalUnitsSold: r.quantity,
      grossRevenue: r.revenue,
      cogs: r.cost,
    });
    overallRevenue += r.revenue;
  }

  const result = Array.from(categoryMap.values()).map((cat) => {
    const profit = Math.round((cat.grossRevenue - cat.cogs) * 100) / 100;
    const marginPct = cat.grossRevenue > 0
      ? Math.round(((profit / cat.grossRevenue) * 100) * 10) / 10
      : 0;
    const revenueShare = overallRevenue > 0
      ? Math.round(((cat.grossRevenue / overallRevenue) * 100) * 10) / 10
      : 0;

    return {
      categoryId: cat.categoryId,
      categoryName: cat.categoryName,
      totalUnitsSold: cat.totalUnitsSold,
      grossRevenue: Math.round(cat.grossRevenue * 100) / 100,
      costOfGoodsSold: Math.round(cat.cogs * 100) / 100,
      grossProfit: profit,
      marginPercentage: marginPct,
      revenueSharePercentage: revenueShare,
    };
  });

  result.sort((a, b) => b.grossProfit - a.grossProfit);

  return result;
}

/**
 * 3. Top Profit-Making Products (Ranked by Revenue, Profit in ₹, and Margin %)
 */
async function getTopProfitProducts(shopId, query = {}) {
  const dateRange = resolveDateRange(query.fromDate, query.toDate, query.timeframe);

  const rows = await aggregateSoldItems({
    shopId,
    dateRange,
    categoryId: query.categoryId,
    groupBy: 'product',
    costMode: 'batchOrVariant',
    orderBy: 'profit',
    limit: 10,
  });
  const products = rows.length
    ? await prisma.product.findMany({
        where: { id: { in: rows.map((r) => r.key) } },
        select: { id: true, name: true, code: true, uom: true, category: { select: { name: true } } },
      })
    : [];
  const productInfo = new Map(products.map((p) => [p.id, p]));

  const productMap = new Map();
  for (const r of rows) {
    const p = productInfo.get(r.key);
    productMap.set(r.key, {
      productId: r.key,
      name: p ? p.name : 'Unknown Product',
      code: p ? p.code : '',
      category: p && p.category ? p.category.name : '',
      uom: p ? p.uom : 'unit',
      unitsSold: r.quantity,
      grossRevenue: r.revenue,
      cogs: r.cost,
    });
  }

  const result = Array.from(productMap.values()).map((p) => {
    const profit = Math.round((p.grossRevenue - p.cogs) * 100) / 100;
    const marginPct = p.grossRevenue > 0
      ? Math.round(((profit / p.grossRevenue) * 100) * 10) / 10
      : 0;

    return {
      productId: p.productId,
      name: p.name,
      code: p.code,
      category: p.category,
      uom: p.uom,
      unitsSold: p.unitsSold,
      grossRevenue: Math.round(p.grossRevenue * 100) / 100,
      costOfGoodsSold: Math.round(p.cogs * 100) / 100,
      grossProfit: profit,
      marginPercentage: marginPct,
    };
  });

  result.sort((a, b) => b.grossProfit - a.grossProfit);

  return result.slice(0, 10);
}

/**
 * 4. Revenue & Profit Time-Series Trend (Daily / Weekly / Monthly) for Visual Charts
 */
async function getRevenueTrend(shopId, query = {}) {
  const dateRange = resolveDateRange(query.fromDate, query.toDate, query.timeframe);

  // Daily buckets (IST days), all aggregated in the DB; cancelled invoices excluded
  const [revenueRows, cogsRows, expenseRows] = await Promise.all([
    invoiceDailyTotals({ shopId, dateRange }),
    aggregateSoldItems({ shopId, dateRange, groupBy: 'day', costMode: 'batchOrVariant' }),
    dailyColumnTotals({ table: 'expenses', dateColumn: 'expenseDate', amountColumn: 'amount', shopId, dateRange }),
  ]);

  const timelineMap = new Map();
  const entryFor = (dateKey) => {
    if (!timelineMap.has(dateKey)) {
      timelineMap.set(dateKey, { date: dateKey, revenue: 0, cogs: 0, expenses: 0 });
    }
    return timelineMap.get(dateKey);
  };

  revenueRows.forEach((r) => { entryFor(r.date).revenue += r.total; });
  cogsRows.forEach((r) => { entryFor(r.key).cogs += r.cost; });
  expenseRows.forEach((r) => { entryFor(r.date).expenses += r.total; });

  const sortedDates = Array.from(timelineMap.keys()).sort();
  const trend = sortedDates.map((date) => {
    const d = timelineMap.get(date);
    const grossProfit = Math.round((d.revenue - d.cogs) * 100) / 100;
    const netProfit = Math.round((grossProfit - d.expenses) * 100) / 100;

    return {
      date: d.date,
      revenue: Math.round(d.revenue * 100) / 100,
      cogs: Math.round(d.cogs * 100) / 100,
      grossProfit,
      expenses: Math.round(d.expenses * 100) / 100,
      netProfit,
    };
  });

  return trend;
}

module.exports = {
  resolveDateRange,
  getRevenueSummary,
  getRevenueByCategory,
  getTopProfitProducts,
  getRevenueTrend,
};
