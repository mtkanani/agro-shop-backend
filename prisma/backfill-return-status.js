/**
 * One-time fix for bills returned before `returnStatus` / `returnCredit` existed.
 * Those bills had paymentStatus overwritten with FULLY_RETURNED / PARTIALLY_RETURNED.
 * This moves that value into returnStatus, rebuilds returnCredit from the khata entries
 * the returns created, and recomputes paymentStatus from the real due.
 *
 * Safe to run more than once.  Usage: node prisma/backfill-return-status.js [--dry-run]
 */
require('dotenv').config();
const { prisma } = require('../src/config/database');
const { statusForDue } = require('../src/utils/invoiceDue');

async function main() {
  const dryRun = process.argv.includes('--dry-run');

  const invoices = await prisma.invoice.findMany({
    where: { salesReturns: { some: {} } },
    select: {
      id: true,
      invoiceNumber: true,
      totalAmount: true,
      paidAmount: true,
      paymentStatus: true,
      returnStatus: true,
      returnCredit: true,
      items: { select: { quantity: true } },
      salesReturns: { select: { id: true, status: true, items: { select: { quantity: true } } } },
    },
  });

  let changed = 0;
  for (const inv of invoices) {
    const completed = inv.salesReturns.filter((r) => r.status === 'COMPLETED');
    const soldQty = inv.items.reduce((s, i) => s + i.quantity, 0);
    const returnedQty = completed.reduce((s, r) => s + r.items.reduce((a, i) => a + i.quantity, 0), 0);
    const returnStatus = returnedQty <= 0 ? 'NONE' : returnedQty >= soldQty ? 'FULLY_RETURNED' : 'PARTIALLY_RETURNED';

    const credit = completed.length
      ? await prisma.khataTransaction.aggregate({
          where: { referenceType: 'SALES_RETURN', referenceId: { in: completed.map((r) => r.id) } },
          _sum: { amount: true },
        })
      : { _sum: { amount: 0 } };
    const returnCredit = credit._sum.amount || 0;

    const paymentStatus =
      inv.paymentStatus === 'CANCELLED' ? 'CANCELLED' : statusForDue({ ...inv, returnCredit });

    if (inv.returnStatus === returnStatus && inv.returnCredit === returnCredit && inv.paymentStatus === paymentStatus) {
      continue;
    }
    changed += 1;
    console.log(
      `${inv.invoiceNumber}: payment ${inv.paymentStatus} -> ${paymentStatus}, return ${inv.returnStatus} -> ${returnStatus}, credit ${inv.returnCredit} -> ${returnCredit}`
    );
    if (!dryRun) {
      await prisma.invoice.update({ where: { id: inv.id }, data: { returnStatus, returnCredit, paymentStatus } });
    }
  }

  console.log(`${invoices.length} bills with returns checked, ${changed} ${dryRun ? 'would change' : 'updated'}.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
