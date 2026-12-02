/**
 * Due on an invoice = total - cash paid - credit given by sales returns.
 * Works on a single invoice row or on an aggregate `_sum` object.
 */
const invoiceDue = (inv) =>
  Math.max(0, (inv?.totalAmount || 0) - (inv?.paidAmount || 0) - (inv?.returnCredit || 0));

/** Payment status that matches the due after cash payments and return credits. */
const statusForDue = (inv) => {
  if (invoiceDue(inv) <= 0.0001) return 'PAID';
  return (inv.paidAmount || 0) + (inv.returnCredit || 0) > 0 ? 'PARTIAL' : 'UNPAID';
};

module.exports = { invoiceDue, statusForDue };
