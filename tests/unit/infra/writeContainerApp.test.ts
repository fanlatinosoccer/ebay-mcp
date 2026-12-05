import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const readRepo = (relativePath: string): string =>
  readFileSync(path.join(root, relativePath), 'utf8');

const containerAppResources = /Microsoft\.App\/containerApps@/g;
const readOnlyTrueBesideName = /name: 'EBAY_READ_ONLY'[\s\S]{0,80}value: 'true'/;
const portalUserToken = /v\^1\.1/;
const embeddedClientSecret = /EBAY_CLIENT_SECRET\s*[:=]\s*['"]?[A-Za-z0-9+/]{16,}/;
const privateKeyBlock = /BEGIN [A-Z ]*PRIVATE KEY/;
const concreteVaultSecretUrl = /https:\/\/[a-z0-9-]+\.vault\.azure\.net\/secrets\/[a-z0-9-]+/i;
const pushTrigger = /^\s*push:/m;
const pullRequestTrigger = /^\s*pull_request:/m;
const scheduleTrigger = /^\s*schedule:/m;
const toolCallMethod = /"method":\s*"tools\/call"/;

describe('write Container App template', () => {
  const bicep = readRepo('infra/main.bicep');
  const workflow = readRepo('.github/workflows/deploy-azure-write.yml');
  const docs = readRepo('docs/AZURE_CONTAINER_RW.md');

  it('deploys only fls-ebay-mcp-rw with write tools, HTTPS, bearer auth, and /health', () => {
    expect(bicep.match(containerAppResources)).toHaveLength(1);
    expect(bicep).toContain("param containerAppName string = 'fls-ebay-mcp-rw'");
    expect(bicep).toContain("name: 'EBAY_READ_ONLY'");
    expect(bicep).toContain("value: 'false'");
    expect(bicep).not.toMatch(readOnlyTrueBesideName);
    expect(bicep).toContain('minReplicas: 1');
    expect(bicep).toContain('maxReplicas: 1');
    expect(bicep).toContain("path: '/health'");
    expect(bicep).toContain('allowInsecure: false');
    expect(bicep).toContain("param bearerSecretName string = 'ebay-mcp-rw-bearer'");
    expect(bicep).toContain('containerSecretName: bearerSecretName');
    expect(bicep).toContain('keyVaultSecretName: bearerSecretName');
    expect(bicep).toContain("envVar: 'MCP_AUTH_TOKEN'");
    expect(bicep).not.toContain("keyVaultSecretName: 'ebay-mcp-bearer'");
    expect(bicep).toContain("name: 'MCP_REQUIRE_BEARER'");
    expect(bicep).toContain("value: 'true'");
    expect(bicep).toContain("value: 'memory'");
    expect(bicep).toContain("containerAppsEnvironmentName string = 'fls-ebay-mcp-env'");
    expect(bicep).toContain("userAssignedIdentityName string = 'fls-ebay-mcp-id'");
    expect(bicep).toContain('flsebaymcpacr.azurecr.io');
    expect(bicep).not.toContain("param containerAppName string = 'fls-ebay-mcp'");
  });

  it('keeps secret values out of the template, workflow, and deploy doc', () => {
    const published = `${bicep}\n${workflow}\n${docs}`;
    expect(published).not.toMatch(portalUserToken);
    expect(published).not.toMatch(embeddedClientSecret);
    expect(published).not.toMatch(privateKeyBlock);
    expect(bicep).not.toMatch(concreteVaultSecretUrl);
    // The Bicep source interpolates the vault URI and secret name. This is that source text.
    expect(bicep).toContain(
      `keyVaultUrl: '$${''}{vaultUri}/secrets/$${''}{binding.keyVaultSecretName}'`,
    );
  });

  it('dispatches the ACR build and Bicep deploy manually with OIDC', () => {
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).not.toMatch(pushTrigger);
    expect(workflow).not.toMatch(pullRequestTrigger);
    expect(workflow).not.toMatch(scheduleTrigger);
    expect(workflow).toContain('id-token: write');
    expect(workflow).toContain('azure/login@v2');
    expect(workflow).toContain('az acr build');
    expect(workflow).toContain('az deployment group create');
    expect(workflow).toContain('infra/main.bicep');
    expect(workflow).toContain('bearerSecretName="${BEARER_SECRET_NAME}"');
    expect(workflow).toContain('BEARER_SECRET_NAME: ebay-mcp-rw-bearer');
    expect(workflow).toContain('environment: fls-ebay-mcp-rw');
    expect(workflow).toContain('--registry flsebaymcpacr');
    expect(workflow).toContain('--resource-group fls-ebay-mcp-rg');
    expect(workflow).not.toContain('client-secret:');
  });

  it('documents the federated credential, the bearer secret name, the client URL, rollback, and a list-only smoke test', () => {
    expect(docs).toContain('repo:fanlatinosoccer/ebay-mcp:environment:fls-ebay-mcp-rw');
    expect(docs).toContain('https://token.actions.githubusercontent.com');
    expect(docs).toContain('api://AzureADTokenExchange');
    expect(docs).toContain('ebay-mcp-rw-bearer');
    expect(docs).toContain('ebay-mcp-bearer');
    expect(docs).toContain('az keyvault secret set');
    expect(docs).toContain('az containerapp revision restart');
    expect(docs).toContain('MCP_AUTH_TOKEN');
    expect(docs).toContain('start-mcp.sh');
    expect(docs).toContain('tools/list');
    expect(docs).toContain('pnpm smoke:azure-write');
    expect(docs).toContain('does not send `tools/call`');
    expect(docs).not.toMatch(toolCallMethod);
    expect(docs).toContain('fls-ebay-mcp-rw');
    expect(docs).toContain('does not revise it');
  });
});
