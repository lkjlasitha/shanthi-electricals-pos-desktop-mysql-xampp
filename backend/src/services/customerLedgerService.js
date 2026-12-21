const { Customer, Sale, CustomerPayment } = require('../models/associations');
const { todayISO } = require('../utils/date');
const HttpError = require('../utils/httpError');

function asNumber(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number : 0;
}

// A customer's total outstanding balance has two sources:
//  1. Unpaid/partially-paid sales (grand_total - paid_amount), which is the
//     normal "buy now, pay later" credit trail.
//  2. Any pre-existing opening_balance (debt that predates the system),
//     reduced by generic account payments recorded against it directly.
// This mirrors how advanced POS/ERP systems separate invoice-level dues from
// a general running account balance.
function computeCustomerDue({ opening_balance, sales_due, account_payments, opening_payments }) {
  const salesDue = asNumber(sales_due);
  const openingPayments = opening_payments ?? account_payments;
  const openingRemaining = Math.max(0, asNumber(opening_balance) - asNumber(openingPayments));
  return {
    sales_due: salesDue,
    opening_balance_due: openingRemaining,
    total_due: salesDue + openingRemaining,
  };
}

// Plans one customer-level receipt against the oldest debt first: historical
// opening balance, then open invoices in date/id order. The controller applies
// this plan inside a locked database transaction. Keeping the calculation pure
// makes overpayment and multi-invoice edge cases easy to test.
function planCustomerPayment({ amount, opening_balance_due, sales = [] }) {
  const paymentAmount = asNumber(amount);
  if (paymentAmount <= 0) throw new HttpError(422, 'Payment amount must be greater than zero.');

  const openingDue = Math.max(0, asNumber(opening_balance_due));
  const invoiceRows = sales.map((sale) => ({
    sale_id: Number(sale.sale_id ?? sale.id),
    due_amount: Math.max(0, asNumber(sale.due_amount ?? (asNumber(sale.grand_total) - asNumber(sale.returned_amount) - asNumber(sale.paid_amount)))),
  })).filter((sale) => sale.sale_id > 0 && sale.due_amount > 0.005);
  const totalDue = openingDue + invoiceRows.reduce((sum, sale) => sum + sale.due_amount, 0);

  if (totalDue <= 0.005) {
    throw new HttpError(422, 'This customer has no outstanding balance to pay.');
  }

  if (paymentAmount - totalDue > 0.005) {
    throw new HttpError(422, `Payment of ${paymentAmount.toFixed(2)} is more than the customer balance of ${totalDue.toFixed(2)}.`);
  }

  const appliedAmount = Math.min(paymentAmount, totalDue);
  let remaining = appliedAmount;
  const openingBalanceAmount = Math.min(openingDue, remaining);
  remaining -= openingBalanceAmount;
  const allocations = [];

  for (const sale of invoiceRows) {
    if (remaining <= 0.005) break;
    const allocationAmount = Math.min(sale.due_amount, remaining);
    allocations.push({ sale_id: sale.sale_id, amount: allocationAmount });
    remaining -= allocationAmount;
  }

  return {
    amount: appliedAmount,
    total_due_before: totalDue,
    opening_balance_amount: openingBalanceAmount,
    invoice_amount: allocations.reduce((sum, allocation) => sum + allocation.amount, 0),
    allocations,
  };
}

// Returns every customer with their aggregated balances. Used for the
// Customers list (badges) and the Accounts Receivable view.
async function listCustomerBalances({ onlyOutstanding = false, warehouseId = null } = {}) {
  const saleWhere = warehouseId ? { warehouse_id: Number(warehouseId) } : undefined;
  const [customers, sales, payments] = await Promise.all([
    Customer.findAll({ order: [['name', 'ASC']] }),
    Sale.findAll({
      ...(saleWhere ? { where: saleWhere } : {}),
      attributes: ['id', 'customer_id', 'grand_total', 'returned_amount', 'paid_amount', 'due_date', 'date'],
    }),
    CustomerPayment.findAll({ attributes: ['id', 'customer_id', 'amount', 'opening_balance_amount', 'paid_on'] }),
  ]);
  const today = todayISO();

  const salesByCustomer = new Map();
  for (const sale of sales) {
    const key = Number(sale.customer_id);
    if (!salesByCustomer.has(key)) salesByCustomer.set(key, []);
    salesByCustomer.get(key).push(sale);
  }

  const paymentsByCustomer = new Map();
  for (const payment of payments) {
    const key = Number(payment.customer_id);
    if (!paymentsByCustomer.has(key)) paymentsByCustomer.set(key, []);
    paymentsByCustomer.get(key).push(payment);
  }

  const withDue = customers.map((customer) => {
    const customerId = Number(customer.id);
    const customerSales = salesByCustomer.get(customerId) || [];
    const customerPayments = paymentsByCustomer.get(customerId) || [];

    let salesDueRaw = 0;
    let totalPurchases = 0;
    let unpaidCount = 0;
    let overdueDue = 0;
    let oldestDueDate = null;
    let lastPurchaseDate = null;

    for (const sale of customerSales) {
      const grandTotal = asNumber(sale.grand_total);
      const returnedAmount = Math.min(grandTotal, asNumber(sale.returned_amount));
      const due = Math.max(0, grandTotal - returnedAmount - asNumber(sale.paid_amount));
      totalPurchases += Math.max(0, grandTotal - returnedAmount);
      if (sale.date && (!lastPurchaseDate || sale.date > lastPurchaseDate)) {
        lastPurchaseDate = sale.date;
      }
      if (due > 0.005) {
        salesDueRaw += due;
        unpaidCount += 1;
        if (sale.due_date) {
          if (sale.due_date < today) overdueDue += due;
          if (!oldestDueDate || sale.due_date < oldestDueDate) oldestDueDate = sale.due_date;
        }
      }
    }

    let accountPayments = 0;
    let openingPayments = 0;
    let lastAccountPaymentDate = null;
    for (const payment of customerPayments) {
      accountPayments += asNumber(payment.amount);
      openingPayments += asNumber(payment.opening_balance_amount ?? payment.amount);
      if (payment.paid_on && (!lastAccountPaymentDate || payment.paid_on > lastAccountPaymentDate)) {
        lastAccountPaymentDate = payment.paid_on;
      }
    }

    const json = customer.toJSON();
    const due = computeCustomerDue({
      opening_balance: json.opening_balance,
      sales_due: salesDueRaw,
      opening_payments: openingPayments,
    });

    return {
      ...json,
      account_payments: accountPayments,
      opening_payments: openingPayments,
      credit_limit: json.credit_limit === null ? null : asNumber(json.credit_limit),
      opening_balance: asNumber(json.opening_balance),
      total_purchases: totalPurchases,
      invoice_count: customerSales.length,
      unpaid_invoice_count: unpaidCount,
      sales_due: due.sales_due,
      opening_balance_due: due.opening_balance_due,
      total_due: due.total_due,
      overdue_due: overdueDue,
      oldest_due_date: oldestDueDate,
      last_purchase_date: lastPurchaseDate,
      last_account_payment_date: lastAccountPaymentDate,
      current_due: Math.max(0, due.total_due - overdueDue),
      over_credit_limit: asNumber(json.credit_limit) > 0 && due.total_due > asNumber(json.credit_limit),
    };
  });

  return onlyOutstanding ? withDue.filter((row) => row.total_due > 0.005) : withDue;
}

function summarizeReceivablesFromBalances(balances = []) {
  let salesDue = 0;
  let openingDue = 0;
  let overdueDue = 0;
  let customersWithOpenSales = 0;
  for (const row of balances) {
    salesDue += asNumber(row.sales_due);
    openingDue += asNumber(row.opening_balance_due);
    overdueDue += asNumber(row.overdue_due);
    if (asNumber(row.sales_due) > 0.005) customersWithOpenSales += 1;
  }
  return {
    outstanding_receivables: salesDue + openingDue,
    outstanding_from_sales: salesDue,
    outstanding_from_opening_balance: openingDue,
    overdue_receivables: overdueDue,
    current_receivables: Math.max(0, salesDue + openingDue - overdueDue),
    customers_with_open_sales: customersWithOpenSales,
  };
}

// Aggregate totals for the dashboard and receivables header.
async function getReceivablesTotals({ warehouseId = null } = {}) {
  const balances = await listCustomerBalances({ warehouseId });
  if (warehouseId) {
    // Opening balances are customer-wide (not warehouse-scoped), so only sales receivables
    // belong to a single warehouse view.
    let salesDue = 0;
    let overdueDue = 0;
    let customersWithOpenSales = 0;
    for (const row of balances) {
      salesDue += asNumber(row.sales_due);
      overdueDue += asNumber(row.overdue_due);
      if (asNumber(row.sales_due) > 0.005) customersWithOpenSales += 1;
    }
    return {
      outstanding_receivables: salesDue,
      outstanding_from_sales: salesDue,
      outstanding_from_opening_balance: 0,
      overdue_receivables: overdueDue,
      current_receivables: Math.max(0, salesDue - overdueDue),
      customers_with_open_sales: customersWithOpenSales,
    };
  }
  return summarizeReceivablesFromBalances(balances);
}

module.exports = {
  computeCustomerDue,
  planCustomerPayment,
  listCustomerBalances,
  summarizeReceivablesFromBalances,
  getReceivablesTotals,
  asNumber,
};
