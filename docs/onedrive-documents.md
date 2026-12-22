# Concert documents from OneDrive/SharePoint

Moomie can look up concert-day documents (setlists, run-of-show, rehearsal
timings, call sheets) in one SharePoint document library and answer questions
from the current version. Three chat tools are added when this is configured:

| Tool | What it does |
|---|---|
| `list_documents` | Lists files and folders, optionally inside a folder such as `Concerts/2027 Spring`. |
| `search_documents` | Finds files and folders by **name** (for example "setlist" or "run of show"), walking the folder tree. It does not search inside files. |
| `read_document` | Returns the text of a `.docx`, `.xlsx`, `.pptx`, `.pdf`, `.txt`, `.md` or `.csv` file, with its link and last-modified time so Moomie can cite it. |

## How it behaves

- **Live, never stored.** Every question fetches the file again from Graph, so
  Moomie never repeats a stale setlist. Downloads are held in memory for the
  one tool call and discarded. Nothing is written to disk, the database or the
<<<<<<< HEAD
  audit log. Only Moomie's own reply (which may quote the file) is posted. The
  only thing kept, briefly and in memory, is the list of file names for search.
=======
  audit log. Only Moomie's own reply (which may quote the file) is posted.
>>>>>>> origin/main
- **Read-only.** Moomie can't create, edit, move or share files. When someone
  sends her a setlist or timings in chat, she suggests saving it in the
  concert's folder (or pinning it in the event channel) instead of relying on
  her memory.
- **Limits.** Files over 20 MB are refused. Long files are returned 12,000
  characters at a time (up to 30,000), and Moomie can page through with
  `next_offset`. Excel cells formatted as dates or times are shown as
  `2027-03-01` and `6:00 PM`. Scanned PDFs have no text to read. Legacy
  `.doc`/`.xls`/`.ppt` files are not supported; save them in the newer format.
- **Who can see what.** Anyone who can chat with Moomie can ask her to read
  any file in the library you grant. Only grant a library whose contents are
  fine for every orchestra member to see. Keep HR, finance or donor files in a
  different site.

### Why some things work the way they do

Least privilege rules out a few Graph features:

- Graph's drive search API doesn't support `Sites.Selected`, so
<<<<<<< HEAD
  `search_documents` reads the library's file list with one `delta` walk
  (a few requests even for thousands of files), keeps that list of names in
  memory for 60 seconds, and matches names. A file uploaded in the last minute
  may not show up in search yet, but `list_documents` always sees it.
=======
  `search_documents` lists folders (up to 150 folders, 6 levels deep) and
  matches names. Pass a folder to search a smaller area.
>>>>>>> origin/main
- Graph's `?format=pdf` conversion needs write permission for app-only callers,
  so Office files are parsed in memory by Moomie instead.

## Admin setup

You need someone who is a Global Administrator (or Privileged Role
Administrator plus SharePoint Administrator) in the redmondtechorchestra.org
Microsoft 365 tenant.

### 1. Pick the library

Use a document library on a SharePoint **team site**, for example the
"Documents" library of a "Concerts" site, with one folder per concert:

```
Concerts/
  2027-03 Spring Concert/
    Setlist.xlsx
    Run of show.docx
    Rehearsal schedule.pdf
```

Files in someone's personal OneDrive can technically be granted too, but then
access breaks when that person leaves. Move them to a team site first.

### 2. Register the app

1. [Entra admin center](https://entra.microsoft.com) > **Identity** >
   **Applications** > **App registrations** > **New registration**.
2. Name: `moomie-bot-docs`. Supported account types: **Accounts in this
   organizational directory only**. No redirect URI.
3. On the **Overview** page, copy the **Application (client) ID** and the
   **Directory (tenant) ID**.
4. **Certificates & secrets**, then either:
   - **Client secret** (simplest): **New client secret**, pick an expiry
     (put a calendar reminder to rotate it), and copy the **Value** right away.
   - **Certificate**: upload the public certificate (`.cer`/`.pem`). Moomie
     needs a PEM file with that certificate and its unencrypted RSA private
     key, mounted read-only into the container (add a `volumes:` line in
     `docker-compose.yml` like the GitHub App key's).

### 3. Add the permission and consent

1. In the app registration: **API permissions** > **Add a permission** >
   **Microsoft Graph** > **Application permissions**.
2. Add **`Sites.Selected`**. Do **not** add `Files.Read.All` or
   `Sites.Read.All`; those would let Moomie read every site in the tenant.
3. Remove the default delegated `User.Read` permission (not needed).
4. Click **Grant admin consent for Redmond Tech Orchestra**.

`Sites.Selected` on its own gives access to nothing. The next step grants it
to one site.

### 4. Grant read access to the one site

Find the site ID with [Graph Explorer](https://developer.microsoft.com/graph/graph-explorer),
signed in as the admin:

```http
GET https://graph.microsoft.com/v1.0/sites/redmondtechorchestra.sharepoint.com:/sites/Concerts?$select=id,displayName,webUrl
```

The `id` looks like `redmondtechorchestra.sharepoint.com,<guid>,<guid>`. Then
grant the app the **read** role on that site. Graph Explorer needs the
delegated `Sites.FullControl.All` permission for this call (consent to it in
the **Modify permissions** tab):

```http
POST https://graph.microsoft.com/v1.0/sites/{site-id}/permissions
Content-Type: application/json

{
  "roles": ["read"],
  "grantedToIdentities": [{
    "application": { "id": "<client-id>", "displayName": "moomie-bot-docs" }
  }]
}
```

Or with [PnP PowerShell](https://pnp.github.io/powershell/):

```powershell
Grant-PnPAzureADAppSitePermission -AppId <client-id> -DisplayName moomie-bot-docs `
  -Site https://redmondtechorchestra.sharepoint.com/sites/Concerts -Permissions Read
```

Check it with `GET /sites/{site-id}/permissions`; the app should be listed
with `"roles": ["read"]`.

Tighter options, if one site holds more than concert docs:

- Use **`Lists.SelectedOperations.Selected`** instead of `Sites.Selected` in
  step 3 and `POST /sites/{site-id}/lists/{list-id}/permissions` (same body)
  to grant just the one document library.
- Use **`Files.SelectedOperations.Selected`** to grant a single folder.

Both break permission inheritance on that library or folder. See
[Selected permissions in OneDrive and SharePoint](https://learn.microsoft.com/graph/permissions-selected-overview).

### 5. Find the library (drive) ID

```http
GET https://graph.microsoft.com/v1.0/sites/{site-id}/drives?$select=id,name,webUrl
```

Copy the `id` (starts with `b!`) of the library that holds the concert
folders. If it is the site's default "Documents" library you can skip this and
set only `GRAPH_SITE_ID`.

### 6. Configure Moomie

Add to `/opt/moomie-bot/.env` (see [`.env.example`](../.env.example)):

```bash
GRAPH_TENANT_ID=<directory-tenant-id>
GRAPH_CLIENT_ID=<application-client-id>
GRAPH_CLIENT_SECRET=<secret-value>        # or GRAPH_CLIENT_CERTIFICATE_PATH=/app/moomie-docs.pem
GRAPH_DRIVE_ID=<b!...>                    # or GRAPH_SITE_ID=<site-id> for the default library
```

Redeploy. The startup log says one of:

- `OneDrive/SharePoint document tools enabled (drive b!..., secret auth)`
- `OneDrive/SharePoint document tools disabled: GRAPH_* env vars are not set`
- `OneDrive/SharePoint document tools disabled: missing ...` (a warning naming
  what is missing or invalid)

The server needs outbound HTTPS to `login.microsoftonline.com`,
`graph.microsoft.com` and `*.sharepoint.com` (file downloads redirect there).

### 7. Try it

DM Moomie "what's in the concerts folder?" or "what's the call time in the
spring run of show?".

## Troubleshooting

| Symptom (in Moomie's reply or the logs) | Likely cause |
|---|---|
| `Microsoft sign-in failed: AADSTS7000215` | Wrong or expired client secret. Use the secret **Value**, not its ID. |
| `Microsoft sign-in failed: AADSTS700016` | `GRAPH_CLIENT_ID` or `GRAPH_TENANT_ID` is wrong. |
| `does not have access ... read grant` | Admin consent for `Sites.Selected` is missing, or step 4 was skipped or done on a different site. |
| `not found in the document library` | Wrong `GRAPH_DRIVE_ID`/`GRAPH_SITE_ID`, or the path doesn't exist. |
| `PDF has no extractable text` | The PDF is a scan. Share the link instead. |

## Revoking access

Any one of these cuts Moomie off:

- `DELETE /sites/{site-id}/permissions/{permission-id}` (or
  `Revoke-PnPAzureADAppSitePermission`) removes the site grant.
- Remove admin consent for `Sites.Selected` in the app registration.
- Delete the client secret or certificate.

## Security notes

- The secret is read from the environment like Moomie's other secrets. Any
  env var ending in `SECRET` is redacted from logs by `src/redact.ts`, and
  Graph access tokens (JWTs) and PEM keys are caught by its patterns.
- Moomie sends the Graph token only to `graph.microsoft.com`. File downloads
  follow Graph's short-lived pre-authenticated link without the token.
- Access tokens are cached in memory and expire within about an hour.
