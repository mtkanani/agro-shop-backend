const { prisma } = require('../../config/database');
const { getPagination, getPaginationMeta } = require('../../utils/pagination');
const { istDateKey } = require('../../utils/dateRange');
const { invoiceDue } = require('../../utils/invoiceDue');

// Priority mappings
const PRIORITY_MAP = {
  LOW_STOCK: 'MEDIUM',
  OUT_OF_STOCK: 'HIGH',
  OVERDUE_CREDIT: 'HIGH',
  UPCOMING_DUE: 'MEDIUM',
  PAYMENT_RECEIVED: 'LOW',
  RESTOCK_COMPLETED: 'LOW',
  SALES_RETURN_CREATED: 'MEDIUM',
  PURCHASE_RETURN_CREATED: 'MEDIUM',
  EXPIRY_WARNING: 'HIGH',
  EXPIRY_TODAY: 'CRITICAL',
  SYSTEM_ALERT: 'HIGH',
};

// 1. Get Unread Notifications Count
async function getUnreadCount(shopId, userId) {
  const count = await prisma.notification.count({
    where: {
      shopId,
      isRead: false,
    },
  });
  return { count };
}

// 2. Get Paginated Notifications List
async function getNotifications(shopId, userId, query = {}) {
  const where = { shopId };
  if (query.isRead !== undefined && query.isRead !== null && query.isRead !== '') {
    where.isRead = query.isRead === 'true' || query.isRead === true;
  }
  if (query.type) where.type = query.type;
  if (query.priority) where.priority = query.priority;

  const { page, limit, skip } = getPagination(query);

  const [total, notifications] = await Promise.all([
    prisma.notification.count({ where }),
    prisma.notification.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  return {
    notifications,
    pagination: getPaginationMeta(total, page, limit),
  };
}

// 3. Get Single Notification Details
async function getNotificationById(shopId, userId, notificationId) {
  const notification = await prisma.notification.findFirst({
    where: { id: notificationId, shopId },
  });

  if (!notification) {
    const err = new Error('Notification not found');
    err.statusCode = 404;
    throw err;
  }

  return notification;
}

// 4. Mark Single Notification as Read
async function markAsRead(shopId, userId, notificationId) {
  const notification = await prisma.notification.findFirst({
    where: { id: notificationId, shopId },
  });

  if (!notification) {
    const err = new Error('Notification not found');
    err.statusCode = 404;
    throw err;
  }

  return await prisma.notification.update({
    where: { id: notificationId },
    data: { isRead: true, readAt: new Date() },
  });
}

// 5. Mark All Notifications as Read for Shop
async function markAllAsRead(shopId, userId) {
  const result = await prisma.notification.updateMany({
    where: { shopId, isRead: false },
    data: { isRead: true, readAt: new Date() },
  });

  return { updatedCount: result.count };
}

// 6. Delete Notification
async function deleteNotification(shopId, userId, notificationId) {
  const notification = await prisma.notification.findFirst({
    where: { id: notificationId, shopId },
  });

  if (!notification) {
    const err = new Error('Notification not found');
    err.statusCode = 404;
    throw err;
  }

  await prisma.notification.delete({
    where: { id: notificationId },
  });

  return { message: 'Notification deleted successfully' };
}

// 7. Preferences Management
async function getPreferences(shopId, userId) {
  let pref = await prisma.notificationPreference.findUnique({
    where: { userId },
  });

  if (!pref) {
    pref = await prisma.notificationPreference.create({
      data: { shopId, userId },
    });
  }

  return pref;
}

async function updatePreferences(shopId, userId, data) {
  return await prisma.notificationPreference.upsert({
    where: { userId },
    update: data,
    create: { shopId, userId, ...data },
  });
}

// 8. Event Notification Helper
async function createNotificationFromEvent(shopId, payload) {
  try {
    const { type, title, message, entityType, entityId, dedupeKey } = payload;
    const priority = PRIORITY_MAP[type] || 'MEDIUM';

    if (dedupeKey) {
      const existing = await prisma.notification.findUnique({
        where: { shopId_dedupeKey: { shopId, dedupeKey } },
      });
      if (existing) return existing; // Skip duplicate creation
    }

    return await prisma.notification.create({
      data: {
        shopId,
        type,
        priority,
        title,
        message,
        entityType,
        entityId,
        dedupeKey: dedupeKey || null,
      },
    });
  } catch (error) {
    console.error('Non-blocking Notification Creation Error:', error.message);
  }
}

/**
 * Insert many alert notifications in one round-trip. Rows whose (shopId, dedupeKey) already exists are skipped.
 */
async function createAlertNotifications(shopId, alerts) {
  if (!alerts.length) return 0;
  const result = await prisma.notification.createMany({
    data: alerts.map((a) => ({
      shopId,
      type: a.type,
      priority: PRIORITY_MAP[a.type] || 'MEDIUM',
      title: a.title,
      message: a.message,
      entityType: a.entityType,
      entityId: a.entityId,
      dedupeKey: a.dedupeKey || null,
    })),
    skipDuplicates: true,
  });
  return result.count;
}

// 9. Automated Stock Alerts Scanner
async function evaluateStockAlerts(shopId, productIds = null) {
  try {
    const where = { shopId, isActive: true };
    if (Array.isArray(productIds) && productIds.length > 0) {
      where.id = { in: productIds };
    }

    const batchWhere = { shopId, quantity: { gt: 0 } };
    if (where.id) batchWhere.productId = where.id;

    // Stock totals are aggregated in the DB instead of loading every batch row
    const [products, stockSums] = await Promise.all([
      prisma.product.findMany({
        where,
        select: { id: true, name: true, shortName: true, minStock: true },
      }),
      prisma.inventoryBatch.groupBy({
        by: ['productId'],
        where: batchWhere,
        _sum: { quantity: true },
      }),
    ]);

    const stockMap = new Map(stockSums.map((s) => [s.productId, s._sum.quantity || 0]));
    const alerts = [];
    const clearKeys = [];

    for (const p of products) {
      const totalQty = stockMap.get(p.id) || 0;

      if (totalQty <= 0) {
        alerts.push({
          type: 'OUT_OF_STOCK',
          title: 'Product Out of Stock',
          message: `${p.shortName || p.name} is currently out of stock.`,
          entityType: 'PRODUCT',
          entityId: p.id,
          dedupeKey: `OUT_OF_STOCK:${p.id}`,
        });
      } else if (totalQty <= p.minStock) {
        alerts.push({
          type: 'LOW_STOCK',
          title: 'Low Stock Alert',
          message: `${p.shortName || p.name} is running low (Current: ${totalQty}, Min: ${p.minStock}).`,
          entityType: 'PRODUCT',
          entityId: p.id,
          dedupeKey: `LOW_STOCK:${p.id}`,
        });
      } else {
        // Normal stock -> clear previous out of stock / low stock alerts for this product
        clearKeys.push(`LOW_STOCK:${p.id}`, `OUT_OF_STOCK:${p.id}`);
      }
    }

    await Promise.all([
      createAlertNotifications(shopId, alerts),
      clearKeys.length > 0
        ? prisma.notification.deleteMany({ where: { shopId, dedupeKey: { in: clearKeys } } })
        : null,
    ]);
  } catch (error) {
    console.error('Stock Alerts Evaluation Error:', error.message);
  }
}

// 10. Automated Credit Alerts Scanner
async function evaluateCreditAlerts(shopId) {
  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const overdueInvoices = await prisma.invoice.findMany({
      where: {
        shopId,
        paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
        createdAt: { lte: thirtyDaysAgo },
        farmerId: { not: null },
      },
      select: {
        id: true,
        invoiceNumber: true,
        totalAmount: true,
        paidAmount: true,
        returnCredit: true,
        farmer: { select: { id: true, name: true } },
      },
    });

    const alerts = [];
    for (const inv of overdueInvoices) {
      const due = invoiceDue(inv);
      if (due > 0 && inv.farmer) {
        alerts.push({
          type: 'OVERDUE_CREDIT',
          title: 'Farmer Payment Overdue',
          message: `${inv.farmer.name} has ₹${due} overdue on Invoice ${inv.invoiceNumber}.`,
          entityType: 'FARMER',
          entityId: inv.farmer.id,
          dedupeKey: `OVERDUE:${inv.farmer.id}:${inv.id}`,
        });
      }
    }
    await createAlertNotifications(shopId, alerts);
  } catch (error) {
    console.error('Credit Alerts Evaluation Error:', error.message);
  }
}

// 11. Automated Expiry Alerts Scanner
async function evaluateExpiryAlerts(shopId) {
  try {
    const now = new Date();
    const thirtyDaysAhead = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const todayKey = istDateKey(now);

    const expiringBatches = await prisma.inventoryBatch.findMany({
      where: {
        shopId,
        quantity: { gt: 0 },
        expiryDate: { lte: thirtyDaysAhead },
      },
      select: {
        id: true,
        batchNumber: true,
        expiryDate: true,
        product: { select: { name: true, shortName: true } },
      },
    });

    const alerts = [];
    for (const b of expiringBatches) {
      if (!b.expiryDate) continue;
      const isExpiringToday = istDateKey(b.expiryDate) === todayKey;
      const pName = b.product ? (b.product.shortName || b.product.name) : 'Product';

      if (isExpiringToday) {
        alerts.push({
          type: 'EXPIRY_TODAY',
          title: 'Batch Expiring Today',
          message: `Batch ${b.batchNumber} of ${pName} expires today! Do not sell expired stock.`,
          entityType: 'INVENTORY_BATCH',
          entityId: b.id,
          dedupeKey: `EXPIRY_TODAY:${b.id}`,
        });
      } else {
        alerts.push({
          type: 'EXPIRY_WARNING',
          title: 'Batch Expiry Warning',
          message: `Batch ${b.batchNumber} of ${pName} expires on ${istDateKey(b.expiryDate)}.`,
          entityType: 'INVENTORY_BATCH',
          entityId: b.id,
          dedupeKey: `EXPIRY_WARN:${b.id}`,
        });
      }
    }
    await createAlertNotifications(shopId, alerts);
  } catch (error) {
    console.error('Expiry Alerts Evaluation Error:', error.message);
  }
}

// Master Evaluator
async function evaluateAllAlerts(shopId) {
  await Promise.all([
    evaluateStockAlerts(shopId),
    evaluateCreditAlerts(shopId),
    evaluateExpiryAlerts(shopId),
  ]);
  return { message: 'Alerts evaluation completed successfully' };
}

module.exports = {
  getUnreadCount,
  getNotifications,
  getNotificationById,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  getPreferences,
  updatePreferences,
  createNotificationFromEvent,
  evaluateStockAlerts,
  evaluateCreditAlerts,
  evaluateExpiryAlerts,
  evaluateAllAlerts,
};
