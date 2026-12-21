const express = require('express');
const crudFactory = require('../utils/crudFactory');
const { authenticate, requirePermission, invalidateAuthCache } = require('../middleware/auth');
const {
  ProductCategory, Brand, BaseUnit, Unit, Warehouse, Supplier, Customer, Currency, Role,
} = require('../models/associations');
const { PERMISSIONS } = require('../services/bootstrapService');
const { normalizeCustomerPayload } = require('../utils/customerPayload');
const { asyncHandler } = require('../utils/helpers');
const HttpError = require('../utils/httpError');

const VALID_PERMISSIONS = new Set(PERMISSIONS);

function requireAdmin(req, res, next) {
  if (req.user?.Role?.name !== 'admin') {
    return res.status(403).json({ message: 'Only administrators can manage roles.' });
  }
  return next();
}

function normalizeSupplierPayload(data = {}, { partial = false } = {}) {
  const output = { ...data };
  if (!partial || Object.prototype.hasOwnProperty.call(data, 'payment_terms_days')) {
    const days = Number(data.payment_terms_days === '' || data.payment_terms_days === undefined ? 30 : data.payment_terms_days);
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      throw new HttpError(422, 'Supplier payment terms must be a whole number from 0 to 3650 days.');
    }
    output.payment_terms_days = days;
  }
  return output;
}

function normalizeUnitPayload(data = {}, { partial = false } = {}) {
  const output = { ...data };
  if (!partial || Object.prototype.hasOwnProperty.call(data, 'operation_value')) {
    const raw = data.operation_value;
    const value = raw === undefined || raw === null || raw === '' ? 1 : Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      throw new HttpError(422, 'Unit conversion value must be greater than zero.');
    }
    output.operation_value = value;
  }
  if (!partial || Object.prototype.hasOwnProperty.call(data, 'operator')) {
    const op = String(data.operator || '*').trim();
    if (op !== '*' && op !== '/') throw new HttpError(422, 'Unit operator must be "*" or "/".');
    output.operator = op;
  }
  return output;
}

function normalizeCurrencyPayload(data = {}, { partial = false } = {}) {
  const output = { ...data };
  if (!partial || Object.prototype.hasOwnProperty.call(data, 'exchange_rate')) {
    const raw = data.exchange_rate;
    const rate = raw === undefined || raw === null || raw === '' ? 1 : Number(raw);
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new HttpError(422, 'Currency exchange rate must be greater than zero.');
    }
    output.exchange_rate = rate;
  }
  return output;
}

function normalizeRolePayload(data = {}, { partial = false, existingRole = null } = {}) {
  const output = {};
  if (!partial || Object.prototype.hasOwnProperty.call(data, 'name')) {
    const name = String(data.name ?? '').trim().toLowerCase();
    if (!name) throw new HttpError(422, 'Role name is required.');
    if (existingRole?.name === 'admin' && name !== 'admin') {
      throw new HttpError(422, 'The built-in admin role cannot be renamed.');
    }
    if (!existingRole && name === 'admin') {
      throw new HttpError(422, 'Cannot create another admin role.');
    }
    if (existingRole && existingRole.name !== 'admin' && name === 'admin') {
      throw new HttpError(422, 'Cannot rename a role to admin.');
    }
    output.name = name;
  }
  if (!partial || Object.prototype.hasOwnProperty.call(data, 'display_name')) {
    const displayName = String(data.display_name ?? '').trim();
    if (!displayName) throw new HttpError(422, 'Role display name is required.');
    output.display_name = displayName;
  }
  if (!partial || Object.prototype.hasOwnProperty.call(data, 'permissions')) {
    if (!Array.isArray(data.permissions)) {
      throw new HttpError(422, 'Role permissions must be a list of valid permission keys.');
    }
    const invalid = data.permissions.filter((p) => typeof p !== 'string' || !VALID_PERMISSIONS.has(p));
    if (invalid.length) {
      throw new HttpError(422, `Invalid permission key(s): ${invalid.join(', ')}`);
    }
    output.permissions = [...new Set(data.permissions)];
  }
  return output;
}

// Mounts standard list/get/create/update/delete routes for a simple model at the given path.
function mountCrud(router, path, model, options, permissionKey) {
  const handlers = crudFactory(model, options);
  const writeGuard = permissionKey ? requirePermission(permissionKey) : (req, res, next) => next();
  router.get(`${path}`, handlers.list);
  router.get(`${path}/:id`, handlers.getOne);
  router.post(`${path}`, writeGuard, handlers.create);
  router.put(`${path}/:id`, writeGuard, handlers.update);
  router.delete(`${path}/:id`, writeGuard, handlers.remove);
}

const router = express.Router();
router.use(authenticate);

mountCrud(router, '/product-categories', ProductCategory, { searchFields: ['name', 'code'], order: [['name', 'ASC']] }, 'products.manage');
mountCrud(router, '/brands', Brand, { searchFields: ['name'], order: [['name', 'ASC']] }, 'products.manage');
mountCrud(router, '/base-units', BaseUnit, { searchFields: ['name'], order: [['name', 'ASC']] }, 'products.manage');
mountCrud(router, '/units', Unit, {
  searchFields: ['name', 'short_name'],
  include: [BaseUnit],
  order: [['name', 'ASC']],
  beforeCreate: (req, data) => normalizeUnitPayload(data),
  beforeUpdate: (req, data) => normalizeUnitPayload(data, { partial: true }),
}, 'products.manage');
mountCrud(router, '/warehouses', Warehouse, { searchFields: ['name', 'city'], order: [['name', 'ASC']] }, 'warehouses.manage');
mountCrud(router, '/suppliers', Supplier, {
  searchFields: ['name', 'phone', 'email'],
  order: [['name', 'ASC']],
  beforeCreate: (req, data) => normalizeSupplierPayload(data),
  beforeUpdate: (req, data) => normalizeSupplierPayload(data, { partial: true }),
}, 'suppliers.manage');
mountCrud(router, '/customers', Customer, {
  searchFields: ['name', 'phone', 'email'],
  order: [['name', 'ASC']],
  beforeCreate: (req, data) => normalizeCustomerPayload(data),
  beforeUpdate: (req, data) => normalizeCustomerPayload(data, { partial: true }),
}, 'customers.manage');
mountCrud(router, '/currencies', Currency, {
  searchFields: ['code', 'name'],
  order: [['code', 'ASC']],
  beforeCreate: (req, data) => normalizeCurrencyPayload(data),
  beforeUpdate: (req, data) => normalizeCurrencyPayload(data, { partial: true }),
}, 'settings.manage');

// Roles are security-sensitive: only admins can mutate them, and built-in admin is protected.
const roleHandlers = crudFactory(Role, { searchFields: ['name', 'display_name'], order: [['name', 'ASC']] });
router.get('/roles', roleHandlers.list);
router.get('/roles/:id', roleHandlers.getOne);
router.post('/roles', requireAdmin, asyncHandler(async (req, res) => {
  const payload = normalizeRolePayload(req.body || {});
  const created = await Role.create(payload);
  invalidateAuthCache();
  res.status(201).json({ data: created });
}));
router.put('/roles/:id', requireAdmin, asyncHandler(async (req, res) => {
  const existing = await Role.findByPk(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Not found' });
  const payload = normalizeRolePayload(req.body || {}, { partial: true, existingRole: existing });
  await existing.update(payload);
  invalidateAuthCache();
  res.json({ data: existing });
}));
router.delete('/roles/:id', requireAdmin, asyncHandler(async (req, res) => {
  const existing = await Role.findByPk(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Not found' });
  if (existing.name === 'admin') throw new HttpError(422, 'The built-in admin role cannot be deleted.');
  await existing.destroy();
  invalidateAuthCache();
  res.json({ message: 'Deleted' });
}));

module.exports = router;
