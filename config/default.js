const path = require('path');

require('dotenv').config();

module.exports = {
  serverPort: 80,
  dbUser: 'root',
  dbPort: 3306,
  dbhost: '127.0.0.1',
  dbConnectionLimit: 10,
  dbConnectTimeoutMs: 10000,
  dbQueryTimeoutMs: 15000,
  dbOperationTimeoutMs: 20000,
  dbSlowQueryMs: 2000,
  maxConcurrentTasks: 10,
  maxConcurrentTasksPerOwner: 2,
  maxPendingTasksPerOwner: 100,
  maxPendingManualTasks: 1000,
  backupDownloadTimeoutMs: 2 * 60 * 60 * 1000,
  quotaPerUser: 20, // GiB
  // Short, so a slow upload still ends within the 60 minutes a run waits for it.
  quotaDeferralLimitMs: 5 * 60 * 1000,
  // When FluxDrive will not remove old backups there is nothing else to try, so
  // the upload waits longer before being cancelled, still within those 60 minutes.
  quotaRemovalFailureLimitMs: 45 * 60 * 1000,
  maxUploadedBackupsPerApp: 7, // Completed runs per owner/app, including all components
  // Kept beyond the runs above: the first automatic run of each of the last periods.
  longTermBackupPeriodDays: 15,
  longTermBackupPeriods: 2,
  automaticBackupSchedule: {
    standardIntervalHours: 7 * 24,
    marketplaceIntervalHours: 24,
    dispatcherIntervalMinutes: 1,
    maxConcurrentAutomaticBackups: 10,
    dispatcherLeaseMinutes: 6 * 60,
    discordFailureCooldownMinutes: 60,
  },
  dailyBackupReport: {
    hourUtc: 0,
    minuteUtc: 5,
    startupDelaySeconds: 60,
  },
  marketplaceCatalog: {
    url: 'https://api.marketplace.runonflux.io/api/v1/marketplace/apps',
    cacheHours: 24,
  },
  sasApi: {
    baseUrl: process.env.SAS_API_BASE_URL,
    keyPath: process.env.SAS_API_KEY_PATH,
    certPath: process.env.SAS_API_CERT_PATH,
    caPath: process.env.SAS_API_CA_PATH,
    timeoutMs: Number(process.env.SAS_API_TIMEOUT_MS || 10000),
    retryAttempts: Number(process.env.SAS_API_RETRY_ATTEMPTS || 4),
    retryDelayMs: Number(process.env.SAS_API_RETRY_DELAY_MS || 16000),
  },
  // Keep transient backup files in a deterministic location regardless of the
  // process working directory used by PM2.
  storagePath: process.env.BACKUP_STORAGE_PATH || path.resolve(__dirname, '../tmp'),
  fluxDriveMaxFileSizeMb: 5120,
  fluxDriveUploadInactivityTimeoutMs: 5 * 60 * 1000,
  storageMinimumFreeGb: 10,
  hostAPIPath: '/',
  fluxTeamZelId: '1hjy4bCYBJr4mny4zCE85J94RXa8W6q37',
  HCPEndpointURL: process.env.HCP_ENDPOINT_URL,
  HCPClientID: process.env.HCP_CLIENT_ID,
  HCPClientSecret: process.env.HCP_CLIENT_SECRET,
  HCPOrgID: process.env.HCP_ORG_ID,
  HCPProjectID: process.env.HCP_PROJECT_ID,
  HCPAppID: process.env.HCP_APP_ID,
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL,
  ipfsGatewayUrl: process.env.IPFS_GATEWAY_URL || 'https://jetpack2_38080.app.runonflux.io/ipfs',
  version: '1.0.0',
};
