
# App Store Publishing APIs

Server-to-server publishing APIs for 7 alternative Android app stores. Auth details, base URLs, flows, and hard limitations per store. All info verified against official documentation on 2026-07-02 — re-check the linked docs if something fails, APIs change.

**Automation support at a glance:**

| Store | API? | Auth | Can create new app? | AAB? |
|---|---|---|---|---|
| Samsung Galaxy Store | ✅ Full | JWT service account → access token | ❌ (Seller Portal first) | ✅ |
| Huawei AppGallery | ✅ Full | client_id + secret → OAuth token | ❌ (AGC first) | ✅ |
| RuStore | ✅ Full | RSA-SHA512 signature → JWE token | ✅ (draft version) | ✅ (1 per version) |
| Amazon Appstore | ✅ Updates only | LWA OAuth client_credentials | ❌ (console first) | ❌ APK only |
| vivo | ✅ Full | HMAC-SHA256 signed params | ✅ (`app.create`) | ❌ APK/OBB |
| OPPO (international) | ❌ console only | — | — | — |
| APKPure | ❌ console only | — | — | — |

---

## 1. Samsung Galaxy Store — Content Publish API

Docs: https://developer.samsung.com/galaxy-store/galaxy-store-developer-api/content-publish-api/overview.html
Reference: https://developer.samsung.com/galaxy-store/galaxy-store-developer-api/content-publish-api/reference.html

- **Base URL:** `https://devapi.samsungapps.com/`
- **Prerequisites:** Seller Portal account with **commercial seller status**; app already registered in Seller Portal (API cannot register new apps).
- **Auth flow:**
  1. Seller Portal → Assistance → API Service → create a **service account** → download private key, note service-account ID.
  2. Build a JWT (RS256, signed with the private key; `iss` = service-account ID, scopes `["publishing"]`, plus `"gss"` for the statistics API; `exp` at most 20 minutes after `iat`).
  3. `POST /auth/accessToken` with `Authorization: Bearer <JWT>` → access token.
  4. Every call needs headers `Authorization: Bearer <access_token>` **and** `service-account-id: <id>`.
- **Main endpoints:** `GET /seller/contentList` (app list), `GET /seller/contentInfo` (details), `POST /seller/contentUpdate` (metadata), `POST /seller/createUploadSessionId` then `POST /galaxyapi/fileUpload` (binary/asset upload), `POST /seller/v2/content/binary` (attach binary), `POST /seller/contentSubmit` (submit review).
- Also supports staged rollout, closed beta, and replying to reviews.

## 2. Huawei AppGallery — Connect Publishing API

Docs: https://developer.huawei.com/consumer/en/doc/AppGallery-connect-Guides/agcapi-publish_api_overview-0000001111685332

- **Base URL:** `https://connect-api.cloud.huawei.com/api/`
- **Prerequisites:** app already created in AppGallery Connect.

### Huawei has 4 credential types — pick the right one

All four are issued from developer.huawei.com → Console → Credentials (verified live 2026-07-02):

| Credential | Where | Use for | Publish API? |
|---|---|---|---|
| Connect API client (`client_credentials`) | AGC → Users and permissions → API key → Connect API | **Publishing API** (`/api/publish/v2/*`) | ✅ the ONLY one that works |
| Service account key (JSON) | Console → Credentials → Service account keys | Other Huawei/AGC service APIs (JWT-bearer) | ❌ rejected: 205524993 "client token auth failed" |
| API key | Console → Credentials → API keys | Huawei public APIs, passed as `key=` query param | ❌ |
| OAuth 2.0 client ID | Console → Credentials → OAuth 2.0 client IDs | End-user sign-in (Account Kit) per app | ❌ |

### Auth flow — Connect API client (for publishing)

1. AGC → Users and permissions → API key → **Connect API** → Create client. **Set Project = N/A** (team-level) — otherwise every call returns 403.
2. `POST /api/oauth2/v1/token` with **JSON body** `{grant_type: "client_credentials", client_id, client_secret}` → access token (~48 h). Form-urlencoded body fails with an empty error — must be JSON.
3. Headers on every call: `Authorization: Bearer <token>` **and** `client_id: <id>`.

### Auth flow — Service account key (for non-publish Huawei APIs)

The JSON file contains `project_id`, `key_id`, `private_key`, `sub_account`, `token_uri`.

1. Build JWT: `{iss: sub_account, aud: token_uri, iat, exp: iat+3600}`, header `kid: key_id`, **algorithm RS256** — PS256 is rejected (`sub_error 20504`).
2. `POST <token_uri>` (`https://oauth-login.cloud.huawei.com/oauth2/v3/token`) form-urlencoded: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<jwt>` → access token (3600 s).

```js
const assertion = jwt.sign(
  { iss: key.sub_account, aud: key.token_uri, iat: now, exp: now + 3600 },
  key.private_key,
  { algorithm: 'RS256', keyid: key.key_id }
);
```

### Where to store the credentials

- **Connect API client (publishing):** `.env` → `APPGALLERY_CLIENT_ID` / `APPGALLERY_CLIENT_SECRET`.
- **Service account key:** download the JSON from the console and point `HUAWEI_SERVICE_ACCOUNT_FILE` at it.
- **API key:** `.env` → `HUAWEI_API_KEY`. Restrict it in the console before production use.
- **OAuth 2.0 client:** only needed for end-user sign-in flows; keep the secret in the console.

### Publish flow

1. `GET /publish/v2/upload-url` (per file suffix) → upload URL + authCode.
2. `POST` multipart file to that URL (chunked upload available for big APK/AAB).
3. `PUT /publish/v2/app-file-info` — bind uploaded file to the app version.
4. `PUT /publish/v2/app-info` — update listing metadata (optional).
5. `POST /publish/v2/app-submit?appId=<id>` — submit for review.
- Supports APK **and** AAB, phased release, icons/screenshots/videos via same upload mechanism.
- Useful lookup: `GET /publish/v2/appid-list?packageName=<pkg>` → appId, then `GET /publish/v2/app-info?appId=<id>` for status (`releaseState` is a numeric enum that Huawei does not document publicly).

## 3. RuStore — Public API

Docs: https://www.rustore.ru/help/en/work-with-rustore-api
Gradle plugin (unofficial, works well in CI): https://github.com/cianru/rustore-publish-gradle-plugin

- **Base URL:** `https://public-api.rustore.ru`
- **Auth flow:**
  1. RuStore Console → generate API key → you get `keyId` + RSA private key.
  2. Signature = RSA-SHA512 over `keyId + timestamp` (ISO timestamp, valid ≤ 60 s).
  3. `POST /public/auth` with `{keyId, timestamp, signature}` → **JWE token, valid 15 minutes**.
  4. Header on all calls: `Public-Token: <token>`.
- **Publish flow:**
  1. `POST /public/v1/application/{packageName}/version` — create version draft (metadata in body). **Drafts cannot be edited — only deleted and recreated.**
  2. `POST /public/v1/application/{packageName}/version/{versionId}/apk?servicesType=Unknown&isMainApk=true` — multipart `file=@app.apk`. AAB endpoint: `.../aab`.
  3. Upload icon/screenshots via the image endpoints.
  4. `POST /public/v1/application/{packageName}/version/{versionId}/commit` — submit for moderation.
- **Limits:** max 1 AAB **or** up to 10 APKs per version; `isMainApk` required; HMS vs GMS builds distinguished via `servicesType`.

## 4. Amazon Appstore — App Submission API

Docs: https://developer.amazon.com/docs/app-submission-api/overview.html
Auth: https://developer.amazon.com/docs/app-submission-api/auth.html

- **Base URL:** `https://developer.amazon.com/api/appstore/v1/`
- **Auth flow (Login with Amazon):**
  1. Developer Console → create LWA **security profile** → client_id + client_secret; attach it to the Appstore API.
  2. `POST https://api.amazon.com/auth/o2/token` with `grant_type=client_credentials&scope=appstore::apps:readwrite` → access token.
- **Edit-based flow (same pattern as Google Play):**
  1. `POST /applications/{appId}/edits` — create an Edit (only **one open Edit** per app).
  2. Upload/replace APK: `POST|PUT /applications/{appId}/edits/{editId}/apks`.
  3. Update listings/assets: `PUT .../edits/{editId}/listings/{lang}`, images/videos endpoints.
  4. `POST .../edits/{editId}/commit` — submit.
- **Hard limits:** ❌ no AAB support; ❌ cannot create a new app (first version must go through the console); pricing, availability, content rating, and DRM are console-only.

## 5. vivo — Developers Open API

Docs: PDF only — https://exbps-vivofs-asia.vivoglobal.com/ZDDi1WlyKt3GqD2d/developer/common/2023/3/3/816230920062238720.pdf

- **Single endpoint, RPC style:** `POST https://developer-api.vivo.com/router/rest` — the `method` param selects the operation. UTF-8, form-encoded (multipart when uploading files).
- **Getting keys:** access key + access secret are assigned on the vivo Developers platform (https://developer.vivo.com) — request them via vivo's BD team contact.

### Credentials

Stored as env vars — **never hardcode in this repo**:

```
VIVO_ACCESS_KEY=<access key>
VIVO_ACCESS_SECRET=<access secret>
```

Request the key pair from vivo's BD team, then keep it in your local `.env` only.

### Public request parameters (required on EVERY call)

| Param | Value |
|---|---|
| `access_key` | assigned key |
| `timestamp` | current time in **milliseconds** |
| `sign` | signature (see below) |
| `target_app_key` | `"developer"` |
| `method` | interface name, e.g. `app.upload.apk` |
| `sign_method` | `"hmac-sha256"` (or `"md5"`) |
| `version` | `"1.0"` |
| `format` | `"json"` |

### Signature

1. Take **all** request params (public + business, excluding `sign` and file bodies).
2. Sort by key ASCII ascending; join as `key=value` pairs with `&`.
3. `sign = lowercase hex( HMAC-SHA256(joined_string, access_secret) )`.

Node.js example:

```js
const crypto = require('crypto');
function vivoSign(params, accessSecret) {
  const str = Object.keys(params).sort()
    .map(k => `${k}=${params[k]}`).join('&');
  return crypto.createHmac('sha256', accessSecret).update(str, 'utf8').digest('hex');
}
const params = {
  access_key: process.env.VIVO_ACCESS_KEY,
  timestamp: Date.now().toString(),
  method: 'app.detail',
  version: '1.0',
  sign_method: 'hmac-sha256',
  format: 'json',
  target_app_key: 'developer',
  packageName: 'com.example.app',
};
params.sign = vivoSign(params, process.env.VIVO_ACCESS_SECRET);
// POST form-encoded to https://developer-api.vivo.com/router/rest
```

### Available methods (Publishing API)

| # | method | Purpose |
|---|---|---|
| 1 | `app.create` | Create a new app |
| 2 | `app.upload.apk` | Upload APK |
| 3 | `app.upload.obb` | Upload OBB |
| 4 | `app.upload.image` | Upload general images |
| 5 | `app.upload.icon` | Upload icon (512×512, PNG/JPEG/JPG/WEBP) |
| 6 | `app.upload.screenshot` | Upload screenshots |
| 7 | `app.upload.gif.icon` | Upload GIF icon |
| 8 | `app.update.basic.info` | Update general app info |
| 9 | `app.update.language.info` | Update per-language listing |
| 10 | `app.delete.language.info` | Delete a language listing |
| 11 | `app.update.submit` | Update & submit app for review/publish |
| 12 | `app.detail` | Get app details |
| 13 | `app.sub.update.submit` | Update & submit sub packages |
| 14 | `app.update.language.materials` | Update & submit language materials |

Response shape: `{ code, success, msg, subCode, subMsg, data }` — `code: "0"` = success.

**Limits:** general apps only — games are not supported via this API; APK version code must be higher than the previously uploaded one.

## 6. OPPO

- **International (developers.oppomobile.com): NO publish API.** Upload APK/OBB manually via console; review takes 1–2 working days. Docs: https://developers.oppomobile.com/
- **China only (open.oppomobile.com):** an upload API ("API传包") exists for domestic developer accounts. Credentials: 管理中心 → 应用服务平台 → API密钥管理 → create client → client ID + secret. Access token valid **48 hours**; params signed; supports one-click publish, version update, metadata update, app query.

## 7. APKPure

- **NO API at all.** Web console only: https://developer.apkpure.com/ — upload APK/XAPK, free, review 24–48 h. Contact: developer@apkpure.com.
- Note: APKPure also auto-mirrors popular Play Store apps; claiming your app via a developer account gives you control over the listing.

---

## MCP server in this repo

The MCP server at the root of this repository (`index.js`) wraps the Samsung + Huawei APIs so AI agents (Claude Code, Cursor, VS Code, Antigravity, OpenCode) can call them directly — see the main [README](../README.md) for installation.

- **Tools:** `samsung_get_access_token`, `samsung_get_app_details`, `samsung_api_request`, `samsung_iap_verify_receipt`, `appgallery_get_access_token`/`huawei_get_access_token`, `appgallery_api_request`/`huawei_api_request` (client token — use for the Publish API), `huawei_get_service_account_token`, `huawei_sa_api_request`, `huawei_public_api_request` (API key).

---

## Security rules when using these APIs

- Keys/secrets live in env vars or CI secrets — **never** hardcode and never commit them.
- Store publishing credentials are deploy-time secrets, not runtime app config — never ship them inside the app.
- If a key is ever pasted into a chat, a screenshot, or a log, rotate it.
