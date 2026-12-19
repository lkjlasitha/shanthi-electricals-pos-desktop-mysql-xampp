const test = require('node:test');
const assert = require('node:assert/strict');
const { formatDatabaseError } = require('../src/config/databaseSetup');
const {
  buildSeedlistUriFromSrvRecords,
  connectWithMongoDnsFallback,
  formatMongoError,
  isSrvDnsLookupError,
  parseMongoUri,
  publicMongoTarget,
  redactSecrets,
} = require('../src/config/mongoConnection');

test('formats selection errors with actionable underlying details', () => {
  assert.match(formatDatabaseError({ name: 'MongoServerSelectionError' }), /selection timed out/i);
  assert.match(formatDatabaseError({ name: 'MongooseServerSelectionError' }), /selection timed out/i);
  assert.match(formatDatabaseError({ message: 'connect ECONNREFUSED 127.0.0.1:27017' }), /refused the connection/i);
  assert.match(formatMongoError({ message: 'querySrv ENOTFOUND _mongodb._tcp.bad.test' }, 'mongodb+srv://u:p@bad.test/shop'), /DNS lookup failed.*bad\.test\/shop/i);
  assert.match(formatMongoError({ message: 'self signed certificate in certificate chain' }, 'mongodb://db.test/shop'), /TLS negotiation failed/i);
  assert.match(formatMongoError({ code: 18, message: 'Authentication failed' }, 'mongodb://u:p@db.test/shop'), /rejected the credentials/i);
});

test('parses multi-host and SRV connection targets without exposing credentials', () => {
  assert.deepEqual(parseMongoUri('mongodb://u:p@one:27017,two:27017/shop?replicaSet=rs0'), {
    uri: 'mongodb://u:p@one:27017,two:27017/shop?replicaSet=rs0',
    scheme: 'mongodb',
    hosts: 'one:27017,two:27017',
    database: 'shop',
  });
  assert.equal(publicMongoTarget('mongodb+srv://u:p@cluster.test/electro_pos?retryWrites=true'), 'mongodb+srv://cluster.test/electro_pos');
  assert.doesNotMatch(redactSecrets('failed mongodb://secret:password@db.test/shop?x=1'), /secret|password/);
});

test('rejects common invalid MongoDB URI configurations before connecting', () => {
  assert.throws(() => parseMongoUri('mysql://localhost/shop'), /mongodb:\/\//i);
  assert.throws(() => parseMongoUri('mongodb+srv://cluster.test:27017/shop'), /must not specify a port/i);
  assert.throws(() => parseMongoUri('mongodb+srv://user:<password>@cluster.test/shop'), /placeholder/i);
  assert.throws(() => parseMongoUri('mongodb://db.test/bad%ZZ'), /percent encoding/i);
});

test('expands SRV and TXT records into a standard TLS MongoDB seedlist URI', () => {
  const expanded = buildSeedlistUriFromSrvRecords(
    'mongodb+srv://shanthiPOS:secret%231@shanthaelectricals.pzjeaz6.mongodb.net/electro_pos?appName=shanthaElectricals',
    [
      { priority: 0, weight: 0, port: 27017, name: 'ac-shard-00-01.pzjeaz6.mongodb.net.' },
      { priority: 0, weight: 0, port: 27017, name: 'ac-shard-00-00.pzjeaz6.mongodb.net.' },
    ],
    ['authSource=admin&replicaSet=atlas-xyz-shard-0']
  );
  assert.equal(
    expanded,
    'mongodb://shanthiPOS:secret%231@ac-shard-00-00.pzjeaz6.mongodb.net:27017,ac-shard-00-01.pzjeaz6.mongodb.net:27017/electro_pos?tls=true&authSource=admin&replicaSet=atlas-xyz-shard-0&appName=shanthaElectricals'
  );
  assert.throws(
    () => buildSeedlistUriFromSrvRecords(
      'mongodb+srv://u:p@shanthaelectricals.pzjeaz6.mongodb.net/electro_pos',
      [{ priority: 0, weight: 0, port: 27017, name: 'evil.attacker.example.' }],
      []
    ),
    /does not match parent domain/i
  );
});

test('automatically retries SRV connection with public DNS fallback on querySrv ECONNREFUSED', async () => {
  const attempts = [];
  const srvError = new Error('querySrv ECONNREFUSED _mongodb._tcp.shanthaelectricals.pzjeaz6.mongodb.net');
  assert.equal(isSrvDnsLookupError(srvError), true);

  const result = await connectWithMongoDnsFallback(
    'mongodb+srv://u:p@shanthaelectricals.pzjeaz6.mongodb.net/electro_pos',
    async (resolvedUri) => {
      attempts.push(resolvedUri);
      if (attempts.length === 1) throw srvError;
      return { connected: true, uri: resolvedUri };
    },
    { dnsServers: '' }
  );
  assert.equal(result.connected, true);
  assert.equal(attempts.length, 2);
});
