const test = require('node:test');
const assert = require('node:assert/strict');

test('MongoDB facade exposes the operators used by controllers', () => {
  const database = require('../src/config/db');
  for (const key of ['or', 'in', 'ne', 'like', 'between', 'gte', 'lt', 'lte']) assert.equal(typeof database.Op[key], 'symbol');
  assert.equal(database.getDialect(), 'mongodb');
});

test('all application models use MongoDB collections and numeric public ids', () => {
  const database = require('../src/config/db');
  require('../src/models/associations');
  assert.ok(database.modelManager.models.length > 20);
  for (const model of database.modelManager.models) {
    assert.ok(model.collection?.name);
    assert.equal(model.schema.path('id').instance, 'Number');
    for (const field of Object.keys(model.rawAttributes)) {
      assert.ok(model.schema.path(field), `${model.modelName}.${field} is missing from its MongoDB schema`);
    }
    for (const method of ['findAll', 'findOne', 'findByPk', 'findAndCountAll', 'findOrCreate', 'create', 'bulkCreate', 'upsert', 'update', 'destroy', 'count', 'sum']) {
      assert.equal(typeof model[method], 'function', `${model.modelName}.${method}`);
    }
  }
});

test('query compatibility casts array and LIKE filters and keeps association keys in projections', async () => {
  const database = require('../src/config/db');
  const { Product, ProductCategory } = require('../src/models/associations');
  const originalFind = Product.find;
  const originalCategoryFindOne = ProductCategory.findOne;
  let capturedFilter; let capturedProjection = '';
  Product.find = (filter) => {
    capturedFilter = filter;
    const query = {
      select(value) { capturedProjection = value; return this; }, sort() { return this; }, skip() { return this; }, limit() { return this; }, session() { return this; },
      async exec() { return [new Product({ id: 7, name: 'LED Bulb', code: 'LED-7', product_category_id: 3 })]; },
    };
    return query;
  };
  ProductCategory.findOne = async () => new ProductCategory({ id: 3, name: 'Lighting' });
  try {
    const rows = await Product.findAll({
      where: { id: [7, 8], name: { [database.Op.like]: '%bulb%' } },
      attributes: ['id', 'name'], include: [ProductCategory],
    });
    assert.deepEqual(capturedFilter.id, { $in: [7, 8] });
    assert.equal(capturedFilter.name.$regex.test('LED Bulb 9W'), true);
    assert.match(capturedProjection, /product_category_id/);
    assert.equal(rows[0].ProductCategory.name, 'Lighting');
    assert.equal(rows[0].toJSON().ProductCategory.name, 'Lighting');
  } finally { Product.find = originalFind; ProductCategory.findOne = originalCategoryFindOne; }
});

test('query compatibility accepts object-form excluded attributes', async () => {
  const { User } = require('../src/models/associations');
  const originalFind = User.find;
  let capturedProjection = '';
  User.find = () => ({
    select(value) { capturedProjection = value; return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    session() { return this; },
    async exec() { return [new User({ id: 1, name: 'Administrator', password: 'secret' })]; },
  });
  try {
    const rows = await User.findAll({
      where: { id: 1 },
      attributes: { exclude: ['password'] },
    });
    assert.equal(rows.length, 1);
    assert.match(capturedProjection, /-password/);
  } finally { User.find = originalFind; }
});

test('grouped reports translate required associations into MongoDB lookup pipelines', async () => {
  const database = require('../src/config/db');
  const { Sale, SaleItem } = require('../src/models/associations');
  const originalAggregate = SaleItem.aggregate; let pipeline;
  SaleItem.aggregate = (value) => ({ session() { pipeline = value; return Promise.resolve([{ product_id: 4, total: 25 }]); } });
  try {
    await SaleItem.findAll({
      where: { product_id: { [database.Op.ne]: null } },
      include: [{ model: Sale, where: { warehouse_id: 2 }, required: true }],
      attributes: ['product_id', [database.fn('SUM', database.col('sub_total')), 'total']],
      group: ['product_id'], raw: true,
    });
    assert.ok(pipeline.some((stage) => stage.$lookup?.from === 'sales'));
    assert.ok(pipeline.some((stage) => stage.$match?.['__joined.warehouse_id'] === 2));
    assert.ok(pipeline.some((stage) => stage.$group?.total));
  } finally { SaleItem.aggregate = originalAggregate; }
});

test('batches belongsTo and hasMany includes across multiple rows instead of N+1 queries', async () => {
  const { Product, ProductCategory, ManageStock } = require('../src/models/associations');
  const originalProductFind = Product.find;
  const originalCategoryFindAll = ProductCategory.findAll;
  const originalStockFindAll = ManageStock.findAll;
  let categoryCalls = 0;
  let stockCalls = 0;

  Product.find = () => ({
    select() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    session() { return this; },
    async exec() {
      return [
        new Product({ id: 1, name: 'Cable 1.5mm', code: 'C1', product_category_id: 10 }),
        new Product({ id: 2, name: 'Cable 2.5mm', code: 'C2', product_category_id: 20 }),
        new Product({ id: 3, name: 'Switch 1G', code: 'S1', product_category_id: 20 }),
      ];
    },
  });
  ProductCategory.findAll = async () => {
    categoryCalls += 1;
    return [
      new ProductCategory({ id: 10, name: 'Cables' }),
      new ProductCategory({ id: 20, name: 'Switches' }),
    ];
  };
  ManageStock.findAll = async () => {
    stockCalls += 1;
    return [
      new ManageStock({ id: 101, product_id: 1, warehouse_id: 1, quantity: 12 }),
      new ManageStock({ id: 102, product_id: 3, warehouse_id: 1, quantity: 5 }),
    ];
  };

  try {
    const rows = await Product.findAll({ include: [ProductCategory, ManageStock] });
    assert.equal(categoryCalls, 1);
    assert.equal(stockCalls, 1);
    assert.equal(rows[0].ProductCategory.name, 'Cables');
    assert.equal(rows[1].ProductCategory.name, 'Switches');
    assert.equal(rows[2].ProductCategory.name, 'Switches');
    assert.equal(rows[0].ManageStocks.length, 1);
    assert.equal(rows[1].ManageStocks.length, 0);
    assert.equal(rows[2].ManageStocks.length, 1);
  } finally {
    Product.find = originalProductFind;
    ProductCategory.findAll = originalCategoryFindAll;
    ManageStock.findAll = originalStockFindAll;
  }
});

test('omits empty or null values on nullable unique fields so MongoDB sparse unique indexes do not collide', async () => {
  const { ProductCategory, Warehouse } = require('../src/models/associations');
  const cat = new ProductCategory({ name: 'Relays', code: '' });
  await cat.validate();
  assert.equal(cat.code, undefined);

  const wh = new Warehouse({ name: 'Secondary Store', email: null });
  await wh.validate();
  assert.equal(wh.email, undefined);
});
