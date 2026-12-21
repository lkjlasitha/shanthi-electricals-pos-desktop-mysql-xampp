const { Op } = require('../config/db');
const {
  Quotation, QuotationItem, Hold, HoldItem, Customer, Warehouse, Product, Unit,
  Sale, SaleItem, SalesPayment, POSRegister, sequelize,
} = require('../models/associations');
const { asyncHandler, generateReferenceCode } = require('../utils/helpers');
const { adjustStock } = require('../utils/stockService');
const { todayISO, cleanISODate } = require('../utils/date');
const { positiveInteger } = require('../utils/purchasePipeline');
const HttpError = require('../utils/httpError');
const {
  computeSaleLine,
  nonNegativeNumber,
  applyProductFinancialSnapshot,
} = require('../utils/saleLine');
const { computeInitialPayment, resolveDueDate } = require('../utils/payment');

/* ---------------- Quotations ---------------- */

const quotationInclude = [
  Customer,
  Warehouse,
  {
    model: QuotationItem,
    as: 'items',
    include: [
      { model: Product, include: [{ model: Unit, as: 'stockUnit' }, { model: Unit, as: 'saleUnit' }] },
      { model: Unit, as: 'saleUnitRef' },
    ],
  },
];

const listQuotations = asyncHandler(async (req, res) => {
  await Quotation.update(
    { status: 'expired' },
    { where: { status: 'sent', valid_until: { [Op.lt]: todayISO() } } }
  );
  const where = {};
  if (req.query.customer_id) where.customer_id = positiveInteger(req.query.customer_id, 'Customer');
  if (req.query.warehouse_id) where.warehouse_id = positiveInteger(req.query.warehouse_id, 'Warehouse');
  if (req.query.status) where.status = req.query.status;
  const quotations = await Quotation.findAll({ where, include: quotationInclude, order: [['id', 'DESC']] });
  res.json({ data: quotations });
});

const getQuotation = asyncHandler(async (req, res) => {
  const quotationId = positiveInteger(req.params.id, 'Quotation');
  await Quotation.update(
    { status: 'expired' },
    { where: { id: quotationId, status: 'sent', valid_until: { [Op.lt]: todayISO() } } }
  );
  const quotation = await Quotation.findByPk(quotationId, { include: quotationInclude });
  if (!quotation) return res.status(404).json({ message: 'Quotation not found' });
  res.json({ data: quotation });
});

// Builds and validates quotation line items using the same trusted-server
// computation as POS sales, so a quotation can never be saved with NaN
// totals, an over-100% discount, or a discount that exceeds the line total.
// It also snapshots the product's current cost/standard price so the shop
// owner can see quoted profit even if the catalogue changes later.
async function buildQuotationLines(items, transaction) {
  if (!Array.isArray(items) || !items.length) {
    throw new HttpError(400, 'Add at least one item to the quotation.');
  }

  const computedItems = items.map((item, index) => computeSaleLine(item, index, { allowManual: false }));
  const productIds = [...new Set(computedItems.map((item) => item.product_id).filter(Boolean))];

  const products = productIds.length
    ? await Product.findAll({ where: { id: { [Op.in]: productIds }, is_active: true }, transaction })
    : [];

  if (products.length !== productIds.length) {
    throw new HttpError(422, 'One or more selected products no longer exists or is inactive. Refresh and try again.');
  }

  const productsById = new Map(products.map((product) => [Number(product.id), product]));
  let subTotal = 0;

  for (const item of computedItems) {
    const product = productsById.get(Number(item.product_id));
    item.item_name = product.name;
    item.item_code = product.code || null;
    Object.assign(item, applyProductFinancialSnapshot(item, product));
    subTotal += item.sub_total;
  }

  return { computedItems, subTotal };
}

async function validateQuotationParties(customerId, warehouseId, transaction) {
  const customer = await Customer.findByPk(customerId, { transaction });
  if (!customer || customer.is_active === false) throw new HttpError(422, 'Select an active customer for this quotation.');
  const warehouse = await Warehouse.findByPk(warehouseId, { transaction });
  if (!warehouse) throw new HttpError(422, 'The selected warehouse no longer exists.');
  return { customer, warehouse };
}

function computeOrderTotals(body, subTotal) {
  const discount = nonNegativeNumber(body.discount || 0, 'Discount');
  const shipping = nonNegativeNumber(body.shipping || 0, 'Shipping');
  const taxRate = nonNegativeNumber(body.tax_rate || 0, 'Tax rate');
  if (discount > subTotal) throw new HttpError(422, 'Discount cannot exceed the items subtotal.');
  const taxAmount = ((subTotal - discount) * taxRate) / 100;
  const grandTotal = subTotal - discount + shipping + taxAmount;
  return { discount, shipping, taxRate, taxAmount, grandTotal };
}

const createQuotation = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const customerId = positiveInteger(body.customer_id, 'Customer');
  const warehouseId = positiveInteger(body.warehouse_id, 'Warehouse');
  const quotationDate = cleanISODate(body.date || todayISO(), 'Quotation date', { required: true });
  const validUntil = cleanISODate(body.valid_until, 'Valid until date');
  if (validUntil && validUntil < quotationDate) {
    throw new HttpError(422, 'Valid until date cannot be earlier than the quotation date.');
  }

  const result = await sequelize.transaction(async (t) => {
    await validateQuotationParties(customerId, warehouseId, t);
    const { computedItems, subTotal } = await buildQuotationLines(body.items, t);
    const { discount, shipping, taxRate, taxAmount, grandTotal } = computeOrderTotals(body, subTotal);

    const quotation = await Quotation.create({
      date: quotationDate,
      customer_id: customerId,
      warehouse_id: warehouseId,
      valid_until: validUntil,
      tax_rate: taxRate,
      tax_amount: taxAmount,
      discount,
      shipping,
      grand_total: grandTotal,
      note: body.note || null,
      reference_code: generateReferenceCode('QUO'),
      status: 'sent',
      created_by: req.user ? req.user.id : null,
    }, { transaction: t });

    for (const item of computedItems) {
      await QuotationItem.create({ ...item, quotation_id: quotation.id }, { transaction: t });
    }
    return quotation;
  });

  const full = await Quotation.findByPk(result.id, { include: quotationInclude });
  res.status(201).json({ data: full });
});

// Replaces a quotation's items/pricing while it is still open (not yet
// converted or cancelled) — lets the shop person revise prices/discounts
// from the full-page quotation builder without creating a duplicate record.
const updateQuotation = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await sequelize.transaction(async (t) => {
    const existing = await Quotation.findByPk(req.params.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!existing) throw new HttpError(404, 'Quotation not found');
    if (existing.status !== 'sent') {
      throw new HttpError(409, 'Only an open quotation can be edited. Reopen an expired quotation first if you need to revise it.');
    }
    const customerId = body.customer_id !== undefined ? positiveInteger(body.customer_id, 'Customer') : existing.customer_id;
    const warehouseId = body.warehouse_id !== undefined ? positiveInteger(body.warehouse_id, 'Warehouse') : existing.warehouse_id;
    const quotationDate = body.date ? cleanISODate(body.date, 'Quotation date', { required: true }) : existing.date;
    const validUntil = body.valid_until !== undefined ? cleanISODate(body.valid_until, 'Valid until date') : existing.valid_until;
    if (validUntil && validUntil < quotationDate) {
      throw new HttpError(422, 'Valid until date cannot be earlier than the quotation date.');
    }

    await validateQuotationParties(customerId, warehouseId, t);
    const { computedItems, subTotal } = await buildQuotationLines(body.items, t);
    const { discount, shipping, taxRate, taxAmount, grandTotal } = computeOrderTotals(body, subTotal);

    await existing.update({
      date: quotationDate,
      customer_id: customerId,
      warehouse_id: warehouseId,
      valid_until: validUntil,
      tax_rate: taxRate,
      tax_amount: taxAmount,
      discount,
      shipping,
      grand_total: grandTotal,
      note: body.note || null,
      status: body.status && ['sent', 'expired', 'cancelled'].includes(body.status) ? body.status : existing.status,
    }, { transaction: t });

    await QuotationItem.destroy({ where: { quotation_id: existing.id }, transaction: t });
    for (const item of computedItems) {
      await QuotationItem.create({ ...item, quotation_id: existing.id }, { transaction: t });
    }
    return existing;
  });

  const full = await Quotation.findByPk(result.id, { include: quotationInclude });
  res.json({ data: full });
});

// Turns an open quotation directly into a real sale/invoice: recomputes
// current product cost for an accurate profit snapshot, deducts stock, and
// records payment exactly like a normal POS checkout.
const convertQuotationToSale = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await sequelize.transaction(async (t) => {
    // Lock the quotation before checking status so two cashiers cannot convert
    // the same quote into two invoices at the same moment.
    const quotation = await Quotation.findByPk(req.params.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!quotation) throw new HttpError(404, 'Quotation not found');
    if (quotation.status !== 'sent') {
      throw new HttpError(409, quotation.status === 'converted'
        ? 'This quotation has already been converted to a sale.'
        : 'Only an open quotation can be converted to a sale.');
    }
    if (quotation.valid_until && quotation.valid_until < todayISO()) {
      throw new HttpError(409, 'This quotation has expired. Reopen it after confirming the prices before conversion.');
    }

    const quotationItems = await QuotationItem.findAll({
      where: { quotation_id: quotation.id }, transaction: t, lock: t.LOCK.UPDATE,
    });
    if (!quotationItems.length) throw new HttpError(422, 'This quotation has no items to convert.');

    const customer = await Customer.findByPk(quotation.customer_id, { transaction: t, lock: t.LOCK.SHARE });
    if (!customer || customer.is_active === false) {
      throw new HttpError(422, 'The quotation customer no longer exists or is inactive.');
    }

    const productIds = [...new Set(quotationItems.map((item) => item.product_id).filter(Boolean))];
    const products = await Product.findAll({
      where: { id: { [Op.in]: productIds }, is_active: true },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (products.length !== productIds.length) {
      throw new HttpError(422, 'One or more quoted products no longer exists or is inactive. Edit the quotation and try again.');
    }
    const productsById = new Map(products.map((product) => [Number(product.id), product]));

    let subTotal = 0;
    const computedItems = quotationItems.map((quotationItem, index) => {
      const product = productsById.get(Number(quotationItem.product_id));
      const line = computeSaleLine({
        product_id: quotationItem.product_id,
        quantity: quotationItem.quantity,
        product_price: quotationItem.product_price,
        discount_type: quotationItem.discount_type || 'none',
        discount_value: quotationItem.discount_value || 0,
        tax_type: quotationItem.tax_type || 'none',
        tax_value: quotationItem.tax_value || 0,
        sale_unit_id: quotationItem.sale_unit_id || null,
        unit_quantity: quotationItem.unit_quantity,
      }, index);
      line.item_name = product.name;
      line.item_code = product.code || null;
      line.is_manual = false;
      Object.assign(line, applyProductFinancialSnapshot(line, product));
      subTotal += line.sub_total;
      return line;
    });

    const discount = nonNegativeNumber(quotation.discount || 0, 'Discount');
    const shipping = nonNegativeNumber(quotation.shipping || 0, 'Shipping');
    const taxRate = nonNegativeNumber(quotation.tax_rate || 0, 'Tax rate');
    const cappedDiscount = Math.min(discount, subTotal);
    const orderTaxAmount = ((subTotal - cappedDiscount) * taxRate) / 100;
    const grandTotal = subTotal - cappedDiscount + shipping + orderTaxAmount;
    const payment = computeInitialPayment({
      grand_total: grandTotal,
      paid_amount: body.paid_amount,
      received_amount: body.received_amount,
      payment_type: body.payment_type,
    });
    const saleDate = todayISO();
    const dueDate = resolveDueDate({
      sale_date: saleDate,
      due_date: body.due_date,
      payment_status: payment.payment_status,
      payment_terms_days: customer.payment_terms_days,
    });
    const activeRegister = req.user ? await POSRegister.findOne({
      where: { user_id: req.user.id, warehouse_id: quotation.warehouse_id, status: 'open' }, transaction: t,
    }) : null;

    const sale = await Sale.create({
      date: saleDate,
      customer_id: quotation.customer_id,
      warehouse_id: quotation.warehouse_id,
      pos_register_id: activeRegister?.id || null,
      tax_rate: taxRate,
      tax_amount: orderTaxAmount,
      discount: cappedDiscount,
      shipping,
      grand_total: grandTotal,
      received_amount: payment.received_amount,
      paid_amount: payment.paid_amount,
      payment_type: payment.payment_type,
      payment_status: payment.payment_status,
      due_date: dueDate,
      note: `Converted from quotation ${quotation.reference_code}.${quotation.note ? ` ${quotation.note}` : ''}`,
      reference_code: generateReferenceCode('INV'),
      created_by: req.user ? req.user.id : null,
    }, { transaction: t });

    for (const item of computedItems) {
      await SaleItem.create({ ...item, sale_id: sale.id }, { transaction: t });
      await adjustStock({
        productId: item.product_id,
        warehouseId: quotation.warehouse_id,
        delta: -item.quantity,
        transaction: t,
      });
    }

    if (payment.paid_amount > 0) {
      await SalesPayment.create({
        sale_id: sale.id,
        pos_register_id: activeRegister?.id || null,
        amount: payment.paid_amount,
        paying_method: payment.payment_type,
        received_amount: payment.received_amount,
        paid_on: saleDate,
      }, { transaction: t });
    }

    quotation.status = 'converted';
    quotation.converted_sale_id = sale.id;
    await quotation.save({ session: t.session });

    return sale;
  });

  const full = await Sale.findByPk(result.id, {
    include: [
      Customer,
      Warehouse,
      {
        model: SaleItem,
        as: 'items',
        include: [
          { model: Product, include: [{ model: Unit, as: 'stockUnit' }, { model: Unit, as: 'saleUnit' }] },
          { model: Unit, as: 'saleUnitRef' },
        ],
      },
      { model: SalesPayment, as: 'payments' },
    ],
  });
  res.status(201).json({ data: full });
});

// Marks a quotation as cancelled/expired without deleting its history.
const setQuotationStatus = asyncHandler(async (req, res) => {
  const status = req.body?.status;
  if (!['sent', 'expired', 'cancelled'].includes(status)) {
    throw new HttpError(422, 'Status must be one of: sent, expired, cancelled.');
  }
  const requestedValidUntil = req.body?.valid_until !== undefined
    ? cleanISODate(req.body.valid_until, 'Valid until date')
    : undefined;

  const updated = await sequelize.transaction(async (transaction) => {
    const quotation = await Quotation.findByPk(req.params.id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!quotation) throw new HttpError(404, 'Quotation not found');
    if (quotation.status === 'converted') throw new HttpError(409, 'A converted quotation cannot change status.');
    if (quotation.status === 'cancelled') throw new HttpError(409, 'A cancelled quotation is final and cannot be reopened.');
    if (status === 'sent' && quotation.status !== 'expired') {
      throw new HttpError(422, 'Only an expired quotation can be reopened.');
    }

    quotation.status = status;
    if (status === 'sent') {
      const today = todayISO();
      if (requestedValidUntil !== undefined) {
        if (requestedValidUntil && requestedValidUntil < today) {
          throw new HttpError(422, 'New valid-until date cannot be in the past.');
        }
        quotation.valid_until = requestedValidUntil;
      } else if (quotation.valid_until && quotation.valid_until < today) {
        // Clear past valid_until when reopening so it does not immediately auto-expire again.
        quotation.valid_until = null;
      }
    }
    await quotation.save({ session: transaction.session });
    return quotation;
  });

  res.json({ data: updated });
});

/* ---------------- Holds (park a cart mid-sale, e.g. customer stepped out) ---------------- */

const holdInclude = [
  Warehouse,
  Customer,
  {
    model: HoldItem,
    as: 'items',
    include: [
      { model: Product, include: [{ model: Unit, as: 'stockUnit' }, { model: Unit, as: 'saleUnit' }] },
    ],
  },
];

const listHolds = asyncHandler(async (req, res) => {
  const where = {};
  if (req.query.warehouse_id) where.warehouse_id = positiveInteger(req.query.warehouse_id, 'Warehouse');
  const holds = await Hold.findAll({ where, include: holdInclude, order: [['id', 'DESC']] });
  res.json({ data: holds });
});

const createHold = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const warehouseId = positiveInteger(body.warehouse_id, 'Warehouse');
  const customerId = body.customer_id ? positiveInteger(body.customer_id, 'Customer') : null;
  if (!Array.isArray(body.items) || !body.items.length) throw new HttpError(400, 'Nothing to hold.');

  for (const [index, item] of body.items.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(422, `Held item ${index + 1} must be a valid item.`);
    }
    const quantity = Number(item.quantity);
    const price = Number(item.price);
    positiveInteger(item.product_id, `Held item ${index + 1} product`);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new HttpError(422, `Held item ${index + 1} needs a quantity greater than zero.`);
    if (!Number.isFinite(price) || price < 0) throw new HttpError(422, `Held item ${index + 1} needs a valid price.`);
  }

  const result = await sequelize.transaction(async (t) => {
    const hold = await Hold.create({
      warehouse_id: warehouseId,
      customer_id: customerId,
      note: body.note || null,
      reference_code: generateReferenceCode('HLD'),
      created_by: req.user ? req.user.id : null,
    }, { transaction: t });

    for (const item of body.items) {
      await HoldItem.create({ hold_id: hold.id, product_id: Number(item.product_id), quantity: Number(item.quantity), price: Number(item.price) }, { transaction: t });
    }
    return hold;
  });

  const full = await Hold.findByPk(result.id, { include: holdInclude });
  res.status(201).json({ data: full });
});

const deleteHold = asyncHandler(async (req, res) => {
  const hold = await Hold.findByPk(req.params.id);
  if (!hold) return res.status(404).json({ message: 'Not found' });
  const role = req.user?.Role;
  const isSupervisor = role?.name === 'admin' || role?.name === 'manager';
  if (!isSupervisor && hold.created_by && Number(hold.created_by) !== Number(req.user?.id)) {
    throw new HttpError(403, 'You can only remove your own held cart.');
  }
  await hold.destroy(); // cart resumed on the POS screen and turned into a real sale by the frontend
  res.json({ message: 'Hold resumed/removed' });
});

module.exports = {
  listQuotations,
  getQuotation,
  createQuotation,
  updateQuotation,
  convertQuotationToSale,
  setQuotationStatus,
  listHolds,
  createHold,
  deleteHold,
  // exported for unit testing only
  computeOrderTotals,
};
