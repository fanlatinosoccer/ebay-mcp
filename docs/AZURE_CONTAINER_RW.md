# Azure Container Apps write MCP

`fls-ebay-mcp-rw` is a second Container App in the same resource group and
environment as the read-only app. It runs the same `Dockerfile.azure` image
with `EBAY_READ_ONLY=false`, so create, update, and publish tools are
registered. The read-only app `fls-ebay-mcp` is not in this template and this
workflow does not revise it.

Nothing in this repository is a secret value. Key Vault holds the values. The
GitHub Actions workflow logs in with OIDC and does not receive the bearer token
or the eBay credentials.

## What a person has to do before the first deploy

This change does not create the federated credential, the Key Vault secret, or
the GitHub environment. Do these once, then dispatch the workflow.

### 1. GitHub environment

Create environment `fls-ebay-mcp-rw` on `fanlatinosoccer/ebay-mcp`. Required
reviewers on that environment are the approval gate for `workflow_dispatch`.
The workflow job uses this environment so the OIDC subject is stable.

Repository variables (names only; these are identifiers, not the API key):

| Variable | Example shape |
| --- | --- |
| `AZURE_CLIENT_ID` | Application (client) ID of the GitHub OIDC app registration |
| `AZURE_TENANT_ID` | Directory (tenant) ID |
| `AZURE_SUBSCRIPTION_ID` | Subscription that contains `fls-ebay-mcp-rg` |
| `AZURE_KEY_VAULT_URI` | `https://<vault-name>.vault.azure.net` |

`AZURE_KEY_VAULT_URI` is the vault base URI. Do not put a secret name or a
secret value in it.

### 2. Federated credential

On that app registration, add one federated credential. Do not create a client
secret.

| Field | Value |
| --- | --- |
| Name | `github-fanlatinosoccer-ebay-mcp-write` |
| Issuer | `https://token.actions.githubusercontent.com` |
| Audience | `api://AzureADTokenExchange` |
| Subject | `repo:fanlatinosoccer/ebay-mcp:environment:fls-ebay-mcp-rw` |

```bash
az ad app federated-credential create \
  --id "$AZURE_CLIENT_ID" \
  --parameters '{
    "name": "github-fanlatinosoccer-ebay-mcp-write",
    "issuer": "https://token.actions.githubusercontent.com",
    "subject": "repo:fanlatinosoccer/ebay-mcp:environment:fls-ebay-mcp-rw",
    "audiences": ["api://AzureADTokenExchange"]
  }'
```

Grant that app registration:

- `AcrPush` on registry `flsebaymcpacr` (`az acr build`)
- `Contributor` on resource group `fls-ebay-mcp-rg` (deploy `fls-ebay-mcp-rw` only)

The template references existing resources. It does not modify `fls-ebay-mcp`.

### 3. Key Vault secret for the write API key

Create Key Vault secret **`ebay-mcp-rw-bearer`** before the first deploy. The
write app binds `MCP_AUTH_TOKEN` to that secret. `bearerSecretName` in
`infra/main.bicep` defaults to `ebay-mcp-rw-bearer`, and the workflow passes
that name. Do not point this app at **`ebay-mcp-bearer`**. That secret is the
read-only app's bearer. Reusing it lets a read-only client call the write app.

The value stays in Key Vault. Do not copy it into git, GitHub Actions, or an
env file in this repo. The command reads the value from a local file that is
not committed:

```bash
az keyvault secret set \
  --vault-name <vault-name> \
  --name ebay-mcp-rw-bearer \
  --file <path-to-bearer-file>
```

`fls-ebay-mcp-id` needs Key Vault **Get** on `ebay-mcp-rw-bearer`. The write
app uses that existing identity. A vault-scoped Get already covers the new
secret. A per-secret Get does not: add `ebay-mcp-rw-bearer`. No new identity
is created. The identity also needs `AcrPull` on `flsebaymcpacr`.

The eBay client id, client secret, and user refresh token stay the same Key
Vault secrets as the read-only app. Only the bearer is separate:

| Container App secret name | Key Vault secret name | Env var |
| --- | --- | --- |
| `ebay-mcp-rw-bearer` | `ebay-mcp-rw-bearer` | `MCP_AUTH_TOKEN` |
| `ebay-client-id` | `ebay-client-id` | `EBAY_CLIENT_ID` |
| `ebay-client-secret` | `ebay-client-secret` | `EBAY_CLIENT_SECRET` |
| `ebay-user-refresh-token` | `ebay-user-refresh-token` | `EBAY_USER_REFRESH_TOKEN` |

#### Rotate the write bearer

Write a new version of Key Vault secret `ebay-mcp-rw-bearer`. Leave the
read-only secret `ebay-mcp-bearer` unchanged. Do not print the value.

```bash
az keyvault secret set \
  --vault-name <vault-name> \
  --name ebay-mcp-rw-bearer \
  --file <path-to-new-bearer-file>
```

The template's Key Vault URL has no secret version, so Container Apps reads
the latest version and restarts active revisions that inject it. That refresh
can take up to 30 minutes. To apply the new bearer immediately, restart the
active revision. This app runs one replica, so the restart drops in-flight
MCP sessions until `/health` passes.

```bash
revision="$(az containerapp revision list \
  --name fls-ebay-mcp-rw \
  --resource-group fls-ebay-mcp-rg \
  --query "[?properties.active].name | [0]" \
  --output tsv)"

az containerapp revision restart \
  --name fls-ebay-mcp-rw \
  --resource-group fls-ebay-mcp-rg \
  --revision "$revision"
```

After the revision is healthy, send the new bearer from write clients.

## Runtime settings

| Setting | Value |
| --- | --- |
| Resource group | `fls-ebay-mcp-rg` |
| Environment | `fls-ebay-mcp-env` (`eastus2`) |
| App | `fls-ebay-mcp-rw` |
| Ingress | External, HTTPS only (`allowInsecure: false`), target port `3000` |
| Auth | Static bearer. `MCP_REQUIRE_BEARER=true` refuses to start when `MCP_AUTH_TOKEN` is blank. `/health` stays unauthenticated for the probe. |
| Replicas | Minimum 1, maximum 1 (MCP sessions are in memory) |
| Health | `GET /health` startup, liveness, and readiness probes |
| `EBAY_READ_ONLY` | `false` |
| `EBAY_CREDENTIAL_STORE` | `memory` |
| `OAUTH_ENABLED` | `false` |
| `EBAY_ENVIRONMENT` | `production` |

`EBAY_MCP_TOOL_ALLOWLIST` is unset, matching `start-mcp.sh`: the full catalogue,
including write tools. Local media directories are not mounted. Tools that read
files under `EBAY_MCP_MEDIA_DIRS` stay on the stdio process.

## Deploy

From the Actions tab, run **Deploy Azure write MCP** (`workflow_dispatch`).
Leave the image tag empty to build and deploy `ebay-mcp:<git sha>`. Check
**what if** to preview the Bicep change without building an image and without
writing to Azure.

The workflow file is `.github/workflows/deploy-azure-write.yml`. It runs
`az acr build` against `Dockerfile.azure`, then
`az deployment group create` for `infra/main.bicep`. The deployment outputs
`mcpUrl`.

## Point the MCP client at the new URL

After the deployment output prints `mcpUrl`, point the write connector at that
HTTPS URL. Send the bearer on every MCP request. The value is the Key Vault
secret `ebay-mcp-rw-bearer`. The placeholder below is not a real token.

```json
{
  "mcpServers": {
    "ebay-fls": {
      "url": "https://<container-app-fqdn>/",
      "headers": {
        "Authorization": "Bearer <value of Key Vault secret ebay-mcp-rw-bearer>"
      }
    }
  }
}
```

The read-only Azure app, if a client uses it, stays on its own URL and keeps
`EBAY_READ_ONLY=true`.

## Smoke test

The smoke test lists tools. It does not send `tools/call`, so it does not
create, publish, or update an eBay listing.

```bash
MCP_URL='https://<container-app-fqdn>' \
  MCP_AUTH_TOKEN='<value of Key Vault secret ebay-mcp-rw-bearer>' \
  pnpm smoke:azure-write
```

What it checks:

1. `GET /health` returns 200 with no `Authorization` header.
2. `POST /` without a bearer token returns 401.
3. `initialize`, then `tools/list` (following `nextCursor` if the server pages).
4. The catalogue includes `ebay_create_offer` and `ebay_get_orders`.

A missing `ebay_create_offer` means the process is still read-only. The script
stops there and does not call the tool.

Equivalent manual calls, still without `tools/call`:

```bash
curl -fsS "https://<container-app-fqdn>/health"

curl -sS -o /dev/null -w '%{http_code}\n' \
  -X POST "https://<container-app-fqdn>/" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'
```

The second command must print `401`. Repeat it with
`Authorization: Bearer <token>`, read the `Mcp-Session-Id` response header,
then `POST` `tools/list` with that header and the same bearer. Stop when the
tool names come back.

## Rollback

Leave the client on local stdio. That is the write connector that already
runs from `start-mcp.sh` (`EBAY_READ_ONLY=false`, `node build/index.js`).

```json
{
  "mcpServers": {
    "ebay-fls": {
      "command": "node",
      "args": ["build/index.js"],
      "cwd": "/workspace/fls/ebay-mcp"
    }
  }
}
```

On the box, `start-mcp.sh` is the launcher that exports the gitignored `.env`
and forces `EBAY_READ_ONLY=false`. Pointing the client back at that process
drops the Azure write URL immediately. You do not need to delete
`fls-ebay-mcp-rw` to roll back. The read-only app `fls-ebay-mcp` keeps serving
its current image.

To stop the Azure write endpoint later, scale `fls-ebay-mcp-rw` to zero or
delete that app only. Do not delete `fls-ebay-mcp`, the environment, the
registry, the identity, or the Key Vault secrets as part of a client rollback.
