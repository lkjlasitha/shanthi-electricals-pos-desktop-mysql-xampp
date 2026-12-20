const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');
const { parseMongoUri } = require('../../backend/src/config/mongoConnection');

function getConfigDirectory() {
  return path.join(app.getPath('userData'), 'config');
}

function getConfigPath() {
  return path.join(getConfigDirectory(), 'database.json');
}

function encrypt(value) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('OS credential encryption is not available for this user account.');
  }
  return safeStorage.encryptString(String(value || '')).toString('base64');
}

function decrypt(value) {
  if (!value) return '';
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('OS credential encryption is not available for this user account.');
  }
  return safeStorage.decryptString(Buffer.from(value, 'base64'));
}

function saveDatabaseConfig(config) {
  const configDirectory = getConfigDirectory();
  fs.mkdirSync(configDirectory, { recursive: true });

  const payload = {
    schemaVersion: 2,
    mode: 'mongodb',
    encryptedUri: encrypt(config.uri),
    encryptedJwtSecret: encrypt(config.jwtSecret),
    ...(Array.isArray(config.dnsServers) && config.dnsServers.length ? { dnsServers: config.dnsServers } : {}),
    savedAt: new Date().toISOString(),
  };

  const target = getConfigPath();
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(temporary, target);
  } catch {
    // Fallback for Windows antivirus/file-indexer locks on .tmp rename.
    fs.copyFileSync(temporary, target);
    try { fs.unlinkSync(temporary); } catch { /* best-effort cleanup */ }
  }
  return target;
}

function loadDatabaseConfig() {
  const target = getConfigPath();
  if (!fs.existsSync(target)) return null;
  const saved = JSON.parse(fs.readFileSync(target, 'utf8'));

  if (Number(saved.schemaVersion || 0) !== 2) {
    throw new Error('The saved database configuration format is not supported.');
  }

  return {
    schemaVersion: 2,
    mode: 'mongodb',
    uri: decrypt(saved.encryptedUri),
    jwtSecret: decrypt(saved.encryptedJwtSecret),
    dnsServers: Array.isArray(saved.dnsServers) ? saved.dnsServers : [],
  };
}

function getPublicDatabaseConfig() {
  const config = loadDatabaseConfig();
  if (!config) return null;
  try {
    const parsed = parseMongoUri(config.uri);
    return { mode: 'mongodb', host: parsed.hosts, database: parsed.database || '(default)' };
  } catch { return { mode: 'mongodb', host: 'configured server', database: '(default)' }; }
}

function deleteDatabaseConfig() {
  const target = getConfigPath();
  if (fs.existsSync(target)) fs.unlinkSync(target);
}

module.exports = {
  getConfigDirectory,
  getConfigPath,
  saveDatabaseConfig,
  loadDatabaseConfig,
  getPublicDatabaseConfig,
  deleteDatabaseConfig,
};
