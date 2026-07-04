const os = require('os');
const path = require('path');

const envPath = process.env.MOBILE_STORE_MCP_ENV || path.join(os.homedir(), '.mcp', 'mobile-store-apis', '.env');
require('dotenv').config({ path: envPath });

const fs = require('fs');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const axios = require('axios');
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
const huaweiServiceAccountFile =
  process.env.HUAWEI_SERVICE_ACCOUNT_FILE || path.join(__dirname, 'huawei-service-account.json');

// API key for Huawei public APIs (passed as the `key` query parameter).
const huaweiApiKey = process.env.HUAWEI_API_KEY || '';

let huaweiServiceAccountKey = null;

function getHuaweiServiceAccountKey() {
  if (huaweiServiceAccountKey) return huaweiServiceAccountKey;
  if (!fs.existsSync(huaweiServiceAccountFile)) {
    throw new Error(`Huawei service account key file not found: ${huaweiServiceAccountFile} (set HUAWEI_SERVICE_ACCOUNT_FILE)`);
  }
  huaweiServiceAccountKey = JSON.parse(fs.readFileSync(huaweiServiceAccountFile, 'utf8'));
  return huaweiServiceAccountKey;
}

function assertSamsungConfig() {
  const missing = [];
  if (!samsungConfig.serviceAccountId) missing.push('SAMSUNG_SERVICE_ACCOUNT_ID');
  if (!samsungConfig.privateKey) missing.push('SAMSUNG_PRIVATE_KEY');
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

  const response = await axios.post(
    'https://devapi.samsungapps.com/auth/accessToken',
    {},
    {
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${signed}`
      }
    }
  );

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

  const response = await axios.post(
    `${appGalleryConfig.authBaseUrl}/api/oauth2/v1/token`,
    {
      grant_type: 'client_credentials',
      client_id: appGalleryConfig.clientId,
      client_secret: appGalleryConfig.clientSecret
    },
    {
      headers: {
        'Content-Type': 'application/json'
      }
    }
  );

  const token = response?.data?.access_token;
  const expiresIn = Number(response?.data?.expires_in || 3600);

  if (!token) {
    throw new Error(`AppGallery auth succeeded but no access_token field was found: ${JSON.stringify(response.data)}`);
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
  const assertion = jwt.sign(
    { iss: key.sub_account, aud: key.token_uri, iat: now, exp: now + 3600 },
    key.private_key,
    { algorithm: 'RS256', keyid: key.key_id }
  );

  const response = await axios.post(
    key.token_uri,
    new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );

  const token = response?.data?.access_token;
  const expiresIn = Number(response?.data?.expires_in || 3600);
  if (!token) {
    throw new Error(`Huawei service-account auth succeeded but no access_token field was found: ${JSON.stringify(response.data)}`);
  }

  huaweiSaTokenObj = {
    token,
    expiresAt: Date.now() + Math.max(300, expiresIn - 60) * 1000
  };

  return huaweiSaTokenObj.token;
}

server.tool(
  'samsung_get_access_token',
  'Generate/refresh Samsung Seller API access token',
  {},
  async () => {
    try {
      const token = await getSamsungAccessToken();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                serviceAccountId: samsungConfig.serviceAccountId,
                tokenPreview: `${token.slice(0, 14)}...${token.slice(-10)}`,
                cachedUntil: new Date(samsungAccessTokenObj.expiresAt).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true };
    }
  }
);

server.tool(
  'samsung_get_app_details',
  "View Seller's App Details (GET /seller/contentInfo)",
  {
    contentId: z.string().regex(/^\d{12}$/, 'contentId must be exactly 12 digits')
  },
  async ({ contentId }) => {
    try {
      const token = await getSamsungAccessToken();
      const response = await axios.get('https://devapi.samsungapps.com/seller/contentInfo', {
        params: { contentId },
        headers: {
          Authorization: `Bearer ${token}`,
          'service-account-id': samsungConfig.serviceAccountId
        }
      });
      return { content: [{ type: 'text', text: JSON.stringify(response.data, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `Error: ${error.response ? JSON.stringify(error.response.data) : error.message}` }],
        isError: true
      };
    }
  }
);

server.tool(
  'samsung_api_request',
  'Make a request to the Samsung Galaxy Store Developer API',
  {
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    endpoint: z.string().startsWith('/'),
    params: z.record(z.string(), z.any()).optional(),
    data: z.record(z.string(), z.any()).optional()
  },
  async ({ method, endpoint, params, data }) => {
    try {
      const token = await getSamsungAccessToken();
      const response = await axios({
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
      return { content: [{ type: 'text', text: JSON.stringify(response.data, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `Error: ${error.response ? JSON.stringify(error.response.data) : error.message}` }],
        isError: true
      };
    }
  }
);

server.tool(
  'samsung_iap_verify_receipt',
  'Verify Samsung IAP receipt JWT using configured public key',
  {
    receiptJwt: z.string()
  },
  async ({ receiptJwt }) => {
    try {
      assertSamsungConfig();
      const decoded = jwt.verify(receiptJwt, samsungConfig.iapPublicKey, { algorithms: ['RS256'] });
      const header = jwt.decode(receiptJwt, { complete: true })?.header || {};
      const keyIdMatches = !header.kid || header.kid === samsungConfig.iapKeyId;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                verified: true,
                keyIdConfigured: samsungConfig.iapKeyId,
                receiptHeaderKid: header.kid || null,
                keyIdMatches,
                payload: decoded
              },
              null,
              2
            )
          }
        ]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Invalid IAP Receipt: ${error.message}` }], isError: true };
    }
  }
);

const appGalleryTokenHandler = async () => {
    try {
      const token = await getAppGalleryAccessToken();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                clientId: appGalleryConfig.clientId,
                tokenPreview: `${token.slice(0, 14)}...${token.slice(-10)}`,
                cachedUntil: new Date(appGalleryAccessTokenObj.expiresAt).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true };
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
    const response = await axios({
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
    return { content: [{ type: 'text', text: JSON.stringify(response.data, null, 2) }] };
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Error: ${error.response ? JSON.stringify(error.response.data) : error.message}` }],
      isError: true
    };
  }
};

server.tool(
  'appgallery_get_access_token',
  'Generate/refresh AppGallery Connect API access token (client_credentials — required for the Publish API)',
  {},
  appGalleryTokenHandler
);

// Alias kept from the old standalone huawei-appgallery-connect MCP so existing workflows keep working.
server.tool(
  'huawei_get_access_token',
  'Alias of appgallery_get_access_token (kept from the old huawei-appgallery-connect MCP)',
  {},
  appGalleryTokenHandler
);

server.tool(
  'appgallery_api_request',
  'Make a request to AppGallery Connect API using the client OAuth token (use this for /api/publish/v2/* endpoints)',
  appGalleryRequestSchema,
  appGalleryRequestHandler
);

// Alias kept from the old standalone huawei-appgallery-connect MCP so existing workflows keep working.
server.tool(
  'huawei_api_request',
  'Alias of appgallery_api_request (kept from the old huawei-appgallery-connect MCP)',
  appGalleryRequestSchema,
  appGalleryRequestHandler
);

server.tool(
  'huawei_get_service_account_token',
  'Generate/refresh a Huawei service-account token (JWT RS256 jwt-bearer, key file from Console > Credentials > Service account keys). NOT accepted by the Publish API — use appgallery_api_request for publishing.',
  {},
  async () => {
    try {
      const token = await getHuaweiServiceAccountToken();
      const key = getHuaweiServiceAccountKey();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                keyId: key.key_id,
                subAccount: key.sub_account,
                tokenPreview: `${token.slice(0, 14)}...${token.slice(-10)}`,
                cachedUntil: new Date(huaweiSaTokenObj.expiresAt).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true };
    }
  }
);

server.tool(
  'huawei_sa_api_request',
  'Make a request to a Huawei/AGC service API using the service-account Bearer token (for APIs that accept service-account auth; the Publish API does not)',
  {
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    url: z.string().url().describe('Full URL of the Huawei API endpoint'),
    params: z.record(z.string(), z.any()).optional(),
    data: z.record(z.string(), z.any()).optional()
  },
  async ({ method, url, params, data }) => {
    try {
      const token = await getHuaweiServiceAccountToken();
      const response = await axios({
        method,
        url,
        params,
        data,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });
      return { content: [{ type: 'text', text: JSON.stringify(response.data, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `Error: ${error.response ? JSON.stringify(error.response.data) : error.message}` }],
        isError: true
      };
    }
  }
);

server.tool(
  'huawei_public_api_request',
  'Make a request to a Huawei public API using the configured API key (sent as the `key` query parameter)',
  {
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    url: z.string().url().describe('Full URL of the Huawei public API endpoint'),
    params: z.record(z.string(), z.any()).optional(),
    data: z.record(z.string(), z.any()).optional()
  },
  async ({ method, url, params, data }) => {
    try {
      if (!huaweiApiKey) throw new Error('HUAWEI_API_KEY is not set in the MCP .env');
      const response = await axios({
        method,
        url,
        params: { ...(params || {}), key: huaweiApiKey },
        data,
        headers: { 'Content-Type': 'application/json' }
      });
      return { content: [{ type: 'text', text: JSON.stringify(response.data, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `Error: ${error.response ? JSON.stringify(error.response.data) : error.message}` }],
        isError: true
      };
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('mobile-store-apis MCP server started');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
