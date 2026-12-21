# MCP endpoint authorization

The `moomie-observer` MCP server at `/mcp` exposes operational logs and the
chat audit log, so it is not public. Access rules:

| Caller | How it authenticates |
|---|---|
| In-container coding agent (self-patch feedback flow) | Direct loopback call to `http://localhost:3000/mcp`. Requests that came through nginx always carry `X-Forwarded-For` / `X-Real-IP` and a public `Host`, so they never qualify. |
| Interactive MCP clients (GitHub Copilot app, VS Code, ...) | OAuth 2.1 per the MCP authorization spec. moomie acts as the authorization server and proxies sign-in to GitHub through the moomie GitHub App. |
| Headless agents (Copilot cloud agent, OpenAI agents, scripts) | `Authorization: Bearer <fine-grained PAT>` |

Every remote token must belong to an **active admin of the
Redmond-Tech-Orchestra org** (checked through the GitHub App). moomie stores no
tokens: it asks GitHub who a token belongs to, caches the answer in memory for
5 minutes keyed by a SHA-256 of the token, and forgets it. Revoking a token or
removing someone's admin role on GitHub cuts off access within 5 minutes.

OAuth tokens (`ghu_`) are additionally checked with GitHub's check-token API
to confirm they were issued to moomie's own GitHub App, so a token minted for
some other app is rejected.

## One-time GitHub App setup

In https://github.com/organizations/Redmond-Tech-Orchestra/settings/apps/moomie-bot:

1. **General → Identifying and authorizing users**
   - Callback URL: `https://moomie.redmondtechorchestra.org/oauth/callback`
   - Keep **Expire user authorization tokens** checked (8h tokens with refresh).
   - **Request user authorization (OAuth) during installation** is not needed.
2. **General → Client secrets → Generate a new client secret.** Put the client
   ID and secret in the server's `.env` as `GITHUB_APP_CLIENT_ID` and
   `GITHUB_APP_CLIENT_SECRET`.
3. **Permissions & events → Organization permissions → Members: Read-only**,
   then accept the permission update on the org's installation. moomie needs
   this to check admin role.

Without the client ID and secret, OAuth sign-in is disabled (logged at
startup) and only PATs and loopback calls work.

## Connecting clients

### GitHub Copilot app / VS Code

Add an HTTP MCP server with URL `https://moomie.redmondtechorchestra.org/mcp`
and no headers. On first use the client registers itself, opens a moomie
consent page, then GitHub sign-in. Approve only sign-ins you started.

### Copilot cloud agent

1. Create a PAT (below) and store it as an environment secret named
   `COPILOT_MCP_MOOMIE_TOKEN` in the repo's `copilot` environment.
2. In the repo's Copilot coding agent MCP configuration:

```json
{
  "mcpServers": {
    "moomie": {
      "type": "http",
      "url": "https://moomie.redmondtechorchestra.org/mcp",
      "headers": { "Authorization": "Bearer $COPILOT_MCP_MOOMIE_TOKEN" },
      "tools": ["*"]
    }
  }
}
```

### OpenAI agents (Responses API `mcp` tool)

```json
{
  "type": "mcp",
  "server_label": "moomie",
  "server_url": "https://moomie.redmondtechorchestra.org/mcp",
  "headers": { "Authorization": "Bearer <PAT>" }
}
```

### Creating a PAT for a headless agent

The PAT only proves identity; moomie never uses it to call GitHub on your
behalf beyond `GET /user`.

1. https://github.com/settings/personal-access-tokens/new (fine-grained).
2. Resource owner: **your user account**. Repository access: **Public
   repositories**. Permissions: **none**.
3. Short expiration (for example 30 to 90 days). One PAT per agent, so each
   can be revoked on its own.
4. The account must be an org admin.

## nginx

The app enforces auth itself, so nginx needs no change. (Before this, #82
closed `/mcp` to everything except direct loopback calls; this change replaces
that 404 with the 401 + OAuth flow.)

Do not block `/.well-known/`, `/authorize`, `/token`, `/register`, `/revoke`
or `/oauth/`; the OAuth flow needs them.
