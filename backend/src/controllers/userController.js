const bcrypt = require('bcryptjs');
const { User, Role, Warehouse } = require('../models/associations');
const { asyncHandler } = require('../utils/helpers');
const HttpError = require('../utils/httpError');
const { invalidateAuthCache } = require('../middleware/auth');

function normalizeOptionalId(value, label) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new HttpError(422, `${label} must be a valid record ID.`);
  return parsed;
}

const list = asyncHandler(async (req, res) => {
  const users = await User.findAll({
    include: [Role, Warehouse],
    attributes: { exclude: ['password'] },
    order: [['id', 'DESC']],
  });
  res.json({ data: users });
});

const getOne = asyncHandler(async (req, res) => {
  const user = await User.findByPk(req.params.id, { include: [Role, Warehouse], attributes: { exclude: ['password'] } });
  if (!user) return res.status(404).json({ message: 'Not found' });
  res.json({ data: user });
});

const create = asyncHandler(async (req, res) => {
  const { name, email, password, phone, role_id, warehouse_id, language } = req.body || {};
  if (!name || !email || !password || !role_id) {
    return res.status(400).json({ message: 'name, email, password and role_id are required' });
  }
  if (String(password).length < 8) throw new HttpError(422, 'Password must contain at least 8 characters.');
  const normalizedRoleId = normalizeOptionalId(role_id, 'Role');
  const normalizedWarehouseId = normalizeOptionalId(warehouse_id ?? null, 'Warehouse');
  const normalizedEmail = String(email).trim().toLowerCase();
  const [role, warehouse] = await Promise.all([
    Role.findByPk(normalizedRoleId),
    normalizedWarehouseId ? Warehouse.findByPk(normalizedWarehouseId) : Promise.resolve(null),
  ]);
  if (!role) throw new HttpError(422, 'The selected role no longer exists.');
  if (normalizedWarehouseId && !warehouse) throw new HttpError(422, 'The selected warehouse no longer exists.');
  const hashed = await bcrypt.hash(password, 10);
  const user = await User.create({
    name: String(name).trim(),
    email: normalizedEmail,
    password: hashed,
    phone: phone ? String(phone).trim() : null,
    role_id: normalizedRoleId,
    warehouse_id: normalizedWarehouseId,
    language,
  });
  invalidateAuthCache();
  const full = await User.findByPk(user.id, { include: [Role, Warehouse], attributes: { exclude: ['password'] } });
  res.status(201).json({ data: full });
});

const update = asyncHandler(async (req, res) => {
  const user = await User.findByPk(req.params.id);
  if (!user) return res.status(404).json({ message: 'Not found' });
  const { name, email, phone, role_id, warehouse_id, status, language, password } = req.body || {};
  const updates = Object.fromEntries(Object.entries({
    name: name !== undefined ? String(name).trim() : undefined,
    email,
    phone: phone !== undefined ? (String(phone || '').trim() || null) : undefined,
    role_id: normalizeOptionalId(role_id, 'Role'),
    warehouse_id: normalizeOptionalId(warehouse_id, 'Warehouse'),
    status,
    language,
  }).filter(([, value]) => value !== undefined));
  if (updates.email) updates.email = String(updates.email).trim().toLowerCase();
  if (Number(user.id) === Number(req.user?.id) && updates.status === 'inactive') {
    throw new HttpError(422, 'You cannot deactivate the account that is currently signed in.');
  }
  if (updates.role_id && !await Role.findByPk(updates.role_id)) throw new HttpError(422, 'The selected role no longer exists.');
  if (updates.warehouse_id && !await Warehouse.findByPk(updates.warehouse_id)) throw new HttpError(422, 'The selected warehouse no longer exists.');
  if (password) {
    if (String(password).length < 8) throw new HttpError(422, 'Password must contain at least 8 characters.');
    updates.password = await bcrypt.hash(password, 10);
  }
  await user.update(updates);
  invalidateAuthCache();
  const full = await User.findByPk(user.id, { include: [Role, Warehouse], attributes: { exclude: ['password'] } });
  res.json({ data: full });
});

const remove = asyncHandler(async (req, res) => {
  const user = await User.findByPk(req.params.id);
  if (!user) return res.status(404).json({ message: 'Not found' });
  if (Number(user.id) === Number(req.user?.id)) throw new HttpError(422, 'You cannot delete the account that is currently signed in.');
  await user.destroy();
  invalidateAuthCache();
  res.json({ message: 'Deleted' });
});

module.exports = { list, getOne, create, update, remove };
