const { Op } = require('../config/db');
const {
  SaleReturn, SaleReturnItem, Sale, SaleItem, Customer, Warehouse,
  PurchaseReturn, PurchaseReturnItem, Purchase, PurchaseItem, Supplier,
  Product, sequelize,
} = require('../models/associations');
const { asyncHandler, generateReferenceCode } = require('../utils/helpers');
const { adjustStock } = require('../utils/stockService');
const HttpError = require('../utils/httpError');
const { positiveInteger, normalizeRequestedItems, prepareReturnItems } = require('../utils/returnPayload');
const { todayISO, cleanISODate } = require('../utils/date');
const { computePurchaseBalance } = require('../utils/purchasePipeline');

function effectiveOrderFactor(doc, rawItemsTotal) {
  const base = Number(rawItemsTotal || 0);
  if (base <= 0) return 1;
  const orderDiscount = Number(doc?.discount || 0);
  const orderTax = Number(doc?.tax_amount || 0);
  if (Math.abs(orderDiscount) < 0.0001 && Math.abs(orderTax) < 0.0001) return 1;
  return Math.max(0, (base - orderDiscount + orderTax) / base);
}

function aggregateSourceItems(items, valueField) {
  const rows = new Map();
  for (const item of items) {
    const productId = Number(item.product_id);
    const quantity = Number(item.quantity || 0);
    const lineTotal = Number(item.sub_total ?? (Number(item[valueField] || 0) * quantity));
    const current = rows.get(productId) || {
      product_id: productId,
      Product: item.Product,
      document_quantity: 0,
      document_total: 0,
    };
    current.document_quantity += quantity;
    current.document_total += lineTotal;
    rows.set(productId, current);
  }
  return rows;
}

async function returnedQuantities(kind, sourceId, transaction) {
  const saleMode = kind === 'sale';
  const ReturnModel = saleMode ? SaleReturn : PurchaseReturn;
  const ItemModel = saleMode ? SaleReturnItem : PurchaseReturnItem;
  const returnForeignKey = saleMode ? 'sale_return_id' : 'purchase_return_id';
  const sourceForeignKey = saleMode ? 'sale_id' : 'purchase_id';
  const returns = await ReturnModel.findAll({ where: { [sourceForeignKey]: sourceId }, transaction });
  if (!returns.length) return new Map();
  const items = await ItemModel.findAll({ where: { [returnForeignKey]: { [Op.in]: returns.map((row) => row.id) } }, transaction });
  const totals = new Map();
  for (const item of items) totals.set(Number(item.product_id), (totals.get(Number(item.product_id)) || 0) + Number(item.quantity || 0));
  return totals;
}

async function buildSaleReturnable(saleId, transaction) {
  const sale = await Sale.findByPk(saleId, {
    include: [Customer, Warehouse],
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (!sale) throw new HttpError(404, 'Sale invoice not found.');

  const items = await SaleItem.findAll({
    // Manual bill items do not represent inventory and therefore are excluded
    // from stock returns. They remain visible on the original invoice.
    where: { sale_id: sale.id, product_id: { [Op.ne]: null } },
    include: [Product],
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (!items.length) throw new HttpError(422, 'This sale has no stocked items that can be returned.');
  const source = aggregateSourceItems(items, 'product_price');
  const allSaleItems = await SaleItem.findAll({ where: { sale_id: sale.id }, attributes: ['sub_total'], transaction });
  const totalItemsSubTotal = allSaleItems.reduce((sum, row) => sum + Number(row.sub_total || 0), 0);
  const orderFactor = effectiveOrderFactor(sale, totalItemsSubTotal);
  const alreadyReturned = await returnedQuantities('sale', sale.id, transaction);

  const returnableItems = [...source.values()].map((item) => {
    const returned = alreadyReturned.get(item.product_id) || 0;
    const returnable = Math.max(0, item.document_quantity - returned);
    const rawUnitPrice = item.document_quantity > 0 ? item.document_total / item.document_quantity : 0;
    const unitPrice = rawUnitPrice * orderFactor;
    return {
      product_id: item.product_id,
      product_name: item.Product?.name || `Product ${item.product_id}`,
      product_code: item.Product?.code || '',
      document_quantity: item.document_quantity,
      returned_quantity: returned,
      returnable_quantity: returnable,
      unit_price: unitPrice,
    };
  });

  return { source: sale, items: returnableItems };
}

async function buildPurchaseReturnable(purchaseId, transaction) {
  const purchase = await Purchase.findByPk(purchaseId, {
    include: [Supplier, Warehouse],
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (!purchase) throw new HttpError(404, 'Purchase document not found.');
  if (!['partially_received', 'received'].includes(purchase.status)) {
    throw new HttpError(422, 'Only goods that have been received can be returned to a supplier.');
  }

  const items = await PurchaseItem.findAll({
    where: { purchase_id: purchase.id },
    include: [Product],
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (!items.length) throw new HttpError(422, 'This purchase has no line items that can be returned.');
  // Return eligibility follows actual receipts, not the original ordered
  // quantity. This prevents a partially-delivered bill from returning stock
  // that never entered the warehouse.
  const receivedItems = items
    .filter((item) => Number(item.received_quantity || 0) > 0)
    .map((item) => {
      const ordered = Number(item.quantity || 0);
      const received = Number(item.received_quantity || 0);
      const unitCost = ordered > 0 ? Number(item.sub_total || 0) / ordered : Number(item.product_cost || 0);
      return {
        product_id: item.product_id,
        quantity: received,
        sub_total: unitCost * received,
        product_cost: unitCost,
        Product: item.Product,
      };
    });
  if (!receivedItems.length) throw new HttpError(422, 'This purchase has no received stock that can be returned.');
  const source = aggregateSourceItems(receivedItems, 'product_cost');
  const totalPurchaseItemsSubTotal = items.reduce((sum, row) => sum + Number(row.sub_total || 0), 0);
  const orderFactor = effectiveOrderFactor(purchase, totalPurchaseItemsSubTotal);
  const alreadyReturned = await returnedQuantities('purchase', purchase.id, transaction);

  const returnableItems = [...source.values()].map((item) => {
    const returned = alreadyReturned.get(item.product_id) || 0;
    const returnable = Math.max(0, item.document_quantity - returned);
    const rawUnitCost = item.document_quantity > 0 ? item.document_total / item.document_quantity : 0;
    const unitCost = rawUnitCost * orderFactor;
    return {
      product_id: item.product_id,
      product_name: item.Product?.name || `Product ${item.product_id}`,
      product_code: item.Product?.code || '',
      document_quantity: item.document_quantity,
      returned_quantity: returned,
      returnable_quantity: returnable,
      unit_cost: unitCost,
    };
  });

  return { source: purchase, items: returnableItems };
}


/* ---------------- Sale Returns (customer brings item back) ---------------- */

const saleReturnInclude = [Customer, Warehouse, Sale, { model: SaleReturnItem, as: 'items', include: [Product] }];

const listSaleReturns = asyncHandler(async (req, res) => {
  const where = req.query.warehouse_id ? { warehouse_id: positiveInteger(req.query.warehouse_id, 'Warehouse') } : {};
  const returns = await SaleReturn.findAll({ where, include: saleReturnInclude, order: [['id', 'DESC']] });
  res.json({ data: returns });
});

const saleReturnable = asyncHandler(async (req, res) => {
  const saleId = positiveInteger(req.params.saleId, 'Sale');
  const data = await buildSaleReturnable(saleId);
  res.json({ data });
});

const createSaleReturn = asyncHandler(async (req, res) => {
  const saleId = positiveInteger(req.body?.sale_id, 'Sale');
  const requested = normalizeRequestedItems(req.body?.items);
  const returnDate = cleanISODate(req.body?.date || todayISO(), 'Return date', { required: true });

  const result = await sequelize.transaction(async (transaction) => {
    const returnable = await buildSaleReturnable(saleId, transaction);
    const preparedItems = prepareReturnItems(requested, returnable.items, 'unit_price');

    const grandTotal = preparedItems.reduce((sum, item) => sum + item.sub_total, 0);
    const saleReturn = await SaleReturn.create({
      sale_id: returnable.source.id,
      date: returnDate,
      customer_id: returnable.source.customer_id,
      warehouse_id: returnable.source.warehouse_id,
      grand_total: grandTotal,
      notes: String(req.body?.notes || '').trim() || null,
      reference_code: generateReferenceCode('SRT'),
    }, { transaction });

    for (const item of preparedItems) {
      await SaleReturnItem.create({
        sale_return_id: saleReturn.id,
        product_id: item.product_id,
        quantity: item.quantity,
        sold_quantity: item.document_quantity,
        unit_price: item.unit_price,
        sub_total: item.sub_total,
      }, { transaction });

      await adjustStock({
        productId: item.product_id,
        warehouseId: returnable.source.warehouse_id,
        delta: item.quantity,
        transaction,
      });
    }

    // Credit the return against the sale invoice so customer receivables and
    // invoice payment status stay accurate when returned goods reduce balance due.
    const sale = returnable.source;
    const remainingSaleValue = Math.max(0, Number(sale.grand_total || 0) - Number(sale.returned_amount || 0));
    sale.returned_amount = Number(sale.returned_amount || 0) + Math.min(grandTotal, remainingSaleValue);
    const netSaleTotal = Math.max(0, Number(sale.grand_total || 0) - Number(sale.returned_amount || 0));
    const paidAmount = Number(sale.paid_amount || 0);
    sale.payment_status = paidAmount >= netSaleTotal - 0.005 ? 'paid' : paidAmount > 0 ? 'partial' : 'unpaid';
    await sale.save({ session: transaction.session });

    return saleReturn;
  });

  const full = await SaleReturn.findByPk(result.id, { include: saleReturnInclude });
  res.status(201).json({ data: full, message: 'Sale return created, stock restored, and invoice balance updated.' });
});

/* ---------------- Purchase Returns (shop sends stock back to supplier) ---------------- */

const purchaseReturnInclude = [Supplier, Warehouse, Purchase, { model: PurchaseReturnItem, as: 'items', include: [Product] }];

const listPurchaseReturns = asyncHandler(async (req, res) => {
  const where = req.query.warehouse_id ? { warehouse_id: positiveInteger(req.query.warehouse_id, 'Warehouse') } : {};
  const returns = await PurchaseReturn.findAll({ where, include: purchaseReturnInclude, order: [['id', 'DESC']] });
  res.json({ data: returns });
});

const purchaseReturnable = asyncHandler(async (req, res) => {
  const purchaseId = positiveInteger(req.params.purchaseId, 'Purchase');
  const data = await buildPurchaseReturnable(purchaseId);
  res.json({ data });
});

const createPurchaseReturn = asyncHandler(async (req, res) => {
  const purchaseId = positiveInteger(req.body?.purchase_id, 'Purchase');
  const requested = normalizeRequestedItems(req.body?.items);
  const returnDate = cleanISODate(req.body?.date || todayISO(), 'Return date', { required: true });

  const result = await sequelize.transaction(async (transaction) => {
    const returnable = await buildPurchaseReturnable(purchaseId, transaction);
    const preparedItems = prepareReturnItems(requested, returnable.items, 'unit_cost');

    const grandTotal = preparedItems.reduce((sum, item) => sum + item.sub_total, 0);
    const purchaseReturn = await PurchaseReturn.create({
      purchase_id: returnable.source.id,
      date: returnDate,
      supplier_id: returnable.source.supplier_id,
      warehouse_id: returnable.source.warehouse_id,
      grand_total: grandTotal,
      notes: String(req.body?.notes || '').trim() || null,
      reference_code: generateReferenceCode('PRT'),
    }, { transaction });

    for (const item of preparedItems) {
      // adjustStock validates that the warehouse still contains enough stock.
      await adjustStock({
        productId: item.product_id,
        warehouseId: returnable.source.warehouse_id,
        delta: -item.quantity,
        transaction,
      });

      await PurchaseReturnItem.create({
        purchase_return_id: purchaseReturn.id,
        product_id: item.product_id,
        quantity: item.quantity,
        unit_cost: item.unit_cost,
        sub_total: item.sub_total,
      }, { transaction });
    }

    // A supplier return is also a credit against the bill. Keep the gross bill
    // immutable for audit, but reduce what is still payable and surface any
    // overpayment as supplier credit instead of asking for more money.
    const purchase = returnable.source;
    const remainingBillValue = Math.max(0, Number(purchase.grand_total || 0) - Number(purchase.returned_amount || 0));
    purchase.returned_amount = Number(purchase.returned_amount || 0) + Math.min(grandTotal, remainingBillValue);
    purchase.payment_status = computePurchaseBalance(purchase).payment_status;
    await purchase.save({ session: transaction.session });

    return purchaseReturn;
  });

  const full = await PurchaseReturn.findByPk(result.id, { include: purchaseReturnInclude });
  res.status(201).json({ data: full, message: 'Purchase return created, stock deducted, and supplier bill credit applied.' });
});

module.exports = {
  listSaleReturns,
  saleReturnable,
  createSaleReturn,
  listPurchaseReturns,
  purchaseReturnable,
  createPurchaseReturn,
  buildSaleReturnable,
  buildPurchaseReturnable,
  normalizeRequestedItems,
};
