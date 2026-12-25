<img src="assets/logo.png" alt="App Store Publisher MCP logo" width="96">

# App Store Publisher MCP

**MCP server for managing Android app releases on Samsung Galaxy Store and Huawei AppGallery from an AI agent** such as Claude Code, Claude Desktop, Cursor, VS Code, Google Antigravity or OpenCode.

Wraps the [Samsung Galaxy Store Developer (Seller) API](https://developer.samsung.com/galaxy-store/galaxy-store-developer-api.html) and the [Huawei AppGallery Connect API](https://developer.huawei.com/consumer/en/doc/AppGallery-connect-Guides/agcapi-publish_api_overview-0000001111685332) as [Model Context Protocol](https://modelcontextprotocol.io) tools, so your AI coding agent can check app status, update store listings, submit apps for review, and verify Samsung IAP receipts.

It sends JSON requests only. It can create an upload session or upload URL, but the APK or AAB file itself has to be sent with another tool, for example `curl`.

> **These tools act on your live store account.** `samsung_api_request`, `appgallery_api_request`, `huawei_api_request`, `huawei_sa_api_request` and `huawei_public_api_request` can publish, change or delete things when used with any method other than `GET`. Keep your MCP client's approval prompt on for them.

![Tool list with the publishing tools marked, sample output](assets/previews/preview-1.png)

[`docs/app-store-publish-apis.md`](docs/app-store-publish-apis.md) is a field-tested reference for publishing APIs across **7 stores** — Samsung Galaxy Store, Huawei AppGallery, RuStore, Amazon Appstore, vivo, OPPO, and APKPure — including auth flows, endpoints, signing code, and the gotchas below.

## Features

- **Samsung Galaxy Store Seller API**: app list and details, listing updates, submission and staged rollout. Signs the service-account JWT for you.
- **Huawei AppGallery Connect Publishing API**: app ID lookup, app info, upload URLs and submission. Supports the Connect API client, service-account key and public API key.
- **Samsung IAP receipts**: checks purchase receipt JWTs offline against your IAP public key.
- **Credentials stay on your machine**: tokens are cached in memory, never returned by a tool, and masked in error messages. Huawei credentials are sent only to Huawei domains.
- **Risk labels**: every tool that can change a store carries a warning and the MCP `destructiveHint` annotation.

## Tools

| Tool | What it does |
|---|---|
| `samsung_get_access_token` | Check that the Samsung service-account sign-in works |
| `samsung_get_app_details` | `GET /seller/contentInfo` for a contentId |
| `samsung_api_request` | **Can publish.** Any Galaxy Store Developer API request (list apps, update, submit, …) |
| `samsung_iap_verify_receipt` | Verify a Samsung IAP receipt JWT |
| `appgallery_get_access_token` / `huawei_get_access_token` | Check that the Connect API client sign-in works (**the only sign-in the Publish API accepts**) |
| `appgallery_api_request` / `huawei_api_request` | **Can publish.** Any AppGallery Connect API request (`/api/publish/v2/*`) |
| `huawei_get_service_account_token` | Check that the service-account key sign-in works |
| `huawei_sa_api_request` | **Can change data.** Call Huawei/AGC service APIs with the service-account token |
| `huawei_public_api_request` | **Can change data.** Call Huawei public APIs with an API key (`key=` param) |

## Quick start

```bash
git clone https://github.com/qalvinahmad/app-store-publisher-mcp.git
cd app-store-publisher-mcp
npm install
cp .env.example .env   # fill in your credentials
npm test               # calls all 11 tools against mocked stores; needs no credentials
```

Install from this repository; the package is not published on npm. The server reads `MOBILE_STORE_MCP_ENV` if set, then `.env` in this folder, then `~/.mcp/mobile-store-apis/.env`. Fill in only the stores you use.

### Claude Code

```bash
claude mcp add app-store-publisher -- node /path/to/app-store-publisher-mcp/index.js
```

### Claude Desktop / Cursor (`mcp.json`)

```json
{
  "mcpServers": {
    "app-store-publisher": {
      "command": "node",
      "args": ["/path/to/app-store-publisher-mcp/index.js"]
    }
  }
}
```

### VS Code (`~/Library/Application Support/Code/User/mcp.json`)

```json
{
  "servers": {
    "app-store-publisher": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/app-store-publisher-mcp/index.js"]
    }
  }
}
```

### Google Antigravity (`~/.antigravity/mcp_config.json`)

```json
{
  "mcpServers": {
    "app-store-publisher": {
      "command": "node",
      "args": ["/path/to/app-store-publisher-mcp/index.js"]
    }
  }
}
```

### OpenCode (`~/.config/opencode/opencode.jsonc`)

```json
{
  "mcp": {
    "app-store-publisher": {
      "type": "local",
      "command": ["node", "/path/to/app-store-publisher-mcp/index.js"],
      "enabled": true
    }
  }
}
```

## Getting credentials

**Samsung Galaxy Store** — [Seller Portal](https://seller.samsungapps.com/) → Assistance → API Service → create a service account (requires commercial seller status). You get a service-account ID and a private key → `SAMSUNG_SERVICE_ACCOUNT_ID`, `SAMSUNG_PRIVATE_KEY`.

**Huawei AppGallery** — [AppGallery Connect](https://developer.huawei.com/consumer/en/service/josp/agc/index.html) → Users and permissions → API key → **Connect API** → create a client with **Project = N/A** (team-level; anything else returns 403) → `APPGALLERY_CLIENT_ID`, `APPGALLERY_CLIENT_SECRET`. Optionally add a service-account key JSON and/or an API key from Console → Credentials.

## Gotchas

Found while using the live APIs in July 2026.


1. **Huawei's Publish API only accepts Connect API *client* tokens.** Service-account (JWT-bearer) tokens are rejected with `205524993 "client token auth failed"` — no matter which headers you send.
2. **Huawei's client token endpoint wants a JSON body.** Sending `application/x-www-form-urlencoded` fails with an *empty* error body.
3. **Huawei service-account JWTs must be RS256.** PS256 (which the JSON key format suggests) is rejected with `sub_error 20504`.
4. **Send both headers on Connect API calls:** `Authorization: Bearer <token>` *and* `client_id: <id>`.
5. **zod v4 breaks single-argument `z.record()`.** If your MCP server's `tools/list` dies with `Cannot read properties of undefined (reading '_zod')`, change `z.record(z.any())` to `z.record(z.string(), z.any())`.
6. **Samsung tokens:** the Seller API JWT needs `scopes: ["publishing", "gss"]` and the access token must be sent together with a `service-account-id` header.

## Security

- Credentials live only in `.env` / the service-account JSON — both are gitignored. Use `chmod 600` on them.
- Never put store-publishing credentials in app runtime config; they are deploy-time secrets.
- If a key leaks (chat, screenshot, log), rotate it in the store console.

## Related documentation

Full 7-store publishing API reference (RuStore signature auth, Amazon Appstore edit flow, vivo HMAC signing with working code, OPPO and APKPure manual-only notes): [`docs/app-store-publish-apis.md`](docs/app-store-publish-apis.md)

Samsung, Galaxy Store, Huawei and AppGallery are trademarks of their owners. This is an independent project, not affiliated with or endorsed by them.

## License

[MIT](LICENSE) © Alvin Ahmad
