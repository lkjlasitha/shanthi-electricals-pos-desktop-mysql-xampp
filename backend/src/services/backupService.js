const ExcelJS = require('exceljs');
const fs = require('fs/promises');
const path = require('path');
const database = require('../config/db');
require('../models/associations');
const { HttpError } = require('../utils/httpError');

const BACKUP_APPLICATION = 'Shanthi Electricals POS';
const BACKUP_FORMAT_VERSION = '2';
const LEGACY_FORMAT_VERSION = '1';
const REBUILDABLE_TABLES = new Set(['purchase_payments']);
const METADATA_SHEET = '_shanthi_backup';
const BLOB_SHEET = '_shanthi_blobs';
const MAX_EXCEL_CELL_CHARS = 30000;
function getBackupDir() {
  return process.env.POS_DATA_DIR
    ? path.join(process.env.POS_DATA_DIR, 'backups')
    : path.resolve(__dirname, '../../backups');
}
const BACKUP_DIR = getBackupDir();

function modelMappings() {
  return database.modelManager.models.map((model) => ({ table: model.tableName, model })).sort((a, b) => a.table.localeCompare(b.table));
}

async function listDatabaseTables() { return modelMappings().map((entry) => entry.table); }

function sheetNameFor(table, usedNames) {
  const cleaned = String(table).replace(/[\\/?*\[\]:]/g, '_').slice(0, 31) || 'collection';
  let candidate = cleaned; let suffix = 1;
  while (usedNames.has(candidate.toLowerCase())) { const extra = `_${suffix++}`; candidate = `${cleaned.slice(0, 31 - extra.length)}${extra}`; }
  usedNames.add(candidate.toLowerCase()); return candidate;
}

function exportValue(value, blobStore) {
  if (value === null || value === undefined) return null;
  let serialized = value;
  if (value instanceof Date) serialized = value.toISOString();
  else if (Buffer.isBuffer(value)) serialized = `__BASE64__:${value.toString('base64')}`;
  else if (typeof value === 'object') serialized = `__JSON__:${JSON.stringify(value)}`;

  if (typeof serialized === 'string' && serialized.length > MAX_EXCEL_CELL_CHARS && blobStore) {
    const blobId = `blob_${blobStore.nextId++}`;
    for (let offset = 0, index = 0; offset < serialized.length; offset += MAX_EXCEL_CELL_CHARS, index += 1) {
      blobStore.chunks.push({
        blob_id: blobId,
        chunk_index: index,
        chunk_data: serialized.slice(offset, offset + MAX_EXCEL_CELL_CHARS),
      });
    }
    return `__BLOB__:${blobId}`;
  }
  return serialized;
}

function importCellValue(value, blobMap) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (Object.prototype.hasOwnProperty.call(value, 'result')) return importCellValue(value.result, blobMap);
    if (Object.prototype.hasOwnProperty.call(value, 'text')) return importCellValue(value.text, blobMap);
    if (Array.isArray(value.richText)) return importCellValue(value.richText.map((part) => part.text).join(''), blobMap);
    return JSON.stringify(value);
  }
  if (typeof value === 'string' && value.startsWith('__BLOB__:')) {
    const blobId = value.slice('__BLOB__:'.length);
    if (blobMap && blobMap.has(blobId)) {
      return importCellValue(blobMap.get(blobId), null);
    }
    return value;
  }
  if (typeof value === 'string' && value.startsWith('__BASE64__:')) return Buffer.from(value.slice('__BASE64__:'.length), 'base64');
  if (typeof value === 'string' && value.startsWith('__JSON__:')) {
    try { return JSON.parse(value.slice('__JSON__:'.length)); } catch { return value.slice('__JSON__:'.length); }
  }
  return value;
}

function coerceRestoredField(rawValue, field, model) {
  if (rawValue === null || rawValue === undefined) return rawValue;
  const schemaPath = model.schema.paths[field];
  const instance = schemaPath?.instance;
  const attrDef = model.rawAttributes?.[field];
  const rawType = attrDef?.type || attrDef;

  if (instance === 'Date') {
    if (rawValue instanceof Date) return rawValue;
    if (typeof rawValue === 'string' && rawValue.trim()) {
      const parsedDate = new Date(rawValue);
      if (!Number.isNaN(parsedDate.getTime())) return parsedDate;
    }
    return rawValue;
  }
  if (instance === 'Boolean') {
    if (typeof rawValue === 'boolean') return rawValue;
    if (typeof rawValue === 'number') return rawValue !== 0;
    if (typeof rawValue === 'string') {
      const lower = rawValue.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0' || lower === '') return false;
    }
    return Boolean(rawValue);
  }
  if (instance === 'Number') {
    if (typeof rawValue === 'number') return rawValue;
    if (typeof rawValue === 'string' && rawValue.trim() !== '') {
      const parsedNum = Number(rawValue);
      if (Number.isFinite(parsedNum)) return parsedNum;
    }
    return rawValue;
  }
  if (instance === 'String') {
    const str = String(rawValue);
    if (rawType === database.DataTypes.DATEONLY && /^\d{4}-\d{2}-\d{2}T/.test(str)) {
      return str.slice(0, 10);
    }
    return str;
  }
  if (instance === 'Mixed' && typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try { return JSON.parse(trimmed); } catch { return rawValue; }
    }
  }
  return rawValue;
}

async function buildBackupWorkbook(options = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = BACKUP_APPLICATION; workbook.company = 'Shanthi Electricals'; workbook.created = new Date();
  const usedNames = new Set([METADATA_SHEET.toLowerCase(), BLOB_SHEET.toLowerCase()]);
  const allMappings = modelMappings();
  const tableSheets = allMappings.map(({ table }) => ({ table, sheet: sheetNameFor(table, usedNames) }));
  const blobStore = { nextId: 1, chunks: [] };
  const metadata = workbook.addWorksheet(METADATA_SHEET);
  metadata.columns = [{ header: 'Key', key: 'key', width: 26 }, { header: 'Value', key: 'value', width: 90 }];
  metadata.addRows([
    { key: 'application', value: BACKUP_APPLICATION }, { key: 'format_version', value: BACKUP_FORMAT_VERSION },
    { key: 'database_engine', value: 'MongoDB' }, { key: 'created_at', value: new Date().toISOString() },
    { key: 'database', value: database.mongoose.connection.name || '' }, { key: 'table_count', value: tableSheets.length },
    { key: 'table_map', value: JSON.stringify(tableSheets) },
    { key: 'warning', value: 'Contains complete business data and password hashes. Store securely.' },
  ]);
  metadata.getRow(1).font = { bold: true }; metadata.views = [{ state: 'frozen', ySplit: 1 }];

  const readTables = async (session) => {
    for (const mapping of tableSheets) {
      const model = allMappings.find((entry) => entry.table === mapping.table).model;
      const rows = await model.collection.find({}, session ? { session } : {}).toArray();
      const columns = ['id', ...Object.keys(model.rawAttributes), 'created_at', 'updated_at'];
      const sheet = workbook.addWorksheet(mapping.sheet);
      sheet.columns = columns.map((column) => ({ header: column, key: column, width: Math.min(Math.max(column.length + 2, 12), 32) }));
      sheet.getRow(1).font = { bold: true }; sheet.views = [{ state: 'frozen', ySplit: 1 }];
      for (const row of rows) sheet.addRow(Object.fromEntries(columns.map((column) => [column, exportValue(row[column], blobStore)])));
    }
  };

  if (options.transaction?.session) {
    await readTables(options.transaction.session);
  } else {
    await database.transaction((tx) => readTables(tx.session));
  }

  if (blobStore.chunks.length) {
    const blobSheet = workbook.addWorksheet(BLOB_SHEET);
    blobSheet.columns = [
      { header: 'blob_id', key: 'blob_id', width: 20 },
      { header: 'chunk_index', key: 'chunk_index', width: 14 },
      { header: 'chunk_data', key: 'chunk_data', width: 100 },
    ];
    blobSheet.getRow(1).font = { bold: true };
    for (const chunk of blobStore.chunks) blobSheet.addRow(chunk);
  }

  return { workbook, tables: tableSheets.map((row) => row.table), tableSheets };
}

async function backupBuffer(options = {}) {
  const { workbook, tables } = await buildBackupWorkbook(options);
  return { buffer: Buffer.from(await workbook.xlsx.writeBuffer()), tables };
}

function blobsFromWorkbook(workbook) {
  const blobMap = new Map();
  const sheet = workbook.getWorksheet(BLOB_SHEET);
  if (!sheet) return blobMap;
  const grouped = new Map();
  sheet.eachRow({ includeEmpty: false }, (row, number) => {
    if (number === 1) return;
    const blobId = String(row.getCell(1).value || '').trim();
    const index = Number(row.getCell(2).value || 0);
    const chunk = row.getCell(3).value == null ? '' : String(row.getCell(3).value);
    if (!blobId) return;
    if (!grouped.has(blobId)) grouped.set(blobId, []);
    grouped.get(blobId).push({ index, chunk });
  });
  for (const [blobId, parts] of grouped.entries()) {
    parts.sort((a, b) => a.index - b.index);
    blobMap.set(blobId, parts.map((p) => p.chunk).join(''));
  }
  return blobMap;
}

function metadataFromWorkbook(workbook, blobMap) {
  const sheet = workbook.getWorksheet(METADATA_SHEET);
  if (!sheet) throw new HttpError(422, 'This is not a Shanthi Electricals backup workbook. Metadata sheet is missing.');
  const metadata = {};
  sheet.eachRow((row, number) => { if (number > 1 && row.getCell(1).value) metadata[String(row.getCell(1).value)] = importCellValue(row.getCell(2).value, blobMap); });
  if (metadata.application !== BACKUP_APPLICATION) throw new HttpError(422, 'Backup application identifier is invalid.');
  if (![BACKUP_FORMAT_VERSION, LEGACY_FORMAT_VERSION].includes(String(metadata.format_version))) throw new HttpError(422, `Unsupported backup format version: ${metadata.format_version}`);
  return metadata;
}

function rowsFromWorksheet(sheet, blobMap) {
  const headers = []; sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, column) => { headers[column - 1] = String(cell.value || '').trim(); });
  const rows = [];
  sheet.eachRow({ includeEmpty: false }, (row, number) => {
    if (number === 1) return;
    const output = {}; let populated = false;
    headers.forEach((header, index) => { if (!header) return; const value = importCellValue(row.getCell(index + 1).value, blobMap); output[header] = value; if (value !== null && value !== '') populated = true; });
    if (populated) rows.push(output);
  });
  return rows;
}

async function parseBackupBuffer(buffer) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new HttpError(422, 'The uploaded file is not a valid Excel (.xlsx) backup workbook.');
  }
  const blobMap = blobsFromWorkbook(workbook);
  const metadata = metadataFromWorkbook(workbook, blobMap);
  let tableMap; try { tableMap = JSON.parse(metadata.table_map || '[]'); } catch { throw new HttpError(422, 'Backup table map is invalid.'); }
  if (!Array.isArray(tableMap) || !tableMap.length) throw new HttpError(422, 'Backup contains no database collections.');
  return { metadata, tables: tableMap.map((mapping) => {
    const sheet = workbook.getWorksheet(mapping.sheet); if (!sheet) throw new HttpError(422, `Backup worksheet is missing for collection ${mapping.table}.`);
    return { table: mapping.table, rows: rowsFromWorksheet(sheet, blobMap) };
  }) };
}

async function saveSafetyBackup() {
  const backupDir = getBackupDir();
  await fs.mkdir(backupDir, { recursive: true }); const { buffer } = await backupBuffer();
  const filename = `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.xlsx`; const filepath = path.join(backupDir, filename);
  await fs.writeFile(filepath, buffer); return { filename, filepath };
}

async function restoreBackup(buffer, options = {}) {
  const parsed = await parseBackupBuffer(buffer); const mappings = modelMappings(); const currentTables = new Set(mappings.map((row) => row.table));
  const unknown = parsed.tables.filter((row) => !currentTables.has(row.table)).map((row) => row.table);
  if (unknown.length) throw new HttpError(422, `Backup contains collections that do not exist: ${unknown.join(', ')}`);
  const backupTables = new Set(parsed.tables.map((row) => row.table));
  const missing = [...currentTables].filter((table) => !backupTables.has(table) && !REBUILDABLE_TABLES.has(table));
  if (missing.length) throw new HttpError(422, `Backup is incomplete. Missing collections: ${missing.join(', ')}`);
  const safetyBackup = options.skipSafetyBackup ? null : await saveSafetyBackup();
  const restored = [];
  await database.transaction(async (transaction) => {
    restored.length = 0;
    for (const { model } of mappings) await model.collection.deleteMany({}, { session: transaction.session });
    for (const entry of parsed.tables) {
      const model = mappings.find((row) => row.table === entry.table).model;
      const nullableUniqueFields = Object.entries(model.rawAttributes || {})
        .filter(([, def]) => def?.unique && def?.allowNull !== false)
        .map(([field]) => field);
      const rows = entry.rows.map((row) => {
        const result = {};
        for (const [field, value] of Object.entries(row)) {
          if (field === '_id') continue;
          result[field] = coerceRestoredField(value, field, model);
        }
        for (const field of nullableUniqueFields) {
          if (result[field] === null || result[field] === undefined || (typeof result[field] === 'string' && result[field].trim() === '')) {
            delete result[field];
          }
        }
        return result;
      });
      if (rows.length) await model.collection.insertMany(rows, { session: transaction.session, ordered: true });
      const maxId = rows.reduce((max, row) => Math.max(max, Number(row.id || 0)), 0);
      await database.resetCounter(entry.table, maxId, null, { exact: true });
      restored.push({ table: entry.table, rows: rows.length });
    }
    if (!backupTables.has('purchase_payments')) {
      await database.resetCounter('purchase_payments', 0, null, { exact: true });
      const purchaseModel = mappings.find((row) => row.table === 'purchases').model;
      const paymentModel = mappings.find((row) => row.table === 'purchase_payments').model;
      const purchases = await purchaseModel.collection.find({ paid_amount: { $gt: 0 } }, { session: transaction.session }).toArray();
      let rebuilt = 0;
      for (const purchase of purchases) {
        await paymentModel.create({
          purchase_id: purchase.id, amount: purchase.paid_amount,
          paying_method: purchase.payment_type || 'cash', paid_on: purchase.date,
          note: 'Rebuilt while importing a legacy backup', created_by: purchase.created_by || null,
        }, { transaction });
        rebuilt += 1;
      }
      restored.push({ table: 'purchase_payments', rows: rebuilt, rebuilt: true });
    }
  });
  return { metadata: parsed.metadata, restored, safetyBackup };
}

module.exports = { BACKUP_APPLICATION, BACKUP_FORMAT_VERSION, METADATA_SHEET, BACKUP_DIR, listDatabaseTables, backupBuffer, parseBackupBuffer, restoreBackup };
