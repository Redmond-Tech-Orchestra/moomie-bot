# MCP endpoint authorization

The `moomie-observer` MCP server at `/mcp` exposes operational logs and the
chat audit log, so it is not public. Access rules:

| Caller | How it authenticates |
|---|---|
| In-container coding agent (self-patch feedback flow) | Direct loopback call to `http://localhost:3000/mcp`. Requests that came through nginx always carry `X-Forwarded-For` / `X-Real-IP` and a public `Host`, so they never qualify. |
| Interactive MCP clients (GitHub Copilot app, VS Code, ...) | OAuth 2.1 per the MCP authorization spec. moomie is the authorization server: it uses GitHub sign-in (through the moomie GitHub App) to learn who you are, then issues its own tokens. |
| Headless agents (Copilot cloud agent, OpenAI agents, scripts) | `Authorization: Bearer <fine-grained PAT>` |

Every remote caller must be an **active admin of the Redmond-Tech-Orchestra
org** (checked through the GitHub App).

### OAuth tokens

GitHub sign-in only establishes identity. After GitHub redirects back, moomie:

1. exchanges GitHub's code for a GitHub App user token (`ghu_`),
2. confirms with GitHub's check-token API that the token was issued to
   moomie's own GitHub App and that its user is an active org admin,
3. revokes that GitHub token. It is never stored, logged, or returned.

The MCP client instead gets moomie tokens, which are useless against GitHub:

- **Access token** (`mcp_at.…`): valid for 1 hour, only for this server's
  `/mcp` resource, bound to the client that requested it.
- **Refresh token** (`mcp_rt.…`): valid for 30 days, bound to the client, and
  rotated on every use. Presenting an already-used refresh token is treated as
  theft: every token from that sign-in is revoked and the user must sign in
  again. Each refresh re-checks org-admin status with GitHub, so removing
  someone's admin role cuts them off within an hour. Revoking a refresh token
  through `/revoke` also ends that sign-in.

The tokens are HMAC-signed, not stored. The signing key is `MCP_TOKEN_SECRET`
if set, otherwise a key derived from `GITHUB_APP_CLIENT_SECRET`. Rotating
either one signs everyone out. Revocations and used refresh tokens are tracked
in memory, so a restart forgets them. Registered clients are also kept in
memory, so after a deploy MCP clients register and sign in again.

`/mcp` rejects GitHub App user tokens (`ghu_`) outright, since they carry the
app's repository permissions.

### PATs

moomie asks GitHub who a PAT belongs to, caches the answer in memory for 5
minutes keyed by a SHA-256 of the token, and forgets it. Revoking a PAT or
removing someone's admin role on GitHub cuts off access within 5 minutes.

## One-time GitHub App setup

In https://github.com/organizations/Redmond-Tech-Orchestra/settings/apps/moomie-bot:

1. **General → Identifying and authorizing users**
   - Callback URL: `https://moomie.redmondtechorchestra.org/oauth/callback`
   - Keep **Expire user authorization tokens** checked.
   - Uncheck **Request user authorization (OAuth) during installation**.
   - Leave **Enable Device Flow** unchecked.
2. **General → Client secrets → Generate a new client secret.** Put the client
   ID and secret in the server's `.env` as `GITHUB_APP_CLIENT_ID` and
   `GITHUB_APP_CLIENT_SECRET`. Optionally set `MCP_TOKEN_SECRET` (for example
   `openssl rand -base64 32`) so token signing doesn't depend on the client
   secret.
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
