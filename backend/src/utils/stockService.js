const { ManageStock } = require('../models/associations');

/**
 * Adjusts stock for a product in a warehouse by `delta` (positive to add,
 * negative to deduct) inside the given transaction. Throws if a deduction
 * would push stock below zero, unless allowNegative is true.
 */
async function adjustStock({ productId, warehouseId, delta, transaction, allowNegative = false }) {
  const numericDelta = Number(delta);
  if (!Number.isFinite(numericDelta)) {
    const err = new Error('Stock adjustment quantity must be a finite number.');
    err.status = 422;
    throw err;
  }

  const [stock] = await ManageStock.findOrCreate({
    where: { product_id: productId, warehouse_id: warehouseId },
    defaults: { quantity: 0 },
    transaction,
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
  });

  let newQuantity = Number(stock.quantity) + numericDelta;
  if (!allowNegative && newQuantity < -1e-9) {
    const err = new Error(`Insufficient stock for product ${productId} in warehouse ${warehouseId}`);
    err.status = 422;
    throw err;
  }
  if (!allowNegative && newQuantity < 0) newQuantity = 0;
  stock.quantity = Math.round(newQuantity * 1e6) / 1e6;
  await stock.save(transaction?.session ? { session: transaction.session } : {});
  return stock;
}

module.exports = { adjustStock };
