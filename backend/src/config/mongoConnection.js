const https = require('node:https');
const {
  configureProcessDnsServers,
  parseMongoDnsServers,
} = require('./environment');

const DEFAULT_MONGODB_URI = 'mongodb://127.0.0.1:27017/electro_pos';
const ALLOWED_SRV_TXT_OPTIONS = new Set(['authsource', 'replicaset', 'loadbalanced']);
const DOH_ENDPOINTS = Object.freeze([
  'https://cloudflare-dns.com/dns-query',
  'https://dns.google/resolve',
]);

function configurationError(message) {
  const error = new Error(message);
  error.code = 'POS_MONGO_CONFIG';
  return error;
}

function splitMongoUriParts(uriValue) {
  const uri = String(uriValue || '').trim();
  if (!uri) throw configurationError('MongoDB URI (MONGODB_URI) is empty.');
  const scheme = uri.match(/^(mongodb(?:\+srv)?):\/\//i)?.[1]?.toLowerCase();
  if (!scheme) throw configurationError('MongoDB URI (MONGODB_URI) must begin with mongodb:// or mongodb+srv://.');
  if (/\s/.test(uri)) throw configurationError('MongoDB URI (MONGODB_URI) contains whitespace. Quote the value in .env and remove spaces from the URI.');
  if (/[<>]/.test(uri)) throw configurationError('MongoDB URI (MONGODB_URI) still contains a placeholder such as <password>. Replace every placeholder with its real, percent-encoded value.');

  const remainder = uri.slice(scheme.length + 3);
  const queryIndex = remainder.indexOf('?');
  const slashIndex = remainder.indexOf('/');
  const hasPathSlash = slashIndex !== -1 && (queryIndex === -1 || slashIndex < queryIndex);

  const authority = hasPathSlash
    ? remainder.slice(0, slashIndex)
    : (queryIndex === -1 ? remainder : remainder.slice(0, queryIndex));
  const atIndex = authority.lastIndexOf('@');
  const credentials = atIndex === -1 ? '' : authority.slice(0, atIndex + 1);
  const hosts = authority.slice(atIndex + 1);
  if (!hosts || !/[a-z0-9\[]/i.test(hosts)) throw configurationError('MongoDB URI (MONGODB_URI) does not contain a valid host.');
  if (scheme === 'mongodb+srv' && (hosts.includes(',') || /:\d+$/.test(hosts))) {
    throw configurationError('A mongodb+srv:// URI must contain one DNS hostname and must not specify a port.');
  }

  const encodedDatabase = hasPathSlash
    ? remainder.slice(slashIndex + 1, queryIndex === -1 ? remainder.length : queryIndex)
    : '';
  const rawQuery = queryIndex === -1 ? '' : remainder.slice(queryIndex + 1);
  let database = 'electro_pos';
  if (encodedDatabase) {
    try { database = decodeURIComponent(encodedDatabase); }
    catch { throw configurationError('The database name in MONGODB_URI contains invalid percent encoding.'); }
  }
  if (database.includes('/')) throw configurationError('MONGODB_URI contains an invalid database name.');

  return { uri, scheme, credentials, hosts, database, encodedDatabase, rawQuery };
}

function parseMongoUri(uriValue) {
  const { uri, scheme, hosts, database } = splitMongoUriParts(uriValue);
  return { uri, scheme, hosts, database };
}

function publicMongoTarget(uriValue) {
  try {
    const { scheme, hosts, database } = parseMongoUri(uriValue);
    return `${scheme}://${hosts}/${database}`;
  } catch {
    return 'configured MongoDB server';
  }
}

function redactSecrets(value) {
  let text = String(value || '');
  text = text.replace(/mongodb(?:\+srv)?:\/\/[^\s'"<>]+/gi, (uri) => {
    const firstAuthorityCharacter = uri[uri.indexOf('://') + 3];
    if (!/[a-z0-9\[]/i.test(firstAuthorityCharacter || '')) return uri;
    try { return publicMongoTarget(uri); } catch { return 'mongodb://<redacted>'; }
  });
  text = text.replace(/((?:password|passwd|pwd|token|secret)\s*[=:]\s*)[^\s,;]+/gi, '$1<redacted>');
  return text;
}

function collectMongoErrorMessages(error, messages = [], seen = new Set()) {
  if (!error || (typeof error !== 'object' && typeof error !== 'string') || seen.has(error)) return messages;
  if (typeof error === 'string') { messages.push(error); return messages; }
  seen.add(error);
  if (error.message) messages.push(error.message);
  if (error.cause) collectMongoErrorMessages(error.cause, messages, seen);
  if (error.reason) collectMongoErrorMessages(error.reason, messages, seen);
  const servers = error.servers || error.reason?.servers;
  if (servers instanceof Map) {
    for (const description of servers.values()) collectMongoErrorMessages(description?.error, messages, seen);
  }
  return messages;
}

function technicalDetail(error) {
  const messages = collectMongoErrorMessages(error).map(redactSecrets).filter(Boolean);
  return [...new Set(messages)].slice(0, 3).join(' | ');
}

function formatMongoError(error, uriValue) {
  const detail = technicalDetail(error);
  const searchable = `${error?.name || ''} ${error?.code || ''} ${detail}`;
  const target = publicMongoTarget(uriValue || DEFAULT_MONGODB_URI);
  const suffix = detail ? ` Technical detail: ${detail}` : '';

  if (error?.code === 'POS_MONGO_CONFIG' || /MongoParseError|Invalid connection string/i.test(searchable)) {
    return `Invalid MongoDB configuration: ${detail || error?.message || 'check MONGODB_URI.'}`;
  }
  if (error?.code === 18 || /authentication failed|bad auth|auth failed/i.test(searchable)) {
    return `MongoDB rejected the credentials for ${target}. Verify the database user, password, authSource, and percent-encoding of special characters.${suffix}`;
  }
  if (/querySrv|queryTxt|ENOTFOUND|ENODATA|EAI_AGAIN|DNSHostNotFound/i.test(searchable)) {
    return `MongoDB DNS lookup failed for ${target}. Check the cluster hostname and the Windows/network DNS server.${suffix}`;
  }
  if (/tls|ssl|certificate|self[- ]signed|CERT_|SSL_/i.test(searchable)) {
    return `MongoDB TLS negotiation failed for ${target}. Check the system clock, CA certificate, proxy/antivirus TLS inspection, and URI TLS options.${suffix}`;
  }
  if (/ECONNREFUSED/i.test(searchable)) {
    return `MongoDB refused the connection to ${target}. Confirm the server is running and the host/port is reachable.${suffix}`;
  }
  if (/ETIMEDOUT|timed out|ServerSelectionError/i.test(searchable)) {
    return `MongoDB server selection timed out for ${target}. Check the Atlas network access list/firewall, cluster status, DNS, and TLS settings.${suffix}`;
  }
  return redactSecrets(error?.message || String(error));
}

function isSrvDnsLookupError(error) {
  const detail = collectMongoErrorMessages(error).join(' | ');
  const searchable = `${error?.name || ''} ${error?.code || ''} ${detail}`;
  return /querySrv|queryTxt/i.test(searchable);
}

function isTransientHandshakeError(error) {
  const detail = collectMongoErrorMessages(error).join(' | ');
  const searchable = `${error?.name || ''} ${error?.code || ''} ${detail}`;
  return /ECONNRESET|EPIPE|ECONNABORTED|socket hang up/i.test(searchable);
}

function parseDohTxtData(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const quotedSegments = [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)];
  if (quotedSegments.length) {
    return quotedSegments.map((match) => match[1].replace(/\\"/g, '"')).join('');
  }
  return text;
}

function buildSeedlistUriFromSrvRecords(uriValue, srvRecords = [], txtStrings = []) {
  const parts = splitMongoUriParts(uriValue);
  if (parts.scheme !== 'mongodb+srv') return parts.uri;
  if (!Array.isArray(srvRecords) || !srvRecords.length) {
    throw new Error(`No MongoDB SRV records were returned for ${parts.hosts}.`);
  }

  const srvHost = parts.hosts.toLowerCase().replace(/\.$/, '');
  const labels = srvHost.split('.');
  const requiredSuffix = labels.length >= 3 ? `.${labels.slice(1).join('.')}` : '';

  const normalizedTargets = srvRecords
    .map((record) => ({
      priority: Number(record.priority ?? 0),
      weight: Number(record.weight ?? 0),
      port: Number(record.port || 27017),
      name: String(record.name || '').trim().replace(/\.$/, ''),
    }))
    .filter((record) => record.name && Number.isInteger(record.port) && record.port > 0 && record.port <= 65535);

  if (!normalizedTargets.length) {
    throw new Error(`MongoDB SRV response for ${parts.hosts} did not contain valid host targets.`);
  }

  for (const target of normalizedTargets) {
    const lowerTarget = target.name.toLowerCase();
    if (requiredSuffix && lowerTarget !== srvHost && !lowerTarget.endsWith(requiredSuffix)) {
      throw new Error(`SRV target ${target.name} does not match parent domain of ${parts.hosts}.`);
    }
  }

  normalizedTargets.sort((a, b) => a.priority - b.priority || b.weight - a.weight || a.name.localeCompare(b.name));
  const seedHosts = normalizedTargets.map((record) => `${record.name}:${record.port}`).join(',');

  const userParams = new URLSearchParams(parts.rawQuery);
  const existingKeysLower = new Set([...userParams.keys()].map((key) => key.toLowerCase()));
  const mergedPairs = [];

  if (!existingKeysLower.has('tls') && !existingKeysLower.has('ssl')) {
    mergedPairs.push(['tls', 'true']);
    existingKeysLower.add('tls');
  }

  for (const rawTxt of txtStrings) {
    const txtParams = new URLSearchParams(rawTxt);
    for (const [key, value] of txtParams.entries()) {
      const lower = key.toLowerCase();
      if (ALLOWED_SRV_TXT_OPTIONS.has(lower) && !existingKeysLower.has(lower)) {
        mergedPairs.push([key, value]);
        existingKeysLower.add(lower);
      }
    }
  }

  for (const [key, value] of userParams.entries()) {
    mergedPairs.push([key, value]);
  }

  const finalSearch = new URLSearchParams(mergedPairs).toString();
  const dbPath = parts.encodedDatabase || '';
  return `mongodb://${parts.credentials}${seedHosts}/${dbPath}${finalSearch ? `?${finalSearch}` : ''}`;
}

function queryDohEndpoint(endpoint, name, type, timeoutMs = 4500) {
  const url = `${endpoint}?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`;
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { Accept: 'application/dns-json' },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`DoH HTTP ${res.statusCode} from ${endpoint}`));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (parseError) {
          reject(parseError);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`DoH request timed out (${endpoint})`));
    });
    req.on('error', reject);
  });
}

async function queryDnsOverHttps(name, type) {
  let lastError;
  for (const endpoint of DOH_ENDPOINTS) {
    try {
      const response = await queryDohEndpoint(endpoint, name, type);
      if (Number(response?.Status) === 0 || Array.isArray(response?.Answer)) {
        return response;
      }
      lastError = new Error(`DoH status ${response?.Status} for ${name} (${type})`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error(`DNS-over-HTTPS resolution failed for ${name}`);
}

async function resolveSrvUriViaDoh(uriValue) {
  const parts = splitMongoUriParts(uriValue);
  if (parts.scheme !== 'mongodb+srv') return parts.uri;
  const host = parts.hosts.replace(/\.$/, '');

  const [srvResponse, txtResponse] = await Promise.all([
    queryDnsOverHttps(`_mongodb._tcp.${host}`, 'SRV'),
    queryDnsOverHttps(host, 'TXT').catch(() => ({ Answer: [] })),
  ]);

  const srvAnswers = (srvResponse?.Answer || [])
    .filter((entry) => Number(entry.type) === 33 && entry.data)
    .map((entry) => {
      const tokens = String(entry.data).trim().split(/\s+/);
      if (tokens.length < 4) return null;
      return {
        priority: Number(tokens[0]),
        weight: Number(tokens[1]),
        port: Number(tokens[2]),
        name: tokens[3].replace(/\.$/, ''),
      };
    })
    .filter(Boolean);

  const txtStrings = (txtResponse?.Answer || [])
    .filter((entry) => Number(entry.type) === 16 && entry.data)
    .map((entry) => parseDohTxtData(entry.data))
    .filter(Boolean);

  return buildSeedlistUriFromSrvRecords(parts.uri, srvAnswers, txtStrings);
}

async function connectWithMongoDnsFallback(uriValue, connectFn, { dnsServers } = {}) {
  const parsed = parseMongoUri(uriValue);
  const explicitValue = dnsServers !== undefined ? dnsServers : process.env.MONGODB_DNS_SERVERS;
  const explicitServers = Array.isArray(explicitValue)
    ? parseMongoDnsServers(explicitValue.join(','))
    : parseMongoDnsServers(explicitValue);

  configureProcessDnsServers({
    explicitValue: explicitServers.join(','),
  });

  const runConnectWithTransientRetry = async (targetUri) => {
    try {
      return await connectFn(targetUri);
    } catch (error) {
      if (!isTransientHandshakeError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return connectFn(targetUri);
    }
  };

  try {
    return await runConnectWithTransientRetry(parsed.uri);
  } catch (firstError) {
    if (parsed.scheme !== 'mongodb+srv' || !isSrvDnsLookupError(firstError)) {
      throw firstError;
    }

    let latestError = firstError;

    // Tier 2: If no explicit custom DNS servers were pinned, retry with public DNS
    // resolvers in case a local router/ISP DNS server refused SRV/TXT queries.
    if (!explicitServers.length) {
      try {
        configureProcessDnsServers({ explicitValue: '', forcePublicFallback: true });
        return await runConnectWithTransientRetry(parsed.uri);
      } catch (publicDnsError) {
        latestError = publicDnsError;
        if (!isSrvDnsLookupError(publicDnsError)) throw publicDnsError;
      }
    }

    // Tier 3: If UDP/TCP port 53 is blocked or intercepted on the network, resolve
    // SRV + TXT records over HTTPS (port 443) and connect with the expanded seedlist URI.
    try {
      const expandedUri = await resolveSrvUriViaDoh(parsed.uri);
      return await runConnectWithTransientRetry(expandedUri);
    } catch (dohError) {
      if (!isSrvDnsLookupError(dohError) && !/DoH|No MongoDB SRV records/i.test(dohError?.message || '')) {
        throw dohError;
      }
      throw latestError;
    }
  }
}

module.exports = {
  DEFAULT_MONGODB_URI,
  buildSeedlistUriFromSrvRecords,
  collectMongoErrorMessages,
  connectWithMongoDnsFallback,
  formatMongoError,
  isSrvDnsLookupError,
  parseMongoUri,
  publicMongoTarget,
  redactSecrets,
  resolveSrvUriViaDoh,
};
