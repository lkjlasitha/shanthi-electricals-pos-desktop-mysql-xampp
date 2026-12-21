const sequelize = require('../config/db');
const {
  POSRegister, SalesPayment, CustomerPayment, User, Warehouse,
} = require('../models/associations');
const { asyncHandler } = require('../utils/helpers');
const HttpError = require('../utils/httpError');
const { nonNegativeNumber, positiveInteger } = require('../utils/purchasePipeline');

const openRegister = asyncHandler(async (req, res) => {
  const warehouseId = positiveInteger(req.body?.warehouse_id, 'Warehouse');
  const openingBalance = nonNegativeNumber(req.body?.opening_balance ?? 0, 'Opening balance');

  const result = await sequelize.transaction(async (transaction) => {
    const existing = await POSRegister.findOne({
      where: { user_id: req.user.id, status: 'open' },
      transaction,
    });
    if (existing) return { alreadyOpen: true, register: existing };

    const register = await POSRegister.create({
      user_id: req.user.id,
      warehouse_id: warehouseId,
      opening_balance: openingBalance,
      status: 'open',
      opened_at: new Date(),
    }, { transaction });
    return { alreadyOpen: false, register };
  });

  if (result.alreadyOpen) {
    return res.status(400).json({ message: 'You already have an open register', data: result.register });
  }
  res.status(201).json({ data: result.register });
});

const closeRegister = asyncHandler(async (req, res) => {
  const closingBalanceInput = req.body?.closing_balance != null && req.body.closing_balance !== ''
    ? nonNegativeNumber(req.body.closing_balance, 'Closing balance')
    : null;

  const updated = await sequelize.transaction(async (transaction) => {
    const register = await POSRegister.findByPk(req.params.id, { transaction });
    if (!register) throw new HttpError(404, 'Not found');
    if (register.status === 'closed') throw new HttpError(400, 'Register already closed');

    const role = req.user?.Role;
    const canManageAllRegisters = role?.name === 'admin'
      || (Array.isArray(role?.permissions) && role.permissions.includes('registers.view'));
    if (!canManageAllRegisters && Number(register.user_id) !== Number(req.user?.id)) {
      throw new HttpError(403, 'You can only close your own cash register.');
    }

    const cashSalePayments = await SalesPayment.sum('amount', {
      where: { pos_register_id: register.id, paying_method: 'cash' },
      transaction,
    });
    // Invoice portions of customer-level receipts also exist in sales_payments.
    // Add only the opening-balance portion (with fallback for legacy rows where opening_balance_amount is null).
    const customerCashPayments = await CustomerPayment.findAll({
      where: { pos_register_id: register.id, paying_method: 'cash' },
      attributes: ['amount', 'opening_balance_amount'],
      transaction,
    });
    const cashOpeningBalancePayments = customerCashPayments.reduce(
      (sum, row) => sum + Number(row.opening_balance_amount ?? row.amount ?? 0),
      0
    );
    const cashReceived = Number(cashSalePayments || 0) + cashOpeningBalancePayments;

    register.status = 'closed';
    register.closed_at = new Date();
    register.cash_in_hand = Number(register.opening_balance) + cashReceived;
    register.closing_balance = closingBalanceInput !== null ? closingBalanceInput : register.cash_in_hand;
    register.notes = req.body?.notes || register.notes;
    await register.save({ session: transaction.session });
    return register;
  });

  res.json({ data: updated });
});

const myCurrent = asyncHandler(async (req, res) => {
  const register = await POSRegister.findOne({ where: { user_id: req.user.id, status: 'open' } });
  res.json({ data: register });
});

const list = asyncHandler(async (req, res) => {
  const registers = await POSRegister.findAll({ include: [User, Warehouse], order: [['id', 'DESC']] });
  res.json({ data: registers });
});

module.exports = { openRegister, closeRegister, myCurrent, list };
