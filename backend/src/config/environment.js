const fs = require('node:fs');
const dns = require('node:dns');
const net = require('node:net');
const path = require('node:path');
const dotenv = require('dotenv');

const backendEnvPath = path.resolve(__dirname, '../../.env');
const projectEnvPath = path.resolve(__dirname, '../../../.env');
const initialEnvironment = new Set(Object.keys(process.env));

function readEnvironmentFile(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, parsed: {}, warnings: [] };
  const text = fs.readFileSync(filePath, 'utf8');
  const parsed = dotenv.parse(text);
  const warnings = [];
  const assignment = text.split(/\r?\n/).find((line) => /^\s*(?:export\s+)?MONGODB_URI\s*=/.test(line));
  if (assignment) {
    const rawValue = assignment.slice(assignment.indexOf('=') + 1).trim();
    if (rawValue && !/^['"]/.test(rawValue) && rawValue.includes('#')) {
      warnings.push('MONGODB_URI contains an unquoted #. dotenv treats it as a comment; quote the value and percent-encode # in credentials as %23.');
    }
  }
  return { exists: true, parsed, warnings };
}

const backendFile = readEnvironmentFile(backendEnvPath);
const projectFile = readEnvironmentFile(projectEnvPath);

// Precedence is: an already-set OS/Electron variable, backend/.env, root .env,
// then the local-development default. Absolute paths keep this independent of cwd.
dotenv.config({ path: backendEnvPath, override: false, quiet: true });
dotenv.config({ path: projectEnvPath, override: false, quiet: true });

const FALLBACK_MONGO_DNS_SERVERS = Object.freeze(['8.8.8.8', '1.1.1.1', '8.8.4.4', '1.0.0.1']);

function parseMongoDnsServers(value) {
  const servers = String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (!servers.length) return [];
  const invalid = servers.find((server) => net.isIP(server) === 0);
  if (invalid) throw new Error(`MONGODB_DNS_SERVERS contains an invalid IP address: ${invalid}`);
  return [...new Set(servers)];
}

function normalizeDnsAddress(entry) {
  const raw = String(entry || '').trim();
  const bracketMatch = /^\[([^\]]+)\](?::\d+)?$/.exec(raw);
  const host = (bracketMatch ? bracketMatch[1] : raw).split('%')[0];
  if (net.isIP(host) !== 0) return host;
  const ipv4PortMatch = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(raw);
  return ipv4PortMatch ? ipv4PortMatch[1] : host;
}

function isUnusableDefaultDnsServer(ip) {
  const normalized = normalizeDnsAddress(ip).toLowerCase();
  return !normalized
    || normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '0.0.0.0'
    || normalized === '::'
    || normalized.startsWith('fec0:');
}

let configuredMongoDnsServers = [];
let autoFallbackDnsApplied = false;
let dnsConfigurationError = null;

function configureProcessDnsServers({ explicitValue = process.env.MONGODB_DNS_SERVERS, forcePublicFallback = false } = {}) {
  const explicitServers = parseMongoDnsServers(explicitValue);
  if (explicitServers.length) {
    dns.setServers(explicitServers);
    configuredMongoDnsServers.splice(0, configuredMongoDnsServers.length, ...explicitServers);
    autoFallbackDnsApplied = false;
    return { servers: [...explicitServers], mode: 'explicit' };
  }

  configuredMongoDnsServers.splice(0, configuredMongoDnsServers.length);
  if (forcePublicFallback) {
    const fallback = [...FALLBACK_MONGO_DNS_SERVERS];
    dns.setServers(fallback);
    autoFallbackDnsApplied = true;
    return { servers: fallback, mode: 'public-fallback' };
  }

  const current = dns.getServers();
  const usableSystemServers = current
    .map(normalizeDnsAddress)
    .filter((ip) => net.isIP(ip) !== 0 && !isUnusableDefaultDnsServer(ip));

  if (!usableSystemServers.length) {
    // On Windows, Node/Electron's c-ares resolver frequently defaults to ['127.0.0.1']
    // or deprecated fec0:: site-local addresses when Windows uses IPv6/DoH adapters,
    // causing `querySrv ECONNREFUSED` for every mongodb+srv:// Atlas connection.
    const fallback = [...FALLBACK_MONGO_DNS_SERVERS];
    dns.setServers(fallback);
    autoFallbackDnsApplied = true;
    return { servers: fallback, mode: 'auto-fallback' };
  }

  const merged = [...new Set([...usableSystemServers, ...FALLBACK_MONGO_DNS_SERVERS])];
  try {
    dns.setServers(merged);
    return { servers: merged, mode: 'system-plus-fallback' };
  } catch {
    return { servers: current, mode: 'system' };
  }
}

try {
  configureProcessDnsServers({ explicitValue: process.env.MONGODB_DNS_SERVERS });
} catch (error) {
  dnsConfigurationError = error;
  dnsConfigurationError.code = 'POS_MONGO_CONFIG';
}

function selectEnvironmentSource(key, initialKeys, backendParsed, projectParsed, currentEnv = {}) {
  if (initialKeys.has(key)) return 'process environment';
  const hasCurrentValue = Object.prototype.hasOwnProperty.call(currentEnv, key) && String(currentEnv[key] || '').trim() !== '';
  if (Object.prototype.hasOwnProperty.call(backendParsed, key)) {
    return hasCurrentValue && currentEnv[key] !== backendParsed[key] ? 'process environment' : 'backend/.env';
  }
  if (Object.prototype.hasOwnProperty.call(projectParsed, key)) {
    return hasCurrentValue && currentEnv[key] !== projectParsed[key] ? 'process environment' : 'project-root .env';
  }
  if (hasCurrentValue) return 'process environment';
  return 'built-in local default';
}

function sourceFor(key) {
  return selectEnvironmentSource(key, initialEnvironment, backendFile.parsed, projectFile.parsed, process.env);
}

function environmentWarnings() {
  const warnings = [...backendFile.warnings, ...projectFile.warnings];
  const backendUri = backendFile.parsed.MONGODB_URI;
  const projectUri = projectFile.parsed.MONGODB_URI;
  if (!initialEnvironment.has('MONGODB_URI') && backendUri && projectUri && backendUri !== projectUri) {
    warnings.push('Both backend/.env and the project-root .env define different MONGODB_URI values; backend/.env takes precedence.');
  }
  if (configuredMongoDnsServers.length) {
    warnings.push(`Node MongoDB DNS override enabled: ${configuredMongoDnsServers.join(', ')}.`);
  } else if (autoFallbackDnsApplied) {
    warnings.push(`Windows local DNS stub lacked usable SRV resolvers; automatic public DNS fallback enabled (${FALLBACK_MONGO_DNS_SERVERS.slice(0, 2).join(', ')}).`);
  }
  return [...new Set(warnings)];
}

module.exports = {
  FALLBACK_MONGO_DNS_SERVERS,
  backendEnvPath,
  projectEnvPath,
  sourceFor,
  environmentWarnings,
  configuredMongoDnsServers,
  configureProcessDnsServers,
  dnsConfigurationError,
  isUnusableDefaultDnsServer,
  parseMongoDnsServers,
  readEnvironmentFile,
  selectEnvironmentSource,
};
