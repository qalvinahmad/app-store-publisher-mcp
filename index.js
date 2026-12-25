#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');

// First match wins: explicit path, .env next to this file, then the location
// used by the older mobile-store-apis setup.
const envPath =
  process.env.MOBILE_STORE_MCP_ENV ||
  [path.join(__dirname, '.env'), path.join(os.homedir(), '.mcp', 'mobile-store-apis', '.env')].find((p) =>
    fs.existsSync(p)
  );
// `quiet` matters: dotenv 17+ logs to stdout, which carries the MCP protocol.
if (envPath) require('dotenv').config({ path: envPath, quiet: true });

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const jwt = require('jsonwebtoken');

function normalizePem(value) {
  if (!value) return '';
  return value.includes('\\n') ? value.replace(/\\n/g, '\n') : value;
}

const samsungConfig = {
  serviceAccountId: process.env.SAMSUNG_SERVICE_ACCOUNT_ID || '',
  privateKey: normalizePem(process.env.SAMSUNG_PRIVATE_KEY || ''),
  iapKeyId: process.env.SAMSUNG_IAP_KEY_ID || '',
  iapPublicKey: normalizePem(process.env.SAMSUNG_IAP_PUBLIC_KEY || '')
};

const appGalleryConfig = {
  clientId: process.env.APPGALLERY_CLIENT_ID || process.env.HUAWEI_CLIENT_ID || '',
  clientSecret: process.env.APPGALLERY_CLIENT_SECRET || process.env.HUAWEI_CLIENT_SECRET || '',
  authBaseUrl: process.env.APPGALLERY_AUTH_BASE_URL || 'https://connect-api.cloud.huawei.com',
  apiBaseUrl: process.env.APPGALLERY_API_BASE_URL || 'https://connect-api.cloud.huawei.com'
};

// Huawei service-account key (JSON from Console > Credentials > Service account keys).
// Tokens from this flow are for Huawei/AGC service APIs; the Publish API only
// accepts Connect API client tokens (client_credentials above).
// A relative path is resolved from the folder of the .env file, not the client's cwd.
const huaweiServiceAccountFile = path.resolve(
  envPath ? path.dirname(path.resolve(envPath)) : __dirname,
  process.env.HUAWEI_SERVICE_ACCOUNT_FILE || 'huawei-service-account.json'
);

// API key for Huawei public APIs (passed as the `key` query parameter).
const huaweiApiKey = process.env.HUAWEI_API_KEY || '';

let huaweiServiceAccountKey = null;

function getHuaweiServiceAccountKey() {
  if (huaweiServiceAccountKey) return huaweiServiceAccountKey;
  if (!fs.existsSync(huaweiServiceAccountFile)) {
    throw new Error(
      `Huawei service account key file not found: ${huaweiServiceAccountFile} (set HUAWEI_SERVICE_ACCOUNT_FILE)`
    );
  }
  huaweiServiceAccountKey = JSON.parse(fs.readFileSync(huaweiServiceAccountFile, 'utf8'));
  return huaweiServiceAccountKey;
}

function assertSamsungConfig() {
  const missing = [];
  if (!samsungConfig.serviceAccountId) missing.push('SAMSUNG_SERVICE_ACCOUNT_ID');
  if (!samsungConfig.privateKey) missing.push('SAMSUNG_PRIVATE_KEY');
  if (missing.length > 0) {
    throw new Error(`Missing Samsung env vars: ${missing.join(', ')}`);
  }
}

function assertSamsungIapConfig() {
  const missing = [];
  if (!samsungConfig.iapKeyId) missing.push('SAMSUNG_IAP_KEY_ID');
  if (!samsungConfig.iapPublicKey) missing.push('SAMSUNG_IAP_PUBLIC_KEY');
  if (missing.length > 0) {
    throw new Error(`Missing Samsung env vars: ${missing.join(', ')}`);
  }
}

function assertAppGalleryConfig() {
  const missing = [];
  if (!appGalleryConfig.clientId) missing.push('APPGALLERY_CLIENT_ID');
  if (!appGalleryConfig.clientSecret) missing.push('APPGALLERY_CLIENT_SECRET');
  if (missing.length > 0) {
    throw new Error(`Missing AppGallery env vars: ${missing.join(', ')}`);
  }
}

// Hosts that may receive the Huawei service-account token or API key.
const HUAWEI_DOMAINS = ['huawei.com', 'hicloud.com', 'dbankcloud.com', 'dbankcloud.cn'];

function assertHuaweiUrl(value) {
  const { protocol, hostname, username, password } = new URL(value);
  const allowed = HUAWEI_DOMAINS.some((d) => hostname === d || hostname.endsWith(`.${d}`));
  if (protocol !== 'https:' || !allowed || username || password) {
    throw new Error(
      `Refused to send Huawei credentials to ${hostname || value}. Use an https URL on: ${HUAWEI_DOMAINS.join(', ')}.`
    );
  }
}

const REQUEST_TIMEOUT_MS = 60000;
const MAX_REDIRECTS = 5;

function appendParam(query, key, value) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) value.forEach((item) => appendParam(query, `${key}[]`, item));
  else if (typeof value === 'object') Object.entries(value).forEach(([k, v]) => appendParam(query, `${key}[${k}]`, v));
  else query.append(key, String(value));
}

// Small wrapper around the built-in fetch. Resolves to { status, data } and
// throws an error with a `response` for any status outside 200-299.
async function request({ method = 'GET', url, params, data, headers = {}, checkUrl }) {
  if (method === 'GET' && data !== undefined) {
    throw new Error('A GET request cannot have a body. Use params instead of data.');
  }
  let target = new URL(url);
  for (const [key, value] of Object.entries(params || {})) appendParam(target.searchParams, key, value);

  const sentHeaders = new Headers(headers);
  if (data === undefined) sentHeaders.delete('content-type');
  const body = data === undefined || typeof data === 'string' ? data : JSON.stringify(data);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  for (let redirects = 0; ; redirects += 1) {
    checkUrl?.(target.href);
    let response;
    let text;
    try {
      response = await fetch(target, { method, headers: sentHeaders, body, signal, redirect: 'manual' });
      text = await response.text();
    } catch (error) {
      if (error.name === 'TimeoutError') throw new Error(`No answer from ${target.hostname} within ${REQUEST_TIMEOUT_MS / 1000} seconds`);
      throw new Error(`Could not reach ${target.hostname}: ${error.cause?.code || error.cause?.message || error.message}`);
    }

    // Only reads follow redirects, so a write is never repeated somewhere else.
    const location = response.headers.get('location');
    if (method === 'GET' && response.status >= 300 && response.status < 400 && location) {
      if (redirects === MAX_REDIRECTS) throw new Error(`Too many redirects from ${target.hostname}`);
      const next = new URL(location, target);
      if (next.origin !== target.origin) sentHeaders.delete('authorization');
      target = next;
      continue;
    }

    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON: return the text as it is.
    }
    const result = { status: response.status, data: parsed };
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { response: result });
    return result;
  }
}

// Configured secrets and live tokens must never reach the client or the log.
function redact(text) {
  const secrets = [
    samsungConfig.privateKey,
    appGalleryConfig.clientSecret,
    huaweiApiKey,
    huaweiServiceAccountKey?.private_key,
    samsungAccessTokenObj?.token,
    appGalleryAccessTokenObj?.token,
    huaweiSaTokenObj?.token
  ];
  let out = String(text);
  for (const secret of secrets) {
    if (!secret) continue;
    for (const form of [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]) {
      out = out.split(form).join('[redacted]');
    }
  }
  return out
    .replace(/("(?:access_?token|refresh_token|client_secret|assertion)"\s*:\s*")[^"]+/gi, '$1[redacted]')
    .replace(/(Bearer\s+)[\w.~+/=-]+/g, '$1[redacted]');
}

function textResult(value) {
  return { content: [{ type: 'text', text: redact(JSON.stringify(value, null, 2) ?? 'Empty response') }] };
}

function errorResult(error, prefix = 'Error') {
  const detail = error.response
    ? `HTTP ${error.response.status} ${JSON.stringify(error.response.data)}`
    : error.message;
  return { content: [{ type: 'text', text: redact(`${prefix}: ${detail}`) }], isError: true };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const LOCAL_READ_ONLY = { ...READ_ONLY, openWorldHint: false };
const CAN_CHANGE_STORE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const WRITE_WARNING =
  'WARNING: POST, PUT, PATCH and DELETE act on the live store account at once. They can change a public listing, ' +
  'submit an app for review, start a rollout or delete data, and there is no undo here. ' +
  'Before any method other than GET, show the user the exact request and get their approval.';

const server = new McpServer({
  name: 'mobile-store-apis',
  version: '1.0.0'
});

let samsungAccessTokenObj = null;
let appGalleryAccessTokenObj = null;

async function getSamsungAccessToken() {
  assertSamsungConfig();

  if (samsungAccessTokenObj && samsungAccessTokenObj.expiresAt > Date.now() + 60000) {
    return samsungAccessTokenObj.token;
  }

  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 1200;
  const signed = jwt.sign(
    { iss: samsungConfig.serviceAccountId, scopes: ['publishing', 'gss'], iat, exp },
    samsungConfig.privateKey,
    { algorithm: 'RS256' }
  );

  const response = await request({
    method: 'POST',
    url: 'https://devapi.samsungapps.com/auth/accessToken',
    data: {},
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${signed}`
    }
  });

  const token = response?.data?.accessToken || response?.data?.createdItem?.accessToken;
  if (!token) {
    throw new Error('Samsung auth succeeded but no access token field was found');
  }

  samsungAccessTokenObj = {
    token,
    expiresAt: Date.now() + 1000 * 60 * 15
  };

  return samsungAccessTokenObj.token;
}

async function getAppGalleryAccessToken() {
  assertAppGalleryConfig();

  if (appGalleryAccessTokenObj && appGalleryAccessTokenObj.expiresAt > Date.now() + 60000) {
    return appGalleryAccessTokenObj.token;
  }

  const response = await request({
    method: 'POST',
    url: `${appGalleryConfig.authBaseUrl}/api/oauth2/v1/token`,
    data: {
      grant_type: 'client_credentials',
      client_id: appGalleryConfig.clientId,
      client_secret: appGalleryConfig.clientSecret
    },
    headers: { 'Content-Type': 'application/json' }
  });

  const token = response?.data?.access_token;
  const expiresIn = Number(response?.data?.expires_in || 3600);

  if (!token) {
    throw new Error(
      `AppGallery auth succeeded but no access_token field was found (fields: ${Object.keys(response.data || {}).join(', ') || 'none'})`
    );
  }

  appGalleryAccessTokenObj = {
    token,
    expiresAt: Date.now() + Math.max(300, expiresIn - 60) * 1000
  };

  return appGalleryAccessTokenObj.token;
}

let huaweiSaTokenObj = null;

// JWT-bearer flow verified 2026-07-02: RS256 works, PS256 is rejected (sub_error 20504).
async function getHuaweiServiceAccountToken() {
  if (huaweiSaTokenObj && huaweiSaTokenObj.expiresAt > Date.now() + 60000) {
    return huaweiSaTokenObj.token;
  }

  const key = getHuaweiServiceAccountKey();
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({ iss: key.sub_account, aud: key.token_uri, iat: now, exp: now + 3600 }, key.private_key, {
    algorithm: 'RS256',
    keyid: key.key_id
  });

  const response = await request({
    method: 'POST',
    url: key.token_uri,
    data: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  });

  const token = response?.data?.access_token;
  const expiresIn = Number(response?.data?.expires_in || 3600);
  if (!token) {
    throw new Error(
      `Huawei service-account auth succeeded but no access_token field was found (fields: ${Object.keys(response.data || {}).join(', ') || 'none'})`
    );
  }

  huaweiSaTokenObj = {
    token,
    expiresAt: Date.now() + Math.max(300, expiresIn - 60) * 1000
  };

  return huaweiSaTokenObj.token;
}

server.registerTool(
  'samsung_get_access_token',
  {
    title: 'Check Samsung sign-in',
    description:
      'Sign in to the Samsung Seller API and report whether it worked. The token itself is kept inside the server and never returned.',
    inputSchema: {},
    annotations: READ_ONLY
  },
  async () => {
    try {
      const token = await getSamsungAccessToken();
      return textResult({
        ok: true,
        serviceAccountId: samsungConfig.serviceAccountId,
        cachedUntil: new Date(samsungAccessTokenObj.expiresAt).toISOString()
      });
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerTool(
  'samsung_get_app_details',
  {
    title: 'Samsung app details',
    description: "Read one app's details (GET /seller/contentInfo). Changes nothing.",
    inputSchema: {
      contentId: z.string().regex(/^\d{12}$/, 'contentId must be exactly 12 digits')
    },
    annotations: READ_ONLY
  },
  async ({ contentId }) => {
    try {
      const token = await getSamsungAccessToken();
      const response = await request({
        url: 'https://devapi.samsungapps.com/seller/contentInfo',
        params: { contentId },
        headers: {
          Authorization: `Bearer ${token}`,
          'service-account-id': samsungConfig.serviceAccountId
        }
      });
      return textResult(response.data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerTool(
  'samsung_api_request',
  {
    title: 'Samsung store request (can publish)',
    description: `Send a request to the Samsung Galaxy Store Developer API, such as GET /seller/contentList or POST /seller/contentSubmit. JSON bodies only; it cannot upload files. ${WRITE_WARNING}`,
    inputSchema: {
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
      endpoint: z.string().startsWith('/'),
      params: z.record(z.string(), z.any()).optional(),
      data: z.record(z.string(), z.any()).optional()
    },
    annotations: CAN_CHANGE_STORE
  },
  async ({ method, endpoint, params, data }) => {
    try {
      const token = await getSamsungAccessToken();
      const response = await request({
        method,
        url: `https://devapi.samsungapps.com${endpoint}`,
        params,
        data,
        headers: {
          Authorization: `Bearer ${token}`,
          'service-account-id': samsungConfig.serviceAccountId,
          'Content-Type': 'application/json'
        }
      });
      return textResult(response.data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerTool(
  'samsung_iap_verify_receipt',
  {
    title: 'Verify Samsung IAP receipt',
    description: 'Verify a Samsung IAP receipt JWT offline with the configured public key.',
    inputSchema: {
      receiptJwt: z.string()
    },
    annotations: LOCAL_READ_ONLY
  },
  async ({ receiptJwt }) => {
    try {
      assertSamsungIapConfig();
      const decoded = jwt.verify(receiptJwt, samsungConfig.iapPublicKey, { algorithms: ['RS256'] });
      const header = jwt.decode(receiptJwt, { complete: true })?.header || {};
      const keyIdMatches = !header.kid || header.kid === samsungConfig.iapKeyId;

      return textResult({
        verified: true,
        keyIdConfigured: samsungConfig.iapKeyId,
        receiptHeaderKid: header.kid || null,
        keyIdMatches,
        payload: decoded
      });
    } catch (error) {
      return errorResult(error, 'Invalid IAP receipt');
    }
  }
);

const appGalleryTokenHandler = async () => {
  try {
    const token = await getAppGalleryAccessToken();
    return textResult({
      ok: true,
      clientId: appGalleryConfig.clientId,
      cachedUntil: new Date(appGalleryAccessTokenObj.expiresAt).toISOString()
    });
  } catch (error) {
    return errorResult(error);
  }
};

const appGalleryRequestSchema = {
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  endpoint: z.string().startsWith('/'),
  params: z.record(z.string(), z.any()).optional(),
  data: z.record(z.string(), z.any()).optional()
};

const appGalleryRequestHandler = async ({ method, endpoint, params, data }) => {
  try {
    const token = await getAppGalleryAccessToken();
    const response = await request({
      method,
      url: `${appGalleryConfig.apiBaseUrl}${endpoint}`,
      params,
      data,
      headers: {
        Authorization: `Bearer ${token}`,
        client_id: appGalleryConfig.clientId,
        'Content-Type': 'application/json'
      }
    });
    return textResult(response.data);
  } catch (error) {
    return errorResult(error);
  }
};

server.registerTool(
  'appgallery_get_access_token',
  {
    title: 'Check AppGallery sign-in',
    description:
      'Sign in to AppGallery Connect with the API client (required for the Publish API) and report whether it worked. The token itself is never returned.',
    inputSchema: {},
    annotations: READ_ONLY
  },
  appGalleryTokenHandler
);

// Alias kept from the old standalone huawei-appgallery-connect MCP so existing workflows keep working.
server.registerTool(
  'huawei_get_access_token',
  {
    title: 'Check AppGallery sign-in (alias)',
    description: 'Alias of appgallery_get_access_token, kept for older setups.',
    inputSchema: {},
    annotations: READ_ONLY
  },
  appGalleryTokenHandler
);

server.registerTool(
  'appgallery_api_request',
  {
    title: 'AppGallery request (can publish)',
    description: `Send a request to the AppGallery Connect API, such as GET /api/publish/v2/app-info or POST /api/publish/v2/app-submit. JSON bodies only; it cannot upload files. ${WRITE_WARNING}`,
    inputSchema: appGalleryRequestSchema,
    annotations: CAN_CHANGE_STORE
  },
  appGalleryRequestHandler
);

// Alias kept from the old standalone huawei-appgallery-connect MCP so existing workflows keep working.
server.registerTool(
  'huawei_api_request',
  {
    title: 'AppGallery request (alias, can publish)',
    description: `Alias of appgallery_api_request, kept for older setups. ${WRITE_WARNING}`,
    inputSchema: appGalleryRequestSchema,
    annotations: CAN_CHANGE_STORE
  },
  appGalleryRequestHandler
);

server.registerTool(
  'huawei_get_service_account_token',
  {
    title: 'Check Huawei service-account sign-in',
    description:
      'Sign in with the Huawei service-account key and report whether it worked. The token itself is never returned. The Publish API does not accept this sign-in; use appgallery_api_request for publishing.',
    inputSchema: {},
    annotations: READ_ONLY
  },
  async () => {
    try {
      const token = await getHuaweiServiceAccountToken();
      const key = getHuaweiServiceAccountKey();
      return textResult({
        ok: true,
        keyId: key.key_id,
        subAccount: key.sub_account,
        cachedUntil: new Date(huaweiSaTokenObj.expiresAt).toISOString()
      });
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerTool(
  'huawei_sa_api_request',
  {
    title: 'Huawei service API request (can change data)',
    description: `Send a request to a Huawei service API with the service-account token. Only https URLs on Huawei domains are accepted. Not for the Publish API. ${WRITE_WARNING}`,
    inputSchema: {
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
      url: z.string().url().describe('Full URL of the Huawei API endpoint'),
      params: z.record(z.string(), z.any()).optional(),
      data: z.record(z.string(), z.any()).optional()
    },
    annotations: CAN_CHANGE_STORE
  },
  async ({ method, url, params, data }) => {
    try {
      assertHuaweiUrl(url);
      const token = await getHuaweiServiceAccountToken();
      const response = await request({
        method,
        url,
        checkUrl: assertHuaweiUrl,
        params,
        data,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });
      return textResult(response.data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerTool(
  'huawei_public_api_request',
  {
    title: 'Huawei public API request (can change data)',
    description: `Send a request to a Huawei public API with the configured API key. Only https URLs on Huawei domains are accepted. ${WRITE_WARNING}`,
    inputSchema: {
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
      url: z.string().url().describe('Full URL of the Huawei public API endpoint'),
      params: z.record(z.string(), z.any()).optional(),
      data: z.record(z.string(), z.any()).optional()
    },
    annotations: CAN_CHANGE_STORE
  },
  async ({ method, url, params, data }) => {
    try {
      if (!huaweiApiKey) throw new Error('HUAWEI_API_KEY is not set in the MCP .env');
      assertHuaweiUrl(url);
      const response = await request({
        method,
        url,
        checkUrl: assertHuaweiUrl,
        params: { ...(params || {}), key: huaweiApiKey },
        data,
        headers: { 'Content-Type': 'application/json' }
      });
      return textResult(response.data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('mobile-store-apis MCP server started');
}

main().catch((error) => {
  console.error(redact(error.stack || error.message));
  process.exit(1);
});
