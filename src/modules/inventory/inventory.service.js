const { prisma } = require('../../config/database');
const { getPagination, getPaginationMeta } = require('../../utils/pagination');
const { emitShopEvent } = require('../../config/socket');
const { logAuditAction } = require('../../utils/auditLogger');
const { invalidateDashboardCache } = require('../../utils/cache');
const { STOCK_STATUSES, getStockStatusCounts, getProductIdsByStockStatus } = require('../../utils/stockLevels');

const BATCH_LIST_INCLUDE = {
  product: { select: { id: true, name: true, shortName: true, code: true, uom: true } },
  variant: { select: { id: true, variantName: true, sku: true } },
  supplier: { select: { id: true, name: true, phone: true } },
};

// Batch lists are always paginated; default page size 20
function batchListPagination(query = {}) {
  return getPagination({ page: query.page, limit: query.limit || 20 });
}

async function getInventoryMetrics(shopId) {
  if (!shopId) {
    const err = new Error('Shop ID is required for inventory metrics');
    err.statusCode = 400;
    throw err;
  }

  const currentDate = new Date();
  const nearExpiryDate = new Date();
  nearExpiryDate.setDate(currentDate.getDate() + 30);

  const [totalProducts, totalStockAgg, nearExpiryCount, expiredCount, stockCounts] = await Promise.all([
    prisma.product.count({ where: { shopId, isActive: true } }),
    prisma.inventoryBatch.aggregate({
      where: { shopId },
      _sum: { quantity: true },
    }),
    prisma.inventoryBatch.count({
      where: { shopId, quantity: { gt: 0 }, expiryDate: { gte: currentDate, lte: nearExpiryDate } },
    }),
    prisma.inventoryBatch.count({
      where: { shopId, quantity: { gt: 0 }, expiryDate: { lt: currentDate } },
    }),
    // Low / out of stock counted in the DB instead of loading every product + batch
    getStockStatusCounts(shopId),
  ]);

  const lowStockCount = stockCounts.lowStock;
  const outOfStockCount = stockCounts.outOfStock;

  return {
    totalProducts,
    totalStock: totalStockAgg._sum.quantity || 0,
    lowStockCount,
    outOfStockCount,
    nearExpiryCount,
    expiredCount,
  };
}

async function getInventorySummary(query = {}) {
  const { page, limit, skip } = getPagination(query);
  const where = { isActive: true };

  if (query.shopId) {
    where.shopId = query.shopId;
  }

  if (query.categoryId) {
    where.categoryId = query.categoryId;
  }

  if (query.search) {
    const search = query.search.trim();
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { shortName: { contains: search, mode: 'insensitive' } },
      { code: { contains: search, mode: 'insensitive' } },
      { brand: { contains: search, mode: 'insensitive' } },
      { barcode: { contains: search, mode: 'insensitive' } },
    ];
  }

  // Stock status filter is applied in the DB BEFORE pagination so pages and totals are correct
  if (query.status && STOCK_STATUSES.includes(query.status)) {
    const ids = await getProductIdsByStockStatus(query.shopId, query.status);
    where.id = { in: ids };
  }

  const [total, products] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.findMany({
      where,
      skip,
      take: limit,
      select: {
        id: true,
        name: true,
        shortName: true,
        code: true,
        brand: true,
        barcode: true,
        uom: true,
        minStock: true,
        category: { select: { name: true } },
        _count: { select: { variants: true } },
        batches: {
          where: { quantity: { gt: 0 } },
          select: { quantity: true },
        },
      },
      orderBy: { name: 'asc' },
    }),
  ]);

  const formatted = products.map((p) => {
    const totalStock = p.batches.reduce((sum, b) => sum + b.quantity, 0);
    let status = 'IN_STOCK';
    if (totalStock === 0) {
      status = 'OUT_OF_STOCK';
    } else if (totalStock <= p.minStock) {
      status = 'LOW_STOCK';
    }

    return {
      productId: p.id,
      name: p.name,
      shortName: p.shortName || p.name,
      code: p.code,
      brand: p.brand,
      barcode: p.barcode,
      category: p.category?.name || 'Uncategorized',
      unit: p.uom || 'UNIT',
      minStock: p.minStock,
      totalStock,
      status,
      isLowStock: totalStock <= p.minStock,
      variantsCount: p._count.variants,
      batchesCount: p.batches.length,
    };
  });

  return {
    inventory: formatted,
    pagination: getPaginationMeta(total, page, limit),
  };
}

async function getProductInventoryProfile(productId, shopId) {
  const where = { id: productId };
  if (shopId) {
    where.shopId = shopId;
  }

  const product = await prisma.product.findFirst({
    where,
    include: {
      category: true,
      variants: true,
      batches: {
        include: { supplier: true },
        orderBy: { expiryDate: 'asc' },
      },
    },
  });

  if (!product) {
    const error = new Error('Product not found in this shop');
    error.statusCode = 404;
    throw error;
  }

  const currentDate = new Date();
  const nearExpiryDate = new Date();
  nearExpiryDate.setDate(currentDate.getDate() + 30);

  const totalStock = product.batches.reduce((sum, b) => sum + b.quantity, 0);
  let status = 'IN_STOCK';
  if (totalStock === 0) {
    status = 'OUT_OF_STOCK';
  } else if (totalStock <= product.minStock) {
    status = 'LOW_STOCK';
  }

  let nearExpiryBatchesCount = 0;
  let expiredBatchesCount = 0;

  const formattedBatches = product.batches.map((b) => {
    let batchStatus = 'ACTIVE';
    if (b.quantity === 0) {
      batchStatus = 'DEPLETED';
    } else if (b.expiryDate) {
      const exp = new Date(b.expiryDate);
      if (exp < currentDate) {
        batchStatus = 'EXPIRED';
        expiredBatchesCount++;
      } else if (exp <= nearExpiryDate) {
        batchStatus = 'NEAR_EXPIRY';
        nearExpiryBatchesCount++;
      }
    }

    return {
      id: b.id,
      batchNumber: b.batchNumber,
      quantity: b.quantity,
      purchasePrice: b.purchasePrice,
      mrp: b.mrp,
      sellingPrice: b.sellingPrice,
      mfgDate: b.mfgDate,
      expiryDate: b.expiryDate,
      supplier: b.supplier ? { id: b.supplier.id, name: b.supplier.name, phone: b.supplier.phone } : null,
      status: batchStatus,
    };
  });

  return {
    product: {
      id: product.id,
      name: product.name,
      shortName: product.shortName || product.name,
      code: product.code,
      brand: product.brand,
      barcode: product.barcode,
      category: product.category?.name || 'Uncategorized',
      unit: product.uom || 'UNIT',
    },
    stock: {
      current: totalStock,
      minimum: product.minStock,
      status,
    },
    batchesCount: product.batches.length,
    nearExpiryBatchesCount,
    expiredBatchesCount,
    batches: formattedBatches,
  };
}

async function getProductBatches(productId, shopId) {
  const profile = await getProductInventoryProfile(productId, shopId);
  return profile.batches;
}

async function getLowStockProducts(query = {}) {
  const { inventory, pagination } = await getInventorySummary({ ...query, status: 'LOW_STOCK', limit: query.limit || 20 });
  return { inventory, pagination };
}

async function getNearExpiryBatches(days = 30, shopId = null, query = {}) {
  const currentDate = new Date();
  const targetDate = new Date();
  targetDate.setDate(currentDate.getDate() + days);

  const where = {
    quantity: { gt: 0 },
    expiryDate: { gte: currentDate, lte: targetDate },
  };

  if (shopId) {
    where.shopId = shopId;
  }

  const { page, limit, skip } = batchListPagination(query);
  const [total, batches] = await Promise.all([
    prisma.inventoryBatch.count({ where }),
    prisma.inventoryBatch.findMany({
      where,
      skip,
      take: limit,
      include: BATCH_LIST_INCLUDE,
      orderBy: { expiryDate: 'asc' },
    }),
  ]);

  const mappedBatches = batches.map((b) => {
    const daysRemaining = Math.ceil((new Date(b.expiryDate) - currentDate) / (1000 * 60 * 60 * 24));
    return {
      ...b,
      daysRemaining,
      status: 'NEAR_EXPIRY',
    };
  });

  return {
    batches: mappedBatches,
    pagination: getPaginationMeta(total, page, limit),
  };
}

async function getExpiredBatches(shopId = null, query = {}) {
  const currentDate = new Date();

  const where = {
    quantity: { gt: 0 },
    expiryDate: { lt: currentDate },
  };

  if (shopId) {
    where.shopId = shopId;
  }

  const { page, limit, skip } = batchListPagination(query);
  const [total, batches] = await Promise.all([
    prisma.inventoryBatch.count({ where }),
    prisma.inventoryBatch.findMany({
      where,
      skip,
      take: limit,
      include: BATCH_LIST_INCLUDE,
      orderBy: { expiryDate: 'asc' },
    }),
  ]);

  const mappedBatches = batches.map((b) => ({
    ...b,
    status: 'EXPIRED',
  }));

  return {
    batches: mappedBatches,
    pagination: getPaginationMeta(total, page, limit),
  };
}

async function stockIn(data) {
  const { shopId, productId, variantId, supplierId, batchNumber, quantity, purchasePrice, sellingPrice, mrp, expiryDate, createdById } = data;

  const product = await prisma.product.findFirst({
    where: { id: productId, shopId, isActive: true },
  });

  if (!product) {
    const error = new Error('Product not found or inactive in this shop');
    error.statusCode = 404;
    throw error;
  }

  let targetVariantId = variantId;
  if (!targetVariantId) {
    const firstVariant = await prisma.productVariant.findFirst({
      where: { productId },
    });
    if (firstVariant) {
      targetVariantId = firstVariant.id;
    }
  }

  const result = await prisma.$transaction(async (tx) => {
    let batch = await tx.inventoryBatch.findFirst({
      where: {
        shopId,
        productId,
        batchNumber: batchNumber.trim(),
      },
    });

    if (batch) {
      batch = await tx.inventoryBatch.update({
        where: { id: batch.id },
        data: {
          quantity: { increment: quantity },
          purchasePrice: purchasePrice || batch.purchasePrice,
          sellingPrice: sellingPrice || batch.sellingPrice,
          mrp: mrp || batch.mrp,
          supplierId: supplierId || batch.supplierId,
        },
      });
    } else {
      batch = await tx.inventoryBatch.create({
        data: {
          shopId,
          productId,
          variantId: targetVariantId,
          supplierId,
          batchNumber: batchNumber.trim(),
          quantity,
          purchasePrice: purchasePrice || 0,
          sellingPrice: sellingPrice || 0,
          mrp: mrp || 0,
          expiryDate: new Date(expiryDate),
        },
      });
    }

    const transaction = await tx.stockTransaction.create({
      data: {
        shopId,
        productId,
        batchId: batch.id,
        type: 'STOCK_IN',
        quantity,
        reason: 'Stock IN Purchase Intake',
        userId: createdById || null,
      },
    });

    return { batch, transaction };
  });

  invalidateDashboardCache(shopId);
  emitShopEvent(shopId, 'inventory.stockIn', result);
  logAuditAction({
    userId: createdById || null,
    shopId,
    action: 'STOCK_IN',
    module: 'INVENTORY',
    recordId: result.batch.id,
    newValue: { batchNumber: result.batch.batchNumber, quantityAdded: quantity },
  });

  return result;
}

async function stockAdjustment(data) {
  const { shopId, batchId, adjustmentQuantity, type, reason, notes, createdById } = data;

  const batch = await prisma.inventoryBatch.findFirst({
    where: { id: batchId, shopId },
    include: { product: true },
  });

  if (!batch) {
    const error = new Error('Inventory batch not found in this shop');
    error.statusCode = 404;
    throw error;
  }

  // Calculate actual change: if type === 'DECREASE', change is negative
  let change = adjustmentQuantity;
  if (type === 'DECREASE' && change > 0) {
    change = -change;
  }

  const insufficientStockError = (current) => {
    const error = new Error(`Insufficient stock for adjustment. Current stock is ${current}, attempt to remove ${Math.abs(change)}.`);
    error.statusCode = 400;
    return error;
  };

  // Fast-path negative stock guard (re-checked atomically inside the transaction)
  if (batch.quantity + change < 0) {
    throw insufficientStockError(batch.quantity);
  }

  const result = await prisma.$transaction(async (tx) => {
    // Atomic relative update: never overwrite with a value computed from a stale read
    const guard = change < 0 ? { quantity: { gte: -change } } : {};
    const updated = await tx.inventoryBatch.updateMany({
      where: { id: batch.id, ...guard },
      data: { quantity: { increment: change } },
    });
    if (updated.count === 0) {
      const current = await tx.inventoryBatch.findUnique({ where: { id: batch.id }, select: { quantity: true } });
      throw insufficientStockError(current ? current.quantity : 0);
    }
    const updatedBatch = await tx.inventoryBatch.findUnique({ where: { id: batch.id } });
    const newQuantity = updatedBatch.quantity;
    const previousQuantity = newQuantity - change;

    const transactionType = change < 0 ? (reason.toLowerCase().includes('damage') ? 'DAMAGE' : 'ADJUSTMENT') : 'ADJUSTMENT';

    const transaction = await tx.stockTransaction.create({
      data: {
        shopId,
        productId: batch.productId,
        batchId: batch.id,
        type: transactionType,
        quantity: change,
        reason: reason.trim(),
        userId: createdById || null,
      },
    });

    return { batch: updatedBatch, transaction, previousQuantity, newQuantity };
  });

  invalidateDashboardCache(shopId);

  emitShopEvent(shopId, 'inventory.stockAdjusted', result);
  logAuditAction({
    userId: createdById || null,
    shopId,
    action: 'STOCK_ADJUSTED',
    module: 'INVENTORY',
    recordId: batch.id,
    oldValue: { quantity: result.previousQuantity },
    newValue: { quantity: result.newQuantity, reason, change },
  });

  return result;
}

async function getStockTransactions(query = {}) {
  const { page, limit, skip } = getPagination(query);
  const where = {};

  if (query.shopId) {
    where.shopId = query.shopId;
  }

  if (query.type) {
    where.type = query.type;
  }

  if (query.productId) {
    where.productId = query.productId;
  }

  if (query.batchId) {
    where.batchId = query.batchId;
  }

  if (query.fromDate || query.toDate) {
    where.createdAt = {};
    if (query.fromDate) {
      where.createdAt.gte = new Date(query.fromDate);
    }
    if (query.toDate) {
      where.createdAt.lte = new Date(query.toDate);
    }
  }

  const [total, transactions] = await Promise.all([
    prisma.stockTransaction.count({ where }),
    prisma.stockTransaction.findMany({
      where,
      skip,
      take: limit,
      include: {
        product: { select: { id: true, name: true, shortName: true, code: true } },
        batch: { select: { id: true, batchNumber: true, purchasePrice: true } },
        user: { select: { id: true, fullName: true, role: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  return {
    transactions,
    pagination: getPaginationMeta(total, page, limit),
  };
}

// Retain legacy functions for backwards compatibility
async function getInventoryByVariantId(productVariantId, shopId) {
  const variant = await prisma.productVariant.findUnique({
    where: { id: productVariantId },
    include: {
      product: {
        include: { category: true },
      },
      batches: {
        where: shopId ? { shopId } : undefined,
        include: { supplier: true },
        orderBy: { expiryDate: 'asc' },
      },
    },
  });

  if (!variant) {
    const error = new Error('Product variant not found');
    error.statusCode = 404;
    throw error;
  }

  if (shopId && variant.product.shopId !== shopId) {
    const error = new Error('Product variant does not belong to this shop');
    error.statusCode = 404;
    throw error;
  }

  const totalStock = variant.batches.reduce((sum, b) => sum + b.quantity, 0);

  return {
    variantId: variant.id,
    variantName: variant.variantName,
    sku: variant.sku,
    purchasePrice: variant.purchasePrice,
    mrp: variant.mrp,
    sellingPrice: variant.sellingPrice,
    product: {
      id: variant.product.id,
      name: variant.product.name,
      shortName: variant.product.shortName || variant.product.name,
      code: variant.product.code,
      category: variant.product.category?.name,
    },
    totalStock,
    isLowStock: totalStock <= variant.product.minStock,
    batches: variant.batches,
  };
}

async function getBatches(query = {}) {
  return getInventorySummary(query);
}

async function addBatch(data) {
  const res = await stockIn(data);
  return res.batch;
}

async function getExpiringBatches(days = 30, shopId, query = {}) {
  const { batches } = await getNearExpiryBatches(days, shopId, query);
  return batches;
}

async function adjustBatchStock(batchId, shopId, { quantity, reason }, createdById) {
  const res = await stockAdjustment({
    shopId,
    batchId,
    adjustmentQuantity: quantity,
    reason,
    createdById,
  });
  return res.batch;
}

module.exports = {
  getInventoryMetrics,
  getInventorySummary,
  getProductInventoryProfile,
  getProductBatches,
  getLowStockProducts,
  getNearExpiryBatches,
  getExpiredBatches,
  stockIn,
  stockAdjustment,
  getStockTransactions,
  getInventoryByVariantId,
  getBatches,
  addBatch,
  getExpiringBatches,
  adjustBatchStock,
};
