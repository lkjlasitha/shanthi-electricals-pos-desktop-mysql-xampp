const bcrypt = require('bcryptjs');
const {
  Role,
  User,
  Warehouse,
  Currency,
  BaseUnit,
  Unit,
  ProductCategory,
  Brand,
} = require('../models/associations');
const { DEFAULT_SETTINGS, ensureDefaultSettings } = require('./settingsService');
const { invalidateAuthCache } = require('../middleware/auth');

const PERMISSIONS = Object.freeze([
  'products.manage',
  'purchases.create',
  'sales.create',
  'stock.manage',
  'warehouses.manage',
  'suppliers.manage',
  'customers.manage',
  'expenses.manage',
  'users.manage',
  'settings.manage',
  'registers.view',
  'reports.view',
]);

const MANAGER_PERMISSIONS = Object.freeze(
  PERMISSIONS.filter((permission) => permission !== 'users.manage' && permission !== 'settings.manage')
);

function normalizeAdmin(admin = {}) {
  const normalized = {
    name: String(admin.name || '').trim(),
    email: String(admin.email || '').trim().toLowerCase(),
    password: String(admin.password || ''),
    phone: String(admin.phone || '').trim(),
  };

  if (!normalized.name) throw new Error('Administrator name is required.');
  if (!/^\S+@\S+\.\S+$/.test(normalized.email)) {
    throw new Error('A valid administrator email address is required.');
  }
  if (normalized.password.length < 8) {
    throw new Error('Administrator password must contain at least 8 characters.');
  }

  return normalized;
}

async function syncRolePermissions(role, expectedPermissions) {
  const current = Array.isArray(role.permissions) ? role.permissions : [];
  const missing = expectedPermissions.filter((permission) => !current.includes(permission));
  if (!missing.length) return;
  role.permissions = [...current, ...missing];
  await role.save();
  invalidateAuthCache();
}

async function ensureRoles() {
  const [adminRole] = await Role.findOrCreate({
    where: { name: 'admin' },
    defaults: { display_name: 'Shop Owner / Admin', permissions: [...PERMISSIONS] },
  });
  await syncRolePermissions(adminRole, PERMISSIONS);

  const [managerRole] = await Role.findOrCreate({
    where: { name: 'manager' },
    defaults: {
      display_name: 'Store Manager',
      permissions: [...MANAGER_PERMISSIONS],
    },
  });
  await syncRolePermissions(managerRole, MANAGER_PERMISSIONS);

  await Role.findOrCreate({
    where: { name: 'cashier' },
    defaults: { display_name: 'Cashier', permissions: ['sales.create', 'customers.manage'] },
  });

  return adminRole;
}

async function ensureWarehouse() {
  const existing = await Warehouse.findOne({ order: [['is_default', 'DESC'], ['id', 'ASC']] });
  if (existing) return existing;

  const [warehouse] = await Warehouse.findOrCreate({
    where: { name: 'Main Warehouse - Negombo' },
    defaults: {
      phone: '+94 31 222 3344',
      country: 'Sri Lanka',
      city: 'Negombo',
      address: 'Main Street, Negombo, Western Province',
      zip_code: '11500',
      is_default: true,
    },
  });

  return warehouse;
}

async function ensureCurrency() {
  if ((await Currency.count()) > 0) return;
  await Currency.findOrCreate({
    where: { code: process.env.DEFAULT_CURRENCY_CODE || 'LKR' },
    defaults: {
      name: 'Sri Lankan Rupee',
      symbol: process.env.DEFAULT_CURRENCY_SYMBOL || 'Rs.',
      exchange_rate: 1,
      is_default: true,
      position: 'left',
    },
  });
}

async function ensureUnits() {
  if ((await BaseUnit.count()) > 0 || (await Unit.count()) > 0) return;
  const [pieceBase] = await BaseUnit.findOrCreate({
    where: { name: 'Piece' },
    defaults: { is_default: true },
  });
  const [meterBase] = await BaseUnit.findOrCreate({ where: { name: 'Meter' } });
  const [boxBase] = await BaseUnit.findOrCreate({ where: { name: 'Box' } });
  const [rollBase] = await BaseUnit.findOrCreate({ where: { name: 'Roll' } });

  await Promise.all([
    Unit.findOrCreate({
      where: { name: 'Piece', base_unit_id: pieceBase.id },
      defaults: { short_name: 'pc', operator: '*', operation_value: 1 },
    }),
    Unit.findOrCreate({
      where: { name: 'Meter', base_unit_id: meterBase.id },
      defaults: { short_name: 'm', operator: '*', operation_value: 1 },
    }),
    Unit.findOrCreate({
      where: { name: 'Box', base_unit_id: boxBase.id },
      defaults: { short_name: 'box', operator: '*', operation_value: 1 },
    }),
    Unit.findOrCreate({
      where: { name: 'Roll', base_unit_id: rollBase.id },
      defaults: { short_name: 'roll', operator: '*', operation_value: 1 },
    }),
  ]);
}

async function ensureCatalogDefaults() {
  if ((await ProductCategory.count()) === 0) {
    await Promise.all([
      ProductCategory.findOrCreate({ where: { name: 'Wires & Cables' } }),
      ProductCategory.findOrCreate({ where: { name: 'Switches & Sockets' } }),
      ProductCategory.findOrCreate({ where: { name: 'Lighting (Bulbs/LED)' } }),
      ProductCategory.findOrCreate({ where: { name: 'Circuit Breakers & MCBs' } }),
      ProductCategory.findOrCreate({ where: { name: 'Fans' } }),
      ProductCategory.findOrCreate({ where: { name: 'Tools & Hardware' } }),
      ProductCategory.findOrCreate({ where: { name: 'Conduits & Fittings' } }),
    ]);
  }

  if ((await Brand.count()) === 0) {
    await Promise.all([
      Brand.findOrCreate({ where: { name: 'Orange Electric' } }),
      Brand.findOrCreate({ where: { name: 'ACL Cables' } }),
      Brand.findOrCreate({ where: { name: 'Philips' } }),
      Brand.findOrCreate({ where: { name: 'Schneider Electric' } }),
      Brand.findOrCreate({ where: { name: 'Generic/Local' } }),
    ]);
  }
}

async function ensureSettings() {
  await ensureDefaultSettings();
}

async function ensureAdministrator({
  admin,
  adminRole,
  warehouse,
  requireAdmin = false,
  upsertAdmin = false,
} = {}) {
  const userCount = await User.count();

  if (admin && upsertAdmin) {
    const normalized = normalizeAdmin(admin);
    const hashed = await bcrypt.hash(normalized.password, 10);
    const existing = await User.findOne({ where: { email: normalized.email } });
    if (existing) {
      existing.name = normalized.name;
      existing.password = hashed;
      if (normalized.phone) existing.phone = normalized.phone;
      existing.role_id = adminRole.id;
      if (!existing.warehouse_id) existing.warehouse_id = warehouse.id;
      existing.status = 'active';
      await existing.save();
      invalidateAuthCache();
      return { created: false, updated: true, userId: existing.id, email: existing.email };
    }

    const user = await User.create({
      name: normalized.name,
      email: normalized.email,
      password: hashed,
      phone: normalized.phone || null,
      role_id: adminRole.id,
      warehouse_id: warehouse.id,
      status: 'active',
    });
    invalidateAuthCache();
    return { created: true, updated: false, userId: user.id, email: user.email };
  }

  if (userCount > 0) return { created: false, updated: false, existingUsers: userCount };

  if (!admin) {
    if (requireAdmin) {
      const error = new Error(
        'This database contains no POS users. Re-run desktop database setup and create the first administrator.'
      );
      error.code = 'POS_ADMIN_REQUIRED';
      throw error;
    }
    return { created: false, updated: false, existingUsers: 0 };
  }

  const normalized = normalizeAdmin(admin);
  const hashed = await bcrypt.hash(normalized.password, 10);
  const user = await User.create({
    name: normalized.name,
    email: normalized.email,
    password: hashed,
    phone: normalized.phone || null,
    role_id: adminRole.id,
    warehouse_id: warehouse.id,
    status: 'active',
  });
  invalidateAuthCache();

  return { created: true, updated: false, userId: user.id, email: user.email };
}

async function bootstrapShopData({ admin, requireAdmin = false, upsertAdmin = false } = {}) {
  const adminRole = await ensureRoles();
  const warehouse = await ensureWarehouse();
  await ensureCurrency();
  await ensureUnits();
  await ensureCatalogDefaults();
  await ensureSettings();
  const administrator = await ensureAdministrator({ admin, adminRole, warehouse, requireAdmin, upsertAdmin });

  return { administrator };
}

module.exports = {
  PERMISSIONS,
  DEFAULT_SETTINGS,
  normalizeAdmin,
  bootstrapShopData,
};
