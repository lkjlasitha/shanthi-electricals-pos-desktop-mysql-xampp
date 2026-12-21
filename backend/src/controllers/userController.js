const bcrypt = require('bcryptjs');
const { Op } = require('../config/db');
const { User, Role, Warehouse } = require('../models/associations');
const { asyncHandler } = require('../utils/helpers');
const HttpError = require('../utils/httpError');
const { invalidateAuthCache } = require('../middleware/auth');

function isAdminUser(user) {
  return user?.Role?.name === 'admin';
}

function normalizeOptionalId(value, label) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new HttpError(422, `${label} must be a valid record ID.`);
  return parsed;
}

async function ensureAnotherActiveAdminExists(excludeUserId) {
  const adminRole = await Role.findOne({ where: { name: 'admin' } });
  if (!adminRole) return;
  const remaining = await User.count({
    where: {
      role_id: adminRole.id,
      status: 'active',
      id: { [Op.ne]: Number(excludeUserId) },
    },
  });
  if (remaining === 0) {
    throw new HttpError(422, 'At least one active administrator account must remain in the system.');
  }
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
  if (typeof password !== 'string' || password.length < 8) {
    throw new HttpError(422, 'Password must be a string with at least 8 characters.');
  }
  const normalizedRoleId = normalizeOptionalId(role_id, 'Role');
  const normalizedWarehouseId = normalizeOptionalId(warehouse_id ?? null, 'Warehouse');
  const normalizedEmail = String(email).trim().toLowerCase();
  const [role, warehouse] = await Promise.all([
    Role.findByPk(normalizedRoleId),
    normalizedWarehouseId ? Warehouse.findByPk(normalizedWarehouseId) : Promise.resolve(null),
  ]);
  if (!role) throw new HttpError(422, 'The selected role no longer exists.');
  if (role.name === 'admin' && !isAdminUser(req.user)) {
    throw new HttpError(403, 'Only an administrator can assign the admin role.');
  }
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
  const user = await User.findByPk(req.params.id, { include: [Role] });
  if (!user) return res.status(404).json({ message: 'Not found' });
  if (user.Role?.name === 'admin' && !isAdminUser(req.user)) {
    throw new HttpError(403, 'Only an administrator can modify an administrator account.');
  }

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

  const isSelf = Number(user.id) === Number(req.user?.id);
  if (isSelf && updates.status === 'inactive') {
    throw new HttpError(422, 'You cannot deactivate the account that is currently signed in.');
  }
  if (isSelf && updates.role_id !== undefined && Number(updates.role_id) !== Number(user.role_id)) {
    throw new HttpError(422, 'You cannot change the role of the account that is currently signed in.');
  }

  let targetRole = user.Role;
  if (updates.role_id !== undefined) {
    targetRole = await Role.findByPk(updates.role_id);
    if (!targetRole) throw new HttpError(422, 'The selected role no longer exists.');
    if (targetRole.name === 'admin' && !isAdminUser(req.user)) {
      throw new HttpError(403, 'Only an administrator can assign the admin role.');
    }
  }
  if (updates.warehouse_id && !await Warehouse.findByPk(updates.warehouse_id)) {
    throw new HttpError(422, 'The selected warehouse no longer exists.');
  }

  const wasActiveAdmin = user.Role?.name === 'admin' && user.status === 'active';
  const remainsActiveAdmin = (targetRole?.name === 'admin') && ((updates.status ?? user.status) === 'active');
  if (wasActiveAdmin && !remainsActiveAdmin) {
    await ensureAnotherActiveAdminExists(user.id);
  }

  if (password !== undefined && password !== '') {
    if (typeof password !== 'string' || password.length < 8) {
      throw new HttpError(422, 'Password must be a string with at least 8 characters.');
    }
    updates.password = await bcrypt.hash(password, 10);
  }
  await user.update(updates);
  invalidateAuthCache();
  const full = await User.findByPk(user.id, { include: [Role, Warehouse], attributes: { exclude: ['password'] } });
  res.json({ data: full });
});

const remove = asyncHandler(async (req, res) => {
  const user = await User.findByPk(req.params.id, { include: [Role] });
  if (!user) return res.status(404).json({ message: 'Not found' });
  if (user.Role?.name === 'admin' && !isAdminUser(req.user)) {
    throw new HttpError(403, 'Only an administrator can delete an administrator account.');
  }
  if (Number(user.id) === Number(req.user?.id)) {
    throw new HttpError(422, 'You cannot delete the account that is currently signed in.');
  }
  if (user.Role?.name === 'admin' && user.status === 'active') {
    await ensureAnotherActiveAdminExists(user.id);
  }
  await user.destroy();
  invalidateAuthCache();
  res.json({ message: 'Deleted' });
});

module.exports = { list, getOne, create, update, remove };
