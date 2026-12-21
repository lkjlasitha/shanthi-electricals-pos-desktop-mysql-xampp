const { todayISO, cleanISODate } = require('../utils/date');
const { Op, fn, col } = require('../config/db');
const {
  Sale, SaleItem, Purchase, Product, ManageStock, Warehouse, ProductCategory,
} = require('../models/associations');
const { computePurchaseBalance } = require('../utils/purchasePipeline');
const HttpError = require('../utils/httpError');

function optionalWarehouseId(value) {
  if (value === undefined || value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(422, 'Warehouse filter must be a valid warehouse ID.');
  return id;
}

function dateRange(query = {}) {
  const from = cleanISODate(query.from_date, 'From date') || '1970-01-01';
  const to = cleanISODate(query.to_date, 'To date') || todayISO();
  if (from > to) throw new HttpError(422, 'From date must not be after to date.');
  return { from, to, condition: { [Op.between]: [from, to] } };
}

async function salesReportData(query = {}) {
  const range = dateRange(query);
  const where = { date: range.condition };
  const warehouseId = optionalWarehouseId(query.warehouse_id);
  if (warehouseId) where.warehouse_id = warehouseId;
  const rows = await Sale.findAll({
    where,
    attributes: [
      'date',
      [fn('SUM', col('Sale.grand_total')), 'total_sales'],
      [fn('SUM', col('Sale.returned_amount')), 'total_returns'],
      [fn('SUM', col('Sale.paid_amount')), 'total_paid'],
      [fn('COUNT', col('Sale.id')), 'invoice_count'],
    ],
    group: ['Sale.date'],
    order: [['date', 'ASC']],
    raw: true,
  });
  const data = rows.map((row) => {
    const totalSales = Number(row.total_sales || 0);
    const totalReturns = Number(row.total_returns || 0);
    const totalPaid = Number(row.total_paid || 0);
    return {
      date: row.date,
      invoice_count: Number(row.invoice_count || 0),
      total_sales: totalSales,
      total_returns: totalReturns,
      total_paid: totalPaid,
      balance: Math.max(0, totalSales - totalReturns - totalPaid),
    };
  });
  return {
    key: 'sales', title: 'Sales Report', range,
    columns: [
      { key: 'date', label: 'Date', type: 'date' },
      { key: 'invoice_count', label: 'Invoices', type: 'number' },
      { key: 'total_sales', label: 'Total Sales', type: 'money' },
      { key: 'total_paid', label: 'Paid', type: 'money' },
      { key: 'balance', label: 'Balance', type: 'money' },
    ],
    rows: data,
    totals: {
      invoice_count: data.reduce((sum, row) => sum + row.invoice_count, 0),
      total_sales: data.reduce((sum, row) => sum + row.total_sales, 0),
      total_returns: data.reduce((sum, row) => sum + row.total_returns, 0),
      total_paid: data.reduce((sum, row) => sum + row.total_paid, 0),
      balance: data.reduce((sum, row) => sum + row.balance, 0),
    },
  };
}

async function purchasesReportData(query = {}) {
  const range = dateRange(query);
  const where = { date: range.condition, status: { [Op.ne]: 'cancelled' } };
  const warehouseId = optionalWarehouseId(query.warehouse_id);
  if (warehouseId) where.warehouse_id = warehouseId;
  const purchases = await Purchase.findAll({
    where,
    attributes: ['date', 'grand_total', 'returned_amount', 'paid_amount'],
    order: [['date', 'ASC']],
  });
  const byDate = new Map();
  for (const purchase of purchases) {
    const balance = computePurchaseBalance(purchase);
    if (!byDate.has(purchase.date)) {
      byDate.set(purchase.date, {
        date: purchase.date,
        purchase_count: 0,
        total_purchases: 0,
        total_returns: 0,
        net_purchases: 0,
        total_paid: 0,
        outstanding: 0,
      });
    }
    const bucket = byDate.get(purchase.date);
    bucket.purchase_count += 1;
    bucket.total_purchases += balance.grand_total;
    bucket.total_returns += balance.returned_amount;
    bucket.net_purchases += balance.net_total;
    bucket.total_paid += balance.paid_amount;
    bucket.outstanding += balance.outstanding;
  }
  const data = [...byDate.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return {
    key: 'purchases', title: 'Purchases Report', range,
    columns: [
      { key: 'date', label: 'Date', type: 'date' },
      { key: 'purchase_count', label: 'Purchases', type: 'number' },
      { key: 'total_purchases', label: 'Total Purchases', type: 'money' },
      { key: 'total_returns', label: 'Return Credits', type: 'money' },
      { key: 'net_purchases', label: 'Net Purchases', type: 'money' },
      { key: 'total_paid', label: 'Paid', type: 'money' },
      { key: 'outstanding', label: 'Outstanding', type: 'money' },
    ],
    rows: data,
    totals: {
      purchase_count: data.reduce((sum, row) => sum + row.purchase_count, 0),
      total_purchases: data.reduce((sum, row) => sum + row.total_purchases, 0),
      total_returns: data.reduce((sum, row) => sum + row.total_returns, 0),
      net_purchases: data.reduce((sum, row) => sum + row.net_purchases, 0),
      total_paid: data.reduce((sum, row) => sum + row.total_paid, 0),
      outstanding: data.reduce((sum, row) => sum + row.outstanding, 0),
    },
  };
}

async function productSalesReportData(query = {}) {
  const range = dateRange(query);
  const saleWhere = { date: range.condition };
  const warehouseId = optionalWarehouseId(query.warehouse_id);
  if (warehouseId) saleWhere.warehouse_id = warehouseId;
  const limit = Math.min(Math.max(parseInt(query.limit || '200', 10) || 200, 1), 1000);
  const aggregates = await SaleItem.findAll({
    // Manual one-off bill items are revenue, but are not catalogue products and
    // should not distort the best-selling inventory report.
    where: { product_id: { [Op.ne]: null } },
    include: [{ model: Sale, attributes: [], where: saleWhere, required: true }],
    attributes: [
      'product_id',
      [fn('SUM', col('SaleItem.quantity')), 'total_quantity_sold'],
      [fn('SUM', col('SaleItem.sub_total')), 'total_revenue'],
    ],
    group: ['SaleItem.product_id'],
    order: [[fn('SUM', col('SaleItem.sub_total')), 'DESC']],
    limit,
    raw: true,
  });
  const productIds = aggregates.map((row) => Number(row.product_id)).filter(Boolean);
  const products = productIds.length
    ? await Product.findAll({
      where: { id: productIds },
      attributes: ['id', 'name', 'code'],
      include: [{ model: ProductCategory, attributes: ['id', 'name', 'code'] }],
    })
    : [];
  const productMap = new Map(products.map((product) => [Number(product.id), product.toJSON()]));
  const data = aggregates.map((row) => {
    const product = productMap.get(Number(row.product_id));
    return {
      product_id: Number(row.product_id),
      product: product?.name || `Product #${row.product_id}`,
      code: product?.code || '',
      category: product?.ProductCategory?.name || '',
      total_quantity_sold: Number(row.total_quantity_sold || 0),
      total_revenue: Number(row.total_revenue || 0),
      Product: product || null,
    };
  });
  return {
    key: 'product-sales', title: 'Best-Selling Products Report', range,
    columns: [
      { key: 'product', label: 'Product', type: 'text' },
      { key: 'code', label: 'Code', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
      { key: 'total_quantity_sold', label: 'Quantity Sold', type: 'number' },
      { key: 'total_revenue', label: 'Revenue', type: 'money' },
    ],
    rows: data,
    totals: {
      total_quantity_sold: data.reduce((sum, row) => sum + row.total_quantity_sold, 0),
      total_revenue: data.reduce((sum, row) => sum + row.total_revenue, 0),
    },
  };
}

async function stockReportData(query = {}) {
  const where = {};
  const warehouseId = optionalWarehouseId(query.warehouse_id);
  if (warehouseId) where.warehouse_id = warehouseId;
  const stocks = await ManageStock.findAll({
    where,
    include: [
      { model: Product, attributes: ['id', 'name', 'code', 'product_cost', 'product_price', 'is_active'] },
      Warehouse,
    ],
    order: [[Warehouse, 'name', 'ASC'], [Product, 'name', 'ASC']],
  });
  const data = stocks
    .filter((stock) => stock.Product && stock.Product.is_active !== false)
    .map((stock) => {
      const quantity = Number(stock.quantity || 0);
      const productCost = Number(stock.Product?.product_cost || 0);
      const productPrice = Number(stock.Product?.product_price || 0);
      return {
        warehouse: stock.Warehouse?.name || '',
        product: stock.Product?.name || '',
        code: stock.Product?.code || '',
        quantity,
        cost_value: productCost * quantity,
        retail_value: productPrice * quantity,
      };
    });
  return {
    key: 'stock', title: 'Current Stock Valuation Report', range: null,
    columns: [
      { key: 'warehouse', label: 'Warehouse', type: 'text' },
      { key: 'product', label: 'Product', type: 'text' },
      { key: 'code', label: 'Code', type: 'text' },
      { key: 'quantity', label: 'Quantity', type: 'number' },
      { key: 'cost_value', label: 'Cost Value', type: 'money' },
      { key: 'retail_value', label: 'Retail Value', type: 'money' },
    ],
    rows: data,
    totals: {
      quantity: data.reduce((sum, row) => sum + row.quantity, 0),
      cost_value: data.reduce((sum, row) => sum + row.cost_value, 0),
      retail_value: data.reduce((sum, row) => sum + row.retail_value, 0),
    },
  };
}

async function getReportData(type, query = {}) {
  switch (String(type || '').toLowerCase()) {
    case 'sales': return salesReportData(query);
    case 'purchases': return purchasesReportData(query);
    case 'product-sales':
    case 'top-products': return productSalesReportData(query);
    case 'stock':
    case 'stock-valuation': return stockReportData(query);
    default: throw new HttpError(404, 'Unsupported report type.');
  }
}

module.exports = {
  dateRange,
  salesReportData,
  purchasesReportData,
  productSalesReportData,
  stockReportData,
  getReportData,
};
