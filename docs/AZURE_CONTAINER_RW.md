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

### 3. Key Vault secret for the API key

The MCP bearer is the existing Key Vault secret **`ebay-mcp-bearer`**. The
Container App secret of the same name is injected as `MCP_AUTH_TOKEN`. Confirm
that secret exists and that its value is the bearer clients will send. If it
is missing, create it in Key Vault. Do not copy the value into git, GitHub
Actions, or an env file in this repo.

The write app also references the same eBay secrets as the read-only app, via
user-assigned identity `fls-ebay-mcp-id`:

| Container App secret name | Key Vault secret name | Env var |
| --- | --- | --- |
| `ebay-mcp-bearer` | `ebay-mcp-bearer` | `MCP_AUTH_TOKEN` |
| `ebay-client-id` | `ebay-client-id` | `EBAY_CLIENT_ID` |
| `ebay-client-secret` | `ebay-client-secret` | `EBAY_CLIENT_SECRET` |
| `ebay-user-refresh-token` | `ebay-user-refresh-token` | `EBAY_USER_REFRESH_TOKEN` |

`fls-ebay-mcp-id` already needs Key Vault **Get** on those secrets and
`AcrPull` on `flsebaymcpacr`, because the read-only app uses the same
identity. No new identity is created.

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
secret `ebay-mcp-bearer`. The placeholder below is not a real token.

```json
{
  "mcpServers": {
    "ebay-fls": {
      "url": "https://<container-app-fqdn>/",
      "headers": {
        "Authorization": "Bearer <value of Key Vault secret ebay-mcp-bearer>"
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
  MCP_AUTH_TOKEN='<value of Key Vault secret ebay-mcp-bearer>' \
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
