const { prisma } = require('../../config/database');
const { getPagination, getPaginationMeta } = require('../../utils/pagination');
const { emitShopEvent } = require('../../config/socket');
const { logAuditAction } = require('../../utils/auditLogger');
const { invalidateDashboardCache } = require('../../utils/cache');

async function createRestock(data) {
  const { shopId, supplierId, restockDate, notes, items, userId } = data;

  if (!shopId) {
    const error = new Error('Shop ID is required');
    error.statusCode = 400;
    throw error;
  }

  // 1. Verify Supplier belongs to current shop and is active
  const supplier = await prisma.supplier.findFirst({
    where: { id: supplierId, shopId, isActive: true },
  });

  if (!supplier) {
    const error = new Error('Supplier not found or inactive in this shop');
    error.statusCode = 403;
    throw error;
  }

  // 2. Verify all Products belong to current shop and are active
  const productIds = items.map((i) => i.productId);
  const products = await prisma.product.findMany({
    where: {
      id: { in: productIds },
      shopId,
      isActive: true,
    },
  });

  if (products.length !== new Set(productIds).size) {
    const error = new Error('One or more products were not found or belong to another shop');
    error.statusCode = 403;
    throw error;
  }

  const productMap = new Map(products.map((p) => [p.id, p]));

  // 3. Auto-generate Restock Number
  const restockCount = await prisma.inventoryBatch.count({ where: { shopId } });
  const restockNumber = `REST-${String(restockCount + 1).padStart(4, '0')}`;

  // 4. Calculate total restock amount on backend
  const totalAmount = items.reduce((sum, item) => sum + item.quantity * item.purchasePrice, 0);

  // 5. Atomic Stock Intake Transaction
  // Resolve batch numbers up front so existing batches can be prefetched in one query
  const batchSuffix = Date.now().toString().slice(-4);
  const resolvedItems = items.map((item) => {
    const targetProduct = productMap.get(item.productId);
    return {
      ...item,
      targetProduct,
      batchNumber: item.batchNumber
        ? item.batchNumber.trim()
        : `${restockNumber}-${targetProduct.code}-${batchSuffix}`,
    };
  });
  const batchKey = (productId, batchNumber) => `${productId}|${batchNumber}`;

  const result = await prisma.$transaction(async (tx) => {
    const createdBatches = [];
    const productNames = [];

    // Prefetch (instead of per-item queries): default variants and existing batches
    const needVariantFor = [...new Set(resolvedItems.filter((i) => !i.variantId).map((i) => i.productId))];
    const [variants, existingBatches] = await Promise.all([
      needVariantFor.length
        ? tx.productVariant.findMany({
            where: { productId: { in: needVariantFor } },
            select: { id: true, productId: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          })
        : Promise.resolve([]),
      tx.inventoryBatch.findMany({
        where: {
          shopId,
          OR: resolvedItems.map((i) => ({ productId: i.productId, batchNumber: i.batchNumber })),
        },
      }),
    ]);
    const firstVariantByProduct = new Map();
    variants.forEach((v) => {
      if (!firstVariantByProduct.has(v.productId)) firstVariantByProduct.set(v.productId, v.id);
    });
    const batchMap = new Map(existingBatches.map((b) => [batchKey(b.productId, b.batchNumber), b]));

    for (const item of resolvedItems) {
      const targetProduct = item.targetProduct;
      productNames.push(targetProduct.shortName || targetProduct.name);

      const targetVariantId = item.variantId || firstVariantByProduct.get(item.productId);
      const key = batchKey(item.productId, item.batchNumber);
      let batch = batchMap.get(key);

      if (batch) {
        batch = await tx.inventoryBatch.update({
          where: { id: batch.id },
          data: {
            quantity: { increment: item.quantity },
            purchasePrice: item.purchasePrice || batch.purchasePrice,
            sellingPrice: item.sellingPrice || batch.sellingPrice,
            mrp: item.mrp || batch.mrp,
            supplierId: supplier.id,
          },
        });
      } else {
        batch = await tx.inventoryBatch.create({
          data: {
            shopId,
            productId: item.productId,
            variantId: targetVariantId,
            supplierId: supplier.id,
            batchNumber: item.batchNumber,
            quantity: item.quantity,
            purchasePrice: item.purchasePrice,
            sellingPrice: item.sellingPrice || 0,
            mrp: item.mrp || 0,
            mfgDate: item.mfgDate ? new Date(item.mfgDate) : null,
            expiryDate: item.expiryDate ? new Date(item.expiryDate) : null,
          },
        });
      }
      batchMap.set(key, batch);
      createdBatches.push(batch);
    }

    // Log all StockTransactions in one statement
    await tx.stockTransaction.createMany({
      data: resolvedItems.map((item, idx) => ({
        shopId,
        productId: item.productId,
        batchId: createdBatches[idx].id,
        type: 'RESTOCK',
        quantity: item.quantity,
        reason: `Restock ${restockNumber} from ${supplier.name}`,
        userId: userId || null,
      })),
    });

    // Update Supplier suppliedProducts string summary if needed
    const existingSupplied = supplier.suppliedProducts ? supplier.suppliedProducts.split(',').map((s) => s.trim()) : [];
    const updatedSupplied = Array.from(new Set([...existingSupplied, ...productNames])).join(', ');

    await tx.supplier.update({
      where: { id: supplier.id },
      data: { suppliedProducts: updatedSupplied },
    });

    return {
      restockNumber,
      supplier: {
        id: supplier.id,
        name: supplier.name,
        phone: supplier.phone,
      },
      restockDate: restockDate || new Date(),
      totalAmount,
      itemsCount: items.length,
      totalQuantity: items.reduce((s, i) => s + i.quantity, 0),
      batches: createdBatches,
    };
  });

  invalidateDashboardCache(shopId);
  emitShopEvent(shopId, 'restock.created', result);
  logAuditAction({
    userId: userId || null,
    shopId,
    action: 'RESTOCK_CREATE',
    module: 'RESTOCK',
    recordId: result.restockNumber,
    newValue: { totalAmount: result.totalAmount, itemsCount: result.itemsCount },
  });

  const notificationService = require('../notifications/notification.service');
  notificationService.createNotificationFromEvent(shopId, {
    type: 'RESTOCK_COMPLETED',
    title: 'Restock Intake Completed',
    message: `${result.supplier.name} supplied ${result.totalQuantity} units (${result.itemsCount} items).`,
    entityType: 'SUPPLIER',
    entityId: result.supplier.id,
  });

  notificationService.evaluateStockAlerts(shopId, [...new Set(productIds)]);

  return result;
}

async function getAllRestocks(query = {}) {
  const { page, limit, skip } = getPagination(query);
  const where = {};

  if (query.shopId) {
    where.shopId = query.shopId;
  }

  if (query.supplierId) {
    where.supplierId = query.supplierId;
  }

  const [total, batches] = await Promise.all([
    prisma.inventoryBatch.count({ where }),
    prisma.inventoryBatch.findMany({
      where,
      skip,
      take: limit,
      include: {
        supplier: { select: { id: true, name: true, phone: true } },
        product: { select: { id: true, name: true, shortName: true, code: true } },
        variant: { select: { id: true, variantName: true, sku: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  return {
    restocks: batches,
    pagination: getPaginationMeta(total, page, limit),
  };
}

async function getRestockById(id, shopId = null) {
  const where = { id };
  if (shopId) {
    where.shopId = shopId;
  }

  const batch = await prisma.inventoryBatch.findFirst({
    where,
    include: {
      supplier: true,
      product: { select: { id: true, name: true, shortName: true, code: true } },
      variant: { select: { id: true, variantName: true, sku: true } },
      stockTransactions: true,
    },
  });

  if (!batch) {
    const error = new Error('Restock batch record not found in this shop');
    error.statusCode = 404;
    throw error;
  }

  return batch;
}

module.exports = {
  createRestock,
  getAllRestocks,
  getRestockById,
};
