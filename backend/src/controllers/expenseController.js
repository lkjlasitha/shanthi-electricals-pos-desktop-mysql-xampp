const { Expense, ExpenseCategory, Warehouse } = require('../models/associations');
const { asyncHandler, escapeLike } = require('../utils/helpers');
const { Op } = require('../config/db');
const HttpError = require('../utils/httpError');
const { cleanDate, nonNegativeNumber, positiveInteger } = require('../utils/purchasePipeline');

function normalizeExpensePayload(body = {}, { partial = false } = {}) {
  const output = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (!partial || has('title')) {
    const title = String(body.title ?? '').trim();
    if (!title) throw new HttpError(422, 'Expense title is required.');
    if (title.length > 255) throw new HttpError(422, 'Expense title must not exceed 255 characters.');
    output.title = title;
  }
  if (!partial || has('expense_category_id')) {
    output.expense_category_id = positiveInteger(body.expense_category_id, 'Expense category');
  }
  if (!partial || has('warehouse_id')) {
    output.warehouse_id = body.warehouse_id === '' || body.warehouse_id === null || body.warehouse_id === undefined
      ? null
      : positiveInteger(body.warehouse_id, 'Warehouse');
  }
  if (!partial || has('date')) {
    output.date = cleanDate(body.date, 'Expense date', { required: true });
  }
  if (!partial || has('amount')) {
    output.amount = nonNegativeNumber(body.amount, 'Expense amount');
  }
  if (!partial || has('notes')) {
    const notes = String(body.notes ?? '').trim();
    if (notes.length > 2000) throw new HttpError(422, 'Expense notes must not exceed 2000 characters.');
    output.notes = notes || null;
  }
  return output;
}

const list = asyncHandler(async (req, res) => {
  const where = {};
  const fromDate = cleanDate(req.query.from_date, 'From date');
  const toDate = cleanDate(req.query.to_date, 'To date');
  if (fromDate && toDate && fromDate > toDate) throw new HttpError(422, 'From date must not be after to date.');
  if (fromDate && toDate) where.date = { [Op.between]: [fromDate, toDate] };
  else if (fromDate) where.date = { [Op.gte]: fromDate };
  else if (toDate) where.date = { [Op.lte]: toDate };
  if (req.query.warehouse_id) where.warehouse_id = positiveInteger(req.query.warehouse_id, 'Warehouse');
  if (req.query.search) where.title = { [Op.like]: `%${escapeLike(req.query.search)}%` };
  const expenses = await Expense.findAll({ where, include: [ExpenseCategory, Warehouse], order: [['id', 'DESC']] });
  res.json({ data: expenses });
});

const getOne = asyncHandler(async (req, res) => {
  const expense = await Expense.findByPk(req.params.id, { include: [ExpenseCategory, Warehouse] });
  if (!expense) return res.status(404).json({ message: 'Not found' });
  res.json({ data: expense });
});

const create = asyncHandler(async (req, res) => {
  const expense = await Expense.create(normalizeExpensePayload(req.body));
  const full = await Expense.findByPk(expense.id, { include: [ExpenseCategory, Warehouse] });
  res.status(201).json({ data: full });
});

const update = asyncHandler(async (req, res) => {
  const expense = await Expense.findByPk(req.params.id);
  if (!expense) return res.status(404).json({ message: 'Not found' });
  await expense.update(normalizeExpensePayload(req.body, { partial: true }));
  const full = await Expense.findByPk(expense.id, { include: [ExpenseCategory, Warehouse] });
  res.json({ data: full });
});

const remove = asyncHandler(async (req, res) => {
  const expense = await Expense.findByPk(req.params.id);
  if (!expense) return res.status(404).json({ message: 'Not found' });
  await expense.destroy();
  res.json({ message: 'Deleted' });
});

module.exports = { list, getOne, create, update, remove };
