const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const { isValidISODate, cleanISODate } = require('../src/utils/date');
const { computeInitialPayment } = require('../src/utils/payment');
const { computeSaleLine } = require('../src/utils/saleLine');
const { normalizeProductPayload } = require('../src/utils/productPayload');
const { planCustomerPayment } = require('../src/services/customerLedgerService');
const { parseBackupBuffer, BACKUP_APPLICATION, BACKUP_FORMAT_VERSION, METADATA_SHEET } = require('../src/services/backupService');
const { Sale, User, Role, Warehouse } = require('../src/models/associations');

test('rejects impossible calendar dates like 2026-02-31', () => {
  assert.equal(isValidISODate('2026-02-28'), true);
  assert.equal(isValidISODate('2026-02-31'), false);
  assert.equal(isValidISODate('2026-04-31'), false);
  assert.throws(() => cleanISODate('2026-02-31', 'Sale date'), (err) => err.status === 422);
});

test('rejects upfront paid amount when payment_type is credit', () => {
  assert.throws(
    () => computeInitialPayment({ grand_total: 1000, paid_amount: 400, payment_type: 'credit' }),
    (err) => err.status === 422 && /actual payment method/i.test(err.message)
  );
  const unpaidCredit = computeInitialPayment({ grand_total: 1000, paid_amount: 0, payment_type: 'credit' });
  assert.equal(unpaidCredit.payment_status, 'unpaid');
  assert.equal(unpaidCredit.paid_amount, 0);
});

test('computeSaleLine enforces allowManual=false and rejects null/empty price or negative unit_quantity', () => {
  assert.throws(
    () => computeSaleLine({ item_name: 'Manual', quantity: 1, product_price: 500 }, 0, { allowManual: false }),
    (err) => err.status === 422
  );
  assert.throws(
    () => computeSaleLine({ product_id: 1, quantity: 1, product_price: null }, 0),
    (err) => err.status === 422
  );
  assert.throws(
    () => computeSaleLine({ product_id: 1, quantity: 1, product_price: 100, unit_quantity: -2 }, 0),
    (err) => err.status === 422
  );
});

test('partial product update rejects empty product_price instead of zeroing it', () => {
  assert.throws(
    () => normalizeProductPayload({ product_price: '' }, { partial: true }),
    (err) => err.status === 422
  );
  assert.throws(
    () => normalizeProductPayload({ product_cost: null }, { partial: true }),
    (err) => err.status === 422
  );
  assert.deepEqual(normalizeProductPayload({ name: 'Renamed' }, { partial: true }), { name: 'Renamed' });
});

test('planCustomerPayment deducts returned_amount and rejects zero-due accounts', () => {
  assert.throws(
    () => planCustomerPayment({ amount: 10, opening_balance_due: 0, sales: [{ id: 1, grand_total: 500, returned_amount: 500, paid_amount: 0 }] }),
    (err) => err.status === 422
  );
  const plan = planCustomerPayment({
    amount: 300,
    opening_balance_due: 0,
    sales: [{ id: 1, grand_total: 500, returned_amount: 200, paid_amount: 0 }],
  });
  assert.equal(plan.total_due_before, 300);
  assert.equal(plan.allocations.length, 1);
  assert.equal(plan.allocations[0].amount, 300);
});

test('Model.findByPk returns null on non-numeric IDs instead of throwing CastError', async () => {
  assert.equal(await Sale.findByPk('not-a-number'), null);
  assert.equal(await Sale.findByPk(0), null);
  assert.equal(await Sale.findByPk(-5), null);
});

test('parseBackupBuffer reassembles chunked _shanthi_blobs values over 32k chars', async () => {
  const largeLogo = `data:image/png;base64,${'A'.repeat(75000)}`;
  const workbook = new ExcelJS.Workbook();
  const meta = workbook.addWorksheet(METADATA_SHEET);
  meta.addRow(['Key', 'Value']);
  meta.addRow(['application', BACKUP_APPLICATION]);
  meta.addRow(['format_version', BACKUP_FORMAT_VERSION]);
  meta.addRow(['table_map', JSON.stringify([{ table: 'settings', sheet: 'settings' }])]);

  const settingsSheet = workbook.addWorksheet('settings');
  settingsSheet.addRow(['id', 'key', 'value']);
  settingsSheet.addRow([1, 'business_logo', '__BLOB__:blob_1']);

  const blobSheet = workbook.addWorksheet('_shanthi_blobs');
  blobSheet.addRow(['blob_id', 'chunk_index', 'chunk_data']);
  for (let offset = 0, idx = 0; offset < largeLogo.length; offset += 30000, idx += 1) {
    blobSheet.addRow(['blob_1', idx, largeLogo.slice(offset, offset + 30000)]);
  }

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const parsed = await parseBackupBuffer(buffer);
  assert.equal(parsed.tables[0].rows[0].value, largeLogo);
});

test('bootstrapShopData upsertAdmin creates or updates setup admin even when users already exist', async () => {
  const { bootstrapShopData } = require('../src/services/bootstrapService');
  const origRoleFindOrCreate = Role.findOrCreate;
  const origWarehouseFindOne = Warehouse.findOne;
  const origUserCount = User.count;
  const origUserFindOne = User.findOne;
  const origUserCreate = User.create;
  const origCurrencyCount = require('../src/models/associations').Currency.count;
  const origBaseUnitCount = require('../src/models/associations').BaseUnit.count;
  const origUnitCount = require('../src/models/associations').Unit.count;
  const origCategoryCount = require('../src/models/associations').ProductCategory.count;
  const origBrandCount = require('../src/models/associations').Brand.count;
  const origSettingFindAll = require('../src/models/associations').Setting.findAll;

  let createdPayload = null;
  try {
    Role.findOrCreate = async ({ where, defaults }) => [{ id: 1, name: where.name, permissions: defaults.permissions, save: async () => {} }, false];
    Warehouse.findOne = async () => ({ id: 1, name: 'Main' });
    require('../src/models/associations').Currency.count = async () => 1;
    require('../src/models/associations').BaseUnit.count = async () => 1;
    require('../src/models/associations').Unit.count = async () => 1;
    require('../src/models/associations').ProductCategory.count = async () => 1;
    require('../src/models/associations').Brand.count = async () => 1;
    require('../src/models/associations').Setting.findAll = async () => Object.keys(require('../src/services/settingsService').DEFAULT_SETTINGS).map((key) => ({ key, value: 'ok', save: async () => {} }));

    // Simulate a database that already has 1 seeded user from .env
    User.count = async () => 1;
    User.findOne = async () => null;
    User.create = async (payload) => {
      createdPayload = payload;
      return { id: 2, ...payload };
    };

    const result = await bootstrapShopData({
      admin: { name: 'Real Owner', email: 'owner@gmail.com', password: 'NewPassword123', phone: '+94 771112222' },
      requireAdmin: true,
      upsertAdmin: true,
    });

    assert.equal(result.administrator.created, true);
    assert.equal(result.administrator.email, 'owner@gmail.com');
    assert.equal(createdPayload.email, 'owner@gmail.com');
    assert.equal(createdPayload.name, 'Real Owner');
    assert.equal(createdPayload.role_id, 1);
  } finally {
    Role.findOrCreate = origRoleFindOrCreate;
    Warehouse.findOne = origWarehouseFindOne;
    User.count = origUserCount;
    User.findOne = origUserFindOne;
    User.create = origUserCreate;
    require('../src/models/associations').Currency.count = origCurrencyCount;
    require('../src/models/associations').BaseUnit.count = origBaseUnitCount;
    require('../src/models/associations').Unit.count = origUnitCount;
    require('../src/models/associations').ProductCategory.count = origCategoryCount;
    require('../src/models/associations').Brand.count = origBrandCount;
    require('../src/models/associations').Setting.findAll = origSettingFindAll;
  }
});
