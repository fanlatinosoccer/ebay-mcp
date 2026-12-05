// Second Container App for the FLS eBay MCP with write tools.
// Deploys only fls-ebay-mcp-rw. The read-only app fls-ebay-mcp is not in this template.
// Secret values stay in Key Vault. This file names secrets; it does not contain them.

targetScope = 'resourceGroup'

@description('Azure region. Must match the Container Apps environment.')
param location string = 'eastus2'

@description('Existing Container Apps environment. Not created here.')
param containerAppsEnvironmentName string = 'fls-ebay-mcp-env'

@description('Existing user-assigned identity used to pull the image and read Key Vault.')
param userAssignedIdentityName string = 'fls-ebay-mcp-id'

@description('ACR login server. The workflow builds ebay-mcp:<imageTag> here.')
param acrLoginServer string = 'flsebaymcpacr.azurecr.io'

@description('Repository name inside ACR. The read-only app pins an older tag of this same repository.')
param imageRepository string = 'ebay-mcp'

@description('Image tag to run. The workflow passes the git commit SHA. Not a secret.')
@minLength(1)
param imageTag string

@description('Key Vault base URI only, such as https://<vault-name>.vault.azure.net. Do not include a secret name or a secret value.')
@minLength(8)
param keyVaultUri string

@description('Key Vault secret name for the write app MCP bearer (MCP_AUTH_TOKEN). Default ebay-mcp-rw-bearer is not the read-only app secret ebay-mcp-bearer. The secret value stays in Key Vault.')
@minLength(1)
@maxLength(127)
param bearerSecretName string = 'ebay-mcp-rw-bearer'

@description('Write-enabled Container App name.')
param containerAppName string = 'fls-ebay-mcp-rw'

@description('CPU cores for the container. Container Apps consumption pairs 0.5 CPU with 1Gi.')
param cpu string = '0.5'

@description('Memory for the container.')
param memory string = '1Gi'

var vaultUri = endsWith(keyVaultUri, '/')
  ? substring(keyVaultUri, 0, length(keyVaultUri) - 1)
  : keyVaultUri

var image = '${acrLoginServer}/${imageRepository}:${imageTag}'

// Container App secret name, Key Vault secret name, and the env var it feeds.
// MCP_AUTH_TOKEN is Key Vault secret bearerSecretName (default ebay-mcp-rw-bearer).
// The read-only app keeps ebay-mcp-bearer. Do not point this binding at that secret.
var keyVaultSecrets = [
  {
    containerSecretName: bearerSecretName
    keyVaultSecretName: bearerSecretName
    envVar: 'MCP_AUTH_TOKEN'
  }
  {
    containerSecretName: 'ebay-client-id'
    keyVaultSecretName: 'ebay-client-id'
    envVar: 'EBAY_CLIENT_ID'
  }
  {
    containerSecretName: 'ebay-client-secret'
    keyVaultSecretName: 'ebay-client-secret'
    envVar: 'EBAY_CLIENT_SECRET'
  }
  {
    containerSecretName: 'ebay-user-refresh-token'
    keyVaultSecretName: 'ebay-user-refresh-token'
    envVar: 'EBAY_USER_REFRESH_TOKEN'
  }
]

var secretEnv = [
  for binding in keyVaultSecrets: {
    name: binding.envVar
    secretRef: binding.containerSecretName
  }
]

var plainEnv = [
  {
    name: 'OAUTH_ENABLED'
    value: 'false'
  }
  {
    name: 'EBAY_READ_ONLY'
    value: 'false'
  }
  {
    name: 'EBAY_CREDENTIAL_STORE'
    value: 'memory'
  }
  {
    name: 'EBAY_ENVIRONMENT'
    value: 'production'
  }
  {
    name: 'EBAY_MARKETPLACE_ID'
    value: 'EBAY_US'
  }
  {
    name: 'EBAY_CONTENT_LANGUAGE'
    value: 'en-US'
  }
  {
    name: 'PORT'
    value: '3000'
  }
  {
    name: 'MCP_REQUIRE_BEARER'
    value: 'true'
  }
]

var httpProbe = {
  path: '/health'
  port: 3000
  scheme: 'HTTP'
}

resource containerAppsEnvironment 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: containerAppsEnvironmentName
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: userAssignedIdentityName
}

resource containerApp 'Microsoft.App/containerApps@2025-01-01' = {
  name: containerAppName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: containerAppsEnvironment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 3000
        transport: 'http'
        // HTTPS at the edge. HTTP is only the probe and the container port.
        allowInsecure: false
        traffic: [
          {
            latestRevision: true
            weight: 100
          }
        ]
      }
      registries: [
        {
          server: acrLoginServer
          identity: identity.id
        }
      ]
      secrets: [
        for binding in keyVaultSecrets: {
          name: binding.containerSecretName
          keyVaultUrl: '${vaultUri}/secrets/${binding.keyVaultSecretName}'
          identity: identity.id
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'ebay-mcp'
          image: image
          resources: {
            cpu: json(cpu)
            memory: memory
          }
          env: concat(secretEnv, plainEnv)
          probes: [
            {
              type: 'Startup'
              httpGet: httpProbe
              initialDelaySeconds: 1
              periodSeconds: 5
              timeoutSeconds: 5
              failureThreshold: 10
            }
            {
              type: 'Liveness'
              httpGet: httpProbe
              periodSeconds: 30
              timeoutSeconds: 5
              failureThreshold: 3
            }
            {
              type: 'Readiness'
              httpGet: httpProbe
              periodSeconds: 10
              timeoutSeconds: 5
              failureThreshold: 3
            }
          ]
        }
      ]
      // In-memory MCP sessions are not shared across replicas, and MCP clients
      // do not send the Container Apps affinity cookie. Minimum and maximum are 1.
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
    }
  }
}

output containerAppName string = containerApp.name
output containerAppFqdn string = containerApp.properties.configuration.ingress.fqdn
output mcpUrl string = 'https://${containerApp.properties.configuration.ingress.fqdn}/'
output mcpAuthTokenSecretName string = bearerSecretName
