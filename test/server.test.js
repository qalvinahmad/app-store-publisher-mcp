const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const root = path.join(__dirname, '..');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const line = (pem) => pem.trim().replace(/\n/g, '\\n');

const FULL = {
  SAMSUNG_SERVICE_ACCOUNT_ID: 'sample-account',
  SAMSUNG_PRIVATE_KEY: line(privateKey),
  SAMSUNG_IAP_KEY_ID: 'sample-kid',
  SAMSUNG_IAP_PUBLIC_KEY: line(publicKey),
  APPGALLERY_CLIENT_ID: 'sample-client',
  APPGALLERY_CLIENT_SECRET: 'sample-client-secret',
  HUAWEI_SERVICE_ACCOUNT_FILE: './sa.json',
  HUAWEI_API_KEY: 'sample-api-key'
};
const SECRETS = ['sample-client-secret', 'sample-api-key', 'sample-samsung-token', 'sample-agc-token', 'sample-sa-token', 'PRIVATE KEY'];

async function withServer(settings, run, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-mcp-'));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, Object.entries(settings).map(([k, v]) => `${k}="${v}"`).join('\n'));
  fs.writeFileSync(
    path.join(dir, 'sa.json'),
    JSON.stringify({ key_id: 'k', sub_account: 's', private_key: privateKey, token_uri: 'https://oauth-login.cloud.huawei.com/oauth2/v3/token' })
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--require', path.join(__dirname, 'mock-fetch.js'), path.join(root, 'index.js')],
    env: { PATH: process.env.PATH, MOBILE_STORE_MCP_ENV: envFile, ...extraEnv },
    stderr: 'pipe'
  });
  let log = '';
  transport.stderr.on('data', (d) => (log += d));
  const protocolErrors = [];
  const client = new Client({ name: 'test', version: '1.0.0' });
  client.onerror = (e) => protocolErrors.push(e.message);
  await client.connect(transport);
  let out = '';
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    out += res.content[0].text;
    return { text: res.content[0].text, isError: !!res.isError };
  };
  try {
    await run({ client, call, all: () => out + log });
    assert.deepEqual(protocolErrors, [], 'only protocol messages may be written to stdout');
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('lists 11 tools and marks the ones that can publish', () =>
  withServer(FULL, async ({ client }) => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 11);
    const risky = tools.filter((t) => t.annotations.destructiveHint);
    assert.deepEqual(risky.map((t) => t.name).sort(), [
      'appgallery_api_request', 'huawei_api_request', 'huawei_public_api_request', 'huawei_sa_api_request', 'samsung_api_request'
    ]);
    for (const t of risky) assert.match(t.description, /WARNING: .*approval/);
  }));

test('every tool answers, and no credential reaches the output or log', () =>
  withServer(FULL, async ({ call, all }) => {
    const receiptJwt = jwt.sign({ orderId: 'SAMPLE-1' }, privateKey, { algorithm: 'RS256', keyid: 'sample-kid' });
    const huawei = 'https://connect-api.cloud.huawei.com/sample';
    for (const [name, args] of [
      ['samsung_get_access_token'],
      ['samsung_get_app_details', { contentId: '000000000001' }],
      ['samsung_api_request', { method: 'POST', endpoint: '/seller/contentSubmit', data: { contentId: '000000000001' } }],
      ['samsung_iap_verify_receipt', { receiptJwt }],
      ['appgallery_get_access_token'],
      ['huawei_get_access_token'],
      ['appgallery_api_request', { method: 'GET', endpoint: '/api/publish/v2/app-info', params: { appId: '1' } }],
      ['huawei_api_request', { method: 'POST', endpoint: '/api/publish/v2/app-submit', params: { appId: '1' } }],
      ['huawei_get_service_account_token'],
      ['huawei_sa_api_request', { method: 'GET', url: huawei }],
      ['huawei_public_api_request', { method: 'GET', url: huawei }]
    ]) {
      const res = await call(name, args);
      assert.equal(res.isError, false, `${name}: ${res.text}`);
    }
    for (const s of SECRETS) assert.ok(!all().includes(s), `leaked ${s}`);
  }));

test('refuses to send Huawei credentials to other hosts', () =>
  withServer(FULL, async ({ call, all }) => {
    for (const url of ['https://example.com/x', 'https://huawei.com.example.com/x', 'http://connect-api.cloud.huawei.com/x']) {
      for (const name of ['huawei_sa_api_request', 'huawei_public_api_request']) {
        const res = await call(name, { method: 'GET', url });
        assert.equal(res.isError, true);
        assert.match(res.text, /Refused to send/);
      }
    }
    assert.ok(!all().includes('[mock]'), 'no request may leave the server');
  }));

test('redirects cannot carry Huawei credentials to other hosts', () =>
  withServer(FULL, async ({ call, all }) => {
    const base = 'https://connect-api.cloud.huawei.com';
    for (const name of ['huawei_sa_api_request', 'huawei_public_api_request']) {
      const away = await call(name, { method: 'GET', url: `${base}/redirect-away` });
      assert.match(away.text, /Refused to send .*example\.com/);
      const inside = await call(name, { method: 'GET', url: `${base}/redirect-inside` });
      assert.equal(inside.isError, false, inside.text);
      const write = await call(name, { method: 'POST', url: `${base}/redirect-inside`, data: {} });
      assert.match(write.text, /HTTP 302/);
    }
    assert.ok(!all().includes('GET https://example.com'));
  }));

test('sends query parameters and JSON bodies, and refuses a body on GET', () =>
  withServer(FULL, async ({ call }) => {
    const sent = await call('appgallery_api_request', {
      method: 'PUT', endpoint: '/echo?a=1', params: { appId: 'x y', langs: ['en', 'id'], skip: null }, data: { name: 'Sample' }
    });
    const { url, body, type } = JSON.parse(sent.text).echoed;
    assert.deepEqual([...new URL(url).searchParams], [['a', '1'], ['appId', 'x y'], ['langs[]', 'en'], ['langs[]', 'id']]);
    assert.deepEqual(JSON.parse(body), { name: 'Sample' });
    assert.equal(type, 'application/json');
    const refused = await call('samsung_api_request', { method: 'GET', endpoint: '/seller/contentList', data: { a: 1 } });
    assert.match(refused.text, /GET request cannot have a body/);
  }));

test('Samsung publishing works without IAP settings, and the reverse', async () => {
  const { SAMSUNG_IAP_KEY_ID, SAMSUNG_IAP_PUBLIC_KEY, ...publishOnly } = FULL;
  await withServer(publishOnly, async ({ call }) => {
    assert.equal((await call('samsung_get_access_token')).isError, false);
    assert.match((await call('samsung_iap_verify_receipt', { receiptJwt: 'x' })).text, /SAMSUNG_IAP_KEY_ID/);
  });
  await withServer({ SAMSUNG_IAP_KEY_ID, SAMSUNG_IAP_PUBLIC_KEY }, async ({ call }) => {
    const receiptJwt = jwt.sign({ orderId: 'SAMPLE-1' }, privateKey, { algorithm: 'RS256' });
    assert.equal((await call('samsung_iap_verify_receipt', { receiptJwt })).isError, false);
  });
});

test('a sign-in error that echoes the request is masked', () =>
  withServer(FULL, async ({ call }) => {
    const res = await call('appgallery_api_request', { method: 'GET', endpoint: '/api/publish/v2/app-info' });
    assert.equal(res.isError, true);
    assert.match(res.text, /HTTP 400/);
    assert.ok(!res.text.includes('sample-client-secret'));
  }, { MOCK_MODE: 'echo' }));

test('a forged receipt is rejected', () =>
  withServer(FULL, async ({ call }) => {
    const receiptJwt = jwt.sign({ orderId: 'x' }, 'another-key');
    assert.equal((await call('samsung_iap_verify_receipt', { receiptJwt })).isError, true);
  }));

test('reads .env next to index.js, as the README says', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-env-'));
  fs.copyFileSync(path.join(root, 'index.js'), path.join(dir, 'index.js'));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(dir, '.env'), 'APPGALLERY_CLIENT_ID=from-local-env\n');
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'appgallery_get_access_token', arguments: {} } }
  ].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const { spawnSync } = require('node:child_process');
  const res = spawnSync(process.execPath, [path.join(dir, 'index.js')], { input, env: { PATH: process.env.PATH, HOME: dir }, encoding: 'utf8', timeout: 10000 });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(res.stdout, /Missing AppGallery env vars: APPGALLERY_CLIENT_SECRET"/);
});
