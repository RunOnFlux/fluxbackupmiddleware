/* eslint-disable no-param-reassign */
/* eslint-disable no-await-in-loop */
const axios = require('axios');
const qs = require('qs');
const net = require('net');
const bitcoinMessage = require('./utils/bitcoinMessage');
const nodeAuthentication = require('./utils/nodeAuthentication');
const registryConsensus = require('./utils/registryConsensus');
const log = require('../lib/log');
const config = require('../../config/default');
const Vault = require('./Vault');
const enterpriseCrypto = require('./enterpriseCrypto');
const enterpriseDiscoveryCache = require('./utils/enterpriseDiscoveryCache');
const backupProfiles = require('./utils/backupProfiles');

const { httpsAgent } = nodeAuthentication;

function getSafeApiMessage(data) {
  const message = data?.data?.message || data?.message
    || (typeof data?.data === 'string' ? data.data : null);
  return message ? String(message).slice(0, 240) : null;
}

function getRequestFailure(error) {
  return {
    errorCode: error.code || null,
    httpStatus: error.response?.status || null,
    detail: getSafeApiMessage(error.response?.data) || error.message,
  };
}

/**
 * Retrieves FluxOS app specifications for given appname.
 *
 * @async
 * @returns {Promise<Object|null>} - A promise that resolves to the status data if the request is successful, or null if the request fails.
 */
async function getAppSpecs(appname, returnApiErrors = false) {
  if (!appname) return false;
  try {
    const spec = await registryConsensus.getAppSpecs(appname, { fresh: returnApiErrors });
    return spec || (returnApiErrors ? 'Application not found' : false);
  } catch (error) {
    log.warn(`App specification confirmation failed for ${appname}: ${error.message}`);
    return false;
  }
}

async function getBlockHeight() {
  try {
    return await registryConsensus.getBlockHeight();
  } catch (error) {
    log.warn(`Block height confirmation failed: ${error.message}`);
    return false;
  }
}

async function verifyAppOwner(owner, appname) {
  const spec = await getAppSpecs(appname);
  if (!spec) return false;
  // eslint-disable-next-line no-use-before-define
  return spec.owner === owner || isTeamFluxId(owner);
}

async function getAppExpireHeight(appname) {
  const spec = await getAppSpecs(appname);
  return spec ? spec.height + spec.expire : false;
}

async function getAppOwnerDetailed(appname) {
  try {
    const spec = await registryConsensus.getAppSpecs(appname);
    return {
      owner: spec?.owner || null,
      diagnostics: [{
        check: 'Flux app owner',
        outcome: spec ? 'success' : 'failed',
        detail: spec ? 'App owner confirmed by independent API backends' : 'Application not found by independent API backends',
      }],
    };
  } catch (error) {
    return {
      owner: null,
      diagnostics: [{
        check: 'Flux app owner', outcome: 'failed', errorCode: error.code, detail: error.message,
      }],
    };
  }
}

async function getAppOwner(appname) {
  const result = await getAppOwnerDetailed(appname);
  return result.owner || false;
}

const DEFAULT_FLUX_API_PORT = 16127;

function getFdmIndex(appName) {
  const firstLetter = appName.substring(0, 1).toLowerCase();
  if (firstLetter.match(/[h-n]/)) {
    return 2;
  }
  if (firstLetter.match(/[o-u]/)) {
    return 3;
  }
  if (firstLetter.match(/[v-z]/)) {
    return 4;
  }
  return 1;
}

function getFdmBaseUrl(appName) {
  return `https://fdm-fn-1-${getFdmIndex(appName)}.runonflux.io`;
}

function extractNodeIp(ipOrHostPort) {
  return ipOrHostPort.includes(':') ? ipOrHostPort.split(':')[0] : ipOrHostPort;
}

function formatLocationNode(ipOrHostPort) {
  if (ipOrHostPort.includes(':')) {
    return ipOrHostPort;
  }
  return `${ipOrHostPort}:${DEFAULT_FLUX_API_PORT}`;
}

function parseSecondaryNodeFromHAProxyStats(csv, appname) {
  if (typeof csv !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(appname)) return null;
  const lines = csv.trim().replace(/^#\s*/, '').split(/\r?\n/);
  const columns = lines.shift().split(',');
  const index = Object.fromEntries(['pxname', 'svname', 'status', 'bck', 'act'].map((name) => [name, columns.indexOf(name)]));
  if (Object.values(index).some((value) => value < 0)) return null;
  const name = appname.toLowerCase();
  const backends = new Map();
  lines.forEach((line) => {
    const fields = line.split(',');
    const backend = String(fields[index.pxname] || '').toLowerCase();
    // FDM generates name_port.app.runonflux.io, removing dots for HAProxy.
    // The underscore and complete suffix bind the row to this exact app.
    if (!backend.startsWith(`${name}_`)) return;
    const suffix = backend.slice(name.length + 1);
    const port = /^(\d{1,5})app(?:2)?runonfluxiobackend$/.exec(suffix);
    if (!port || Number(port[1]) < 1 || Number(port[1]) > 65535 || fields[index.status] !== 'UP') return;
    const server = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(fields[index.svname]);
    if (!server || !net.isIPv4(server[1]) || Number(server[2]) < 1 || Number(server[2]) > 65535) return;
    if (!backends.has(backend)) backends.set(backend, { backup: new Set(), active: new Set() });
    const nodes = backends.get(backend);
    if (fields[index.bck] === '1') nodes.backup.add(server[0]);
    else if (fields[index.act] === '1') nodes.active.add(server[0]);
  });
  const candidates = [...backends.values()];
  const backup = candidates.find((nodes) => nodes.backup.size > 0);
  if (backup) return [...backup.backup][0];
  const active = candidates.find((nodes) => nodes.active.size > 1);
  return active ? [...active.active][1] : null;
}

async function getPrimaryNodeIp(appname, diagnostics) {
  const appIpsUrl = `${getFdmBaseUrl(appname)}/api/appips/${appname}`;
  try {
    const response = await axios.get(appIpsUrl, { httpsAgent, maxRedirects: 0, timeout: 30000 });

    if (response.data?.status === 'success' && response.data?.data?.ips?.length > 0) {
      const [primaryIp] = response.data.data.ips;
      diagnostics.push({
        check: 'FDM appips',
        outcome: 'success',
        endpoint: appIpsUrl,
        node: primaryIp,
        detail: `Primary IP found; FDM returned ${response.data.data.ips.length} IP(s)`,
      });
      log.info(`Primary node IP for ${appname} from appips: ${primaryIp}`);
      return primaryIp;
    }

    diagnostics.push({
      check: 'FDM appips',
      outcome: 'failed',
      endpoint: appIpsUrl,
      httpStatus: response.status,
      detail: getSafeApiMessage(response.data) || 'FDM response contained no primary IP',
    });
    log.error(`No primary IP found in appips response for ${appname}`);
    return null;
  } catch (error) {
    diagnostics.push({
      check: 'FDM appips',
      outcome: 'failed',
      endpoint: appIpsUrl,
      ...getRequestFailure(error),
    });
    log.error(`Failed to get primary node IP for ${appname}:`, error.message);
    return null;
  }
}

/**
 * The primary's API address (ip:port): its IP from FDM appips, its port from
 * the location API. Null when either cannot say, or when several locations
 * share that IP and the port cannot be told apart.
 */
async function getPrimaryNodeAddress(appname, diagnostics) {
  const primaryIp = await getPrimaryNodeIp(appname, diagnostics);
  if (!primaryIp) return null;
  const locations = await registryConsensus.getLocations(appname);
  const matching = locations.filter((location) => location?.ip && extractNodeIp(location.ip) === primaryIp);
  return matching.length === 1 ? formatLocationNode(matching[0].ip) : null;
}

async function getSecondaryNodeFromLocationApi(
  appname,
  primaryIp,
  diagnostics,
  excludedNodes = new Set(),
) {
  const locationUrl = `https://api.runonflux.io/apps/location/${appname}`;
  try {
    const locations = await registryConsensus.getLocations(appname);
    if (locations.length === 0) {
      diagnostics.push({
        check: 'Flux location API',
        outcome: 'failed',
        endpoint: locationUrl,
        detail: 'No running app locations were returned',
      });
      log.error(`No locations found for ${appname} in location API`);
      return null;
    }

    if (primaryIp) {
      const alternativeLocations = locations.filter(
        (location) => extractNodeIp(location.ip) !== primaryIp,
      );
      const alternativeLocation = alternativeLocations.find(
        (location) => !excludedNodes.has(formatLocationNode(location.ip)),
      ) || alternativeLocations[0];

      if (alternativeLocation) {
        const secondaryNode = formatLocationNode(alternativeLocation.ip);
        const reused = excludedNodes.has(secondaryNode);
        diagnostics.push({
          check: 'Flux location API',
          outcome: 'success',
          endpoint: locationUrl,
          node: secondaryNode,
          detail: reused
            ? `All distinct secondary locations were already attempted; retrying ${secondaryNode}`
            : `Selected an untried location different from primary ${primaryIp}`,
        });
        log.info(`${reused ? 'Reusing' : 'Found'} secondary node from location API (primary ${primaryIp}): ${secondaryNode}`);
        return secondaryNode;
      }

      diagnostics.push({
        check: 'Flux location API',
        outcome: 'failed',
        endpoint: locationUrl,
        node: primaryIp,
        detail: `Only the primary IP was available (${locations.length} location record(s))`,
      });
      log.warn(`All location nodes match primary IP ${primaryIp} for ${appname}`);
      return null;
    }

    diagnostics.push({
      check: 'Flux location API',
      outcome: 'failed',
      endpoint: locationUrl,
      detail: 'Primary IP was unavailable, so a safe secondary could not be identified',
    });
    log.error(`Cannot select secondary node for ${appname}: primary IP is required`);
    return null;
  } catch (error) {
    diagnostics.push({
      check: 'Flux location API',
      outcome: 'failed',
      endpoint: locationUrl,
      ...getRequestFailure(error),
    });
    log.error(`Failed to get location data for ${appname}:`, error.message);
    return null;
  }
}

/**
 * Gets the first secondary/backup node IP:port for a given app.
 * Uses FDM HAProxy statistics first, then falls back to FDM appips + location API.
 *
 * @async
 * @param {string} appname - The name of the application
 * @returns {Promise<Object>} Selected node and the diagnostic trail used to select it.
 */
async function getSecondaryNodeSelection(appname, excludedNodes = new Set()) {
  const diagnostics = [];
  let verifiedLocations;
  try {
    verifiedLocations = await registryConsensus.getLocations(appname);
  } catch (error) {
    diagnostics.push({
      check: 'Flux app locations', outcome: 'failed', errorCode: error.code, detail: error.message,
    });
    return {
      node: null, primaryIp: null, reason: error.message, diagnostics,
    };
  }
  const statsUrl = `${getFdmBaseUrl(appname)}/fluxstatistics;csv?scope=${encodeURIComponent(appname)}_`;
  try {
    const response = await axios.get(statsUrl, {
      httpsAgent, maxRedirects: 0, timeout: 30000, maxContentLength: 8 * 1024 * 1024, responseType: 'text',
    });

    if (!response.data) {
      diagnostics.push({
        check: 'FDM HAProxy statistics',
        outcome: 'failed',
        endpoint: statsUrl,
        httpStatus: response.status,
        detail: 'FDM returned an empty statistics response',
      });
      log.error(`No data received from HAProxy statistics for ${appname}`);
    } else {
      const secondaryNode = parseSecondaryNodeFromHAProxyStats(response.data, appname);
      const confirmed = verifiedLocations.some((location) => formatLocationNode(location.ip) === secondaryNode);
      if (secondaryNode && !excludedNodes.has(secondaryNode)
        && confirmed) {
        diagnostics.push({
          check: 'FDM HAProxy statistics',
          outcome: 'success',
          endpoint: statsUrl,
          node: secondaryNode,
          detail: 'Selected an UP backup node or second UP active node',
        });
        log.info(`Secondary/backup node for ${appname}: ${secondaryNode}`);
        return {
          node: secondaryNode,
          primaryIp: null,
          reason: null,
          diagnostics,
        };
      }

      if (secondaryNode) {
        diagnostics.push({
          check: 'FDM HAProxy statistics',
          outcome: 'skipped',
          endpoint: statsUrl,
          node: secondaryNode,
          detail: confirmed ? 'Previously attempted node was skipped while looking for another secondary' : 'Gateway candidate was not confirmed by independent location backends',
        });
        log.info(`Skipping previously attempted HAProxy node for ${appname}: ${secondaryNode}`);
      }

      if (!secondaryNode) {
        diagnostics.push({
          check: 'FDM HAProxy statistics',
          outcome: 'failed',
          endpoint: statsUrl,
          httpStatus: response.status,
          detail: 'No UP backup node or second UP active node was present',
        });
        log.info(`HAProxy statistics for ${appname} did not yield a secondary node`);
      }
    }
  } catch (error) {
    diagnostics.push({
      check: 'FDM HAProxy statistics',
      outcome: 'failed',
      endpoint: statsUrl,
      ...getRequestFailure(error),
    });
    log.error(`Failed to get HAProxy statistics for ${appname}`, { error: error.message });
  }

  log.info(`Using appips/location fallback for secondary node selection (${appname})`);
  const primaryIp = await getPrimaryNodeIp(appname, diagnostics);
  if (!primaryIp) {
    log.error(
      `Failed to select secondary node for ${appname}: appips did not return a primary IP; location API fallback requires primary node identification`,
    );
    return {
      node: null,
      primaryIp: null,
      reason: 'FDM appips did not return a primary IP',
      diagnostics,
    };
  }
  const secondaryNode = await getSecondaryNodeFromLocationApi(
    appname,
    primaryIp,
    diagnostics,
    excludedNodes,
  );
  return {
    node: secondaryNode,
    primaryIp,
    reason: secondaryNode ? null : diagnostics[diagnostics.length - 1]?.detail,
    diagnostics,
  };
}

async function getSecondaryNodeFromHAProxy(appname) {
  const selection = await getSecondaryNodeSelection(appname);
  return selection.node;
}

async function getLoginPhraseDetailed(node) {
  const endpoint = `${node}/id/loginphrase`;
  try {
    const response = await axios.get(endpoint, { httpsAgent, maxRedirects: 0, timeout: 30000 });
    if (response.data.status === 'error') {
      const apiMessage = getSafeApiMessage(response.data) || 'unspecified node API error';
      const reason = 'Selected Flux node API is unavailable for backup authentication: login phrase endpoint returned an error response';
      log.error(`Failed to get login phrase from Flux API: ${reason}; nodeMessage=${apiMessage}`);
      return {
        phrase: null,
        reason,
        diagnostic: {
          check: 'Flux node login phrase',
          outcome: 'failed',
          endpoint,
          node,
          httpStatus: response.status,
          detail: 'Node API responded but did not provide a login phrase',
        },
      };
    }
    if (!response.data.data) {
      const reason = 'Selected Flux node API is unavailable for backup authentication: login phrase response was empty';
      return {
        phrase: null,
        reason,
        diagnostic: {
          check: 'Flux node login phrase',
          outcome: 'failed',
          endpoint,
          node,
          httpStatus: response.status,
          detail: 'Node API responded but did not provide a login phrase',
        },
      };
    }
    if (!nodeAuthentication.isValidNodeLoginPhrase(response.data.data)) {
      return {
        phrase: null,
        reason: 'Node returned an invalid or expired login phrase',
        diagnostic: {
          check: 'Flux node login phrase',
          outcome: 'failed',
          endpoint,
          node,
          httpStatus: response.status,
          detail: 'Node returned an invalid or expired login phrase',
        },
      };
    }
    return {
      phrase: response.data.data,
      reason: null,
      diagnostic: {
        check: 'Flux node login phrase',
        outcome: 'success',
        endpoint,
        node,
        httpStatus: response.status,
        detail: 'Login phrase received',
      },
    };
  } catch (error) {
    log.error(`Failed to get login phrase from Flux API: ${error.message}`, { stack: error.stack });
    const requestFailure = getRequestFailure(error);
    const reason = error.response
      ? `Selected Flux node API is unavailable for backup authentication: HTTP ${error.response.status}`
      : `Selected Flux node API is unreachable: ${requestFailure.detail}`;
    return {
      phrase: null,
      reason,
      diagnostic: {
        check: 'Flux node login phrase',
        outcome: 'failed',
        endpoint,
        node,
        ...requestFailure,
        detail: reason,
      },
    };
  }
}

function signMessage(message, pk, strMessageMagic) {
  try {
    const privateKey = bitcoinMessage.privateKeyFromString(pk);
    const signature = bitcoinMessage.sign(message, privateKey, true, strMessageMagic);
    return signature.toString('base64');
  } catch (e) {
    log.error(`Error signing message: ${e.message}`, { stack: e.stack });
    throw e;
  }
}

async function verifyLoginDetailed(zelid, privateKeySign, node) {
  try {
    // Resolve before contacting the node or signing anything, including callers
    // that invoke this lower-level helper without the team credential wrapper.
    // eslint-disable-next-line no-param-reassign
    node = nodeAuthentication.authenticatedNodeOrigin(node);
  } catch (error) {
    return nodeAuthentication.teamAuthFailure(node, error);
  }
  const diagnostics = [];
  const verifyEndpoint = `${node}/id/verifylogin`;
  try {
    const loginPhraseResult = await getLoginPhraseDetailed(node);
    diagnostics.push(loginPhraseResult.diagnostic);
    if (!loginPhraseResult.phrase) {
      log.error('Failed to get login phrase');
      return {
        zelidAuth: null,
        reason: loginPhraseResult.reason || loginPhraseResult.diagnostic.detail,
        diagnostics,
      };
    }

    let signature;
    try {
      signature = signMessage(loginPhraseResult.phrase, privateKeySign);
    } catch (error) {
      diagnostics.push({
        check: 'Middleware login signing',
        outcome: 'failed',
        node,
        detail: error.message,
      });
      return { zelidAuth: null, reason: error.message, diagnostics };
    }
    const loginInfo = {
      zelid,
      signature,
      loginPhrase: loginPhraseResult.phrase,
    };

    const response = await axios.post(
      verifyEndpoint,
      qs.stringify(loginInfo),
      { httpsAgent, maxRedirects: 0, timeout: 30000 },
    );

    if (response.data.status === 'success') {
      const zelidAuth = qs.stringify(loginInfo);
      diagnostics.push({
        check: 'Flux node login verification',
        outcome: 'success',
        endpoint: verifyEndpoint,
        node,
        httpStatus: response.status,
        detail: 'Authentication successful',
      });
      log.info('Authentication successful');
      return { zelidAuth, reason: null, diagnostics };
    }

    const detail = getSafeApiMessage(response.data) || 'Node rejected login verification';
    diagnostics.push({
      check: 'Flux node login verification',
      outcome: 'failed',
      endpoint: verifyEndpoint,
      node,
      httpStatus: response.status,
      detail,
    });
    log.warn(`Login verification failed: ${detail}`);
    return { zelidAuth: null, reason: detail, diagnostics };
  } catch (error) {
    diagnostics.push({
      check: 'Flux node login verification',
      outcome: 'failed',
      endpoint: verifyEndpoint,
      node,
      ...getRequestFailure(error),
    });
    log.error(`Error in verifyLogin: ${error.message}`, { stack: error.stack });
    return { zelidAuth: null, reason: error.message, diagnostics };
  }
}

async function verifyLogin(zelid, privateKeySign, node) {
  const result = await verifyLoginDetailed(zelid, privateKeySign, node);
  return result.zelidAuth || false;
}

async function getTeamCredentials() {
  const [primaryId, primaryKey, secondaryId, secondaryKey] = await Promise.all([
    Vault.getKey('teamFluxID'),
    Vault.getKey('teamPK'),
    Vault.getKey('teamFluxID2'),
    Vault.getKey('teamPK2'),
  ]);
  const credentials = [];
  if (primaryId && primaryKey) {
    credentials.push({ label: 'primary', zelid: primaryId, privateKey: primaryKey });
  }
  if (secondaryId && secondaryKey
    && (secondaryId !== primaryId || secondaryKey !== primaryKey)) {
    credentials.push({ label: 'secondary', zelid: secondaryId, privateKey: secondaryKey });
  }
  return credentials;
}

async function isTeamFluxId(zelid) {
  if (!zelid) return false;
  const [primaryId, secondaryId] = await Promise.all([
    Vault.getKey('teamFluxID'),
    Vault.getKey('teamFluxID2'),
  ]);
  const canonical = (identity) => {
    if (typeof identity !== 'string') return null;
    if (/^0x[a-f0-9]{40}$/i.test(identity)) return identity.toLowerCase();
    if (/^(?:0[23][a-f0-9]{64}|04[a-f0-9]{128})$/i.test(identity)) {
      return bitcoinMessage.publicKeyToAddress(identity);
    }
    return identity;
  };
  const signingIdentity = canonical(zelid);
  return signingIdentity !== null && [canonical(primaryId), canonical(secondaryId)].includes(signingIdentity);
}

function labelLoginDiagnostics(diagnostics, credentialLabel) {
  return (diagnostics || []).map((diagnostic) => ({
    ...diagnostic,
    check: `${diagnostic.check} (${credentialLabel} credentials)`,
    credential: credentialLabel,
  }));
}

function reachedCredentialVerification(result) {
  return (result.diagnostics || []).some((diagnostic) => (
    diagnostic.check === 'Flux node login phrase' && diagnostic.outcome === 'success'
  ));
}

function isExplicitAuthorizationFailure(result) {
  const diagnostics = result?.diagnostics || [];
  if (diagnostics.some((diagnostic) => (
    diagnostic.httpStatus === 401 || diagnostic.httpStatus === 403
  ))) return true;

  const details = [
    result?.error,
    ...diagnostics.map((diagnostic) => diagnostic.detail),
  ].filter(Boolean).join(' ');
  return /unauthori[sz]ed|access denied|forbidden|session expired/i.test(details);
}

async function verifyTeamLoginDetailed(node, verifier = verifyLoginDetailed) {
  try {
    // eslint-disable-next-line no-param-reassign
    node = nodeAuthentication.authenticatedNodeOrigin(node);
  } catch (error) {
    return nodeAuthentication.teamAuthFailure(node, error);
  }
  const credentials = await getTeamCredentials();
  if (credentials.length === 0) {
    return {
      zelidAuth: null,
      reason: 'No complete team Flux credentials are configured',
      diagnostics: [{
        check: 'Team Flux credentials',
        outcome: 'failed',
        node,
        detail: 'Configure teamFluxID/teamPK or teamFluxID2/teamPK2',
      }],
    };
  }

  const diagnostics = [];
  let lastResult = null;
  for (let index = 0; index < credentials.length; index += 1) {
    const credential = credentials[index];
    // eslint-disable-next-line no-await-in-loop
    const result = await verifier(credential.zelid, credential.privateKey, node);
    lastResult = result;
    diagnostics.push(...labelLoginDiagnostics(result.diagnostics, credential.label));
    if (result.zelidAuth) {
      if (credential.label === 'secondary') {
        log.info(`Authenticated with ${node} using secondary team credentials`);
      }
      return {
        ...result,
        diagnostics,
        credential: credential.label,
      };
    }

    const hasAnotherCredential = index + 1 < credentials.length;
    if (!hasAnotherCredential || !reachedCredentialVerification(result)) break;
    log.warn(`Primary team authentication was rejected by ${node}; trying secondary credentials`);
  }

  return {
    zelidAuth: null,
    reason: lastResult?.reason || `Failed to authenticate with ${node}`,
    diagnostics,
    credential: null,
  };
}

async function verifyTeamLogin(node) {
  const result = await verifyTeamLoginDetailed(node);
  return result.zelidAuth || false;
}

/**
 * Checks whether an app is expired via global app specifications.
 * Expired apps return success with an empty data array.
 *
 * @async
 * @param {string} appname
 * @returns {Promise<boolean|null>} - true if expired, false if active, null if check failed
 */
async function isAppExpiredInGlobalSpecs(appname) {
  try {
    return await registryConsensus.getAppSpecs(appname, { fresh: true }) === null;
  } catch (error) {
    log.warn(`App expiry confirmation failed for ${appname}: ${error.message}`);
    return null;
  }
}

/**
 * Retrieves all global app specifications and filters for apps with Syncthing components.
 * Plain apps are checked directly. Enterprise apps (encrypted compose) have their
 * AES key unwrapped by SAS over mTLS, then are decrypted locally before checking
 * containerData prefixes s:, r:, or g:.
 *
 * @async
 * @returns {Promise<Object|false>} Discovery results and cache changes, or false on fetch failure.
 */
async function discoverAppsWithSyncthing(
  cacheByName = new Map(),
  knownAppsByName = new Map(),
) {
  try {
    const result = await axios({
      method: 'get',
      url: `${enterpriseCrypto.FLUX_API}/apps/globalappsspecifications`,
      httpsAgent,
      maxRedirects: 0,
      timeout: 120000,
      headers: { 'x-apicache-bypass': 'true' },
    });

    if (!result.data || result.data.status !== 'success' || !Array.isArray(result.data.data)) {
      return false;
    }

    const allApps = result.data.data;
    const appsWithSyncthing = [];
    const cacheUpdates = [];
    const unresolvedEnterpriseAppNames = new Set();

    const plainApps = allApps.filter((app) => !enterpriseCrypto.isEnterpriseApp(app));
    const enterpriseApps = allApps.filter((app) => enterpriseCrypto.isEnterpriseApp(app));
    const currentEnterpriseAppNames = enterpriseApps.map((app) => app.name);
    const enterpriseAppsToDecrypt = [];
    let cacheHits = 0;
    let bootstrapHits = 0;
    let decryptFailures = 0;

    plainApps.forEach((app) => {
      const entry = enterpriseCrypto.buildSyncthingAppEntry(app);
      if (entry) {
        appsWithSyncthing.push(entry);
      }
    });

    enterpriseApps.forEach((app) => {
      const reusable = enterpriseDiscoveryCache.getReusableDiscovery(
        app,
        cacheByName,
        knownAppsByName,
      );
      if (!reusable) {
        enterpriseAppsToDecrypt.push(app);
        return;
      }
      if (reusable.source === 'cache') cacheHits += 1;
      if (reusable.source === 'bootstrap') bootstrapHits += 1;
      if (reusable.entry) appsWithSyncthing.push(reusable.entry);
      if (reusable.cacheUpdate) cacheUpdates.push(reusable.cacheUpdate);
    });

    if (enterpriseAppsToDecrypt.length > 0) {
      try {
        await enterpriseCrypto.assertSasConfigured();
      } catch (error) {
        log.error(`SAS enterprise decryption is unavailable: ${error.message}`);
        enterpriseAppsToDecrypt.forEach((app) => unresolvedEnterpriseAppNames.add(app.name));
        decryptFailures = enterpriseAppsToDecrypt.length;
      }

      if (decryptFailures === 0) {
        log.info(`Decrypting ${enterpriseAppsToDecrypt.length} new or changed enterprise apps through SAS`);
        for (let i = 0; i < enterpriseAppsToDecrypt.length; i += 1) {
          const app = enterpriseAppsToDecrypt[i];
          try {
            const decryptedFields = await enterpriseCrypto.decryptEnterpriseSpecWithSas(app);
            const decryptedSpec = {
              ...app,
              compose: decryptedFields.compose || [],
              contacts: decryptedFields.contacts || [],
            };
            const entry = enterpriseCrypto.buildSyncthingAppEntry(decryptedSpec);
            if (entry) appsWithSyncthing.push(entry);
            const cacheUpdate = enterpriseDiscoveryCache.buildCacheUpdate(app, entry);
            if (cacheUpdate) cacheUpdates.push(cacheUpdate);
          } catch (error) {
            decryptFailures += 1;
            unresolvedEnterpriseAppNames.add(app.name);
            log.warn(`Failed to decrypt enterprise app ${app.name} through SAS: ${error.message}`);
          }
        }
      }
    }

    const discoverySummary = [
      `found=${appsWithSyncthing.length}`,
      `plainSpecs=${plainApps.length}`,
      `enterpriseSpecs=${enterpriseApps.length}`,
      `cacheHits=${cacheHits}`,
      `bootstrapped=${bootstrapHits}`,
      `decrypted=${enterpriseAppsToDecrypt.length - decryptFailures}`,
      `decryptFailures=${decryptFailures}`,
    ].join(', ');
    log.info(`Syncthing discovery complete: ${discoverySummary}`);
    return {
      apps: appsWithSyncthing,
      cacheUpdates,
      currentEnterpriseAppNames,
      unresolvedEnterpriseAppNames,
    };
  } catch (e) {
    log.error('Failed to fetch global app specifications', e);
    return false;
  }
}

async function getAppsWithSyncthing() {
  const discovery = await discoverAppsWithSyncthing();
  return discovery ? discovery.apps : false;
}

const FILE_OPERATION_TERMINAL_STATES = ['Succeeded', 'Failed', 'Canceled', 'Evicted'];
const FILE_OPERATION_TIMEOUT_MS = 10 * 60 * 1000;
const FILE_OPERATION_MAX_BUSY_RETRIES = 12;

function isMissingPathResponse(data) {
  const code = data?.data?.code || data?.code;
  if (code === 'ENOENT') return true;
  const message = getSafeApiMessage(data) || '';
  return /ENOENT|no such file|does not exist/i.test(message);
}

function retryAfterMs(headers, fallbackSeconds = 5) {
  const seconds = Number(headers?.['retry-after']);
  return (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) : fallbackSeconds) * 1000;
}

/**
 * Ask the node for the full appdata archive of each component
 * (appendbackuptask), and give it time to write it.
 */
function authenticatedNodeRequest(options) {
  return axios({
    ...options,
    url: nodeAuthentication.authenticatedNodeUrl(options.url).href,
    httpsAgent,
    maxRedirects: 0,
  });
}

/**
 * Where appendbackuptask writes a component's full archive, which is also
 * where the owner's own "Create Backup" lands.
 */
const fullArchiveName = (component) => `backup_${component.toLowerCase()}.tar.gz`;

/** How often a cut backup is looked for. */
const CUT_BACKUP_POLL_MS = 30 * 1000;
/** Polls in which nothing appeared or grew before it is given up: 5 minutes. */
const CUT_BACKUP_STALL_POLLS = 10;
/**
 * 35 minutes in all. A node archives at 3 MB/s or more, measured wall clock on
 * full backups, and FluxDrive takes 5 GiB at most: 29 minutes.
 */
const CUT_BACKUP_MAX_POLLS = 70;
/** Polls in a row the archives keep their size before they are fetched. */
const CUT_BACKUP_SETTLED_POLLS = 2;
/** How FluxOS answers a listing of a folder with no archive in it. */
const NO_ARCHIVE_LISTED = /no matching mount found/i;

/** The full archive of each component as the node lists it, or null where there is none. */
async function listFullArchives(node, zelidAuth, appname, componentList) {
  const get = async (url, timeout) => {
    const { data } = await authenticatedNodeRequest({
      method: 'get', url, headers: { zelidauth: zelidAuth }, timeout, httpsAgent, maxRedirects: 0,
    });
    if (data?.status !== 'success') throw new Error(getSafeApiMessage(data) || 'the node refused the listing');
    return data.data;
  };
  const archives = [];
  for (let i = 0; i < componentList.length; i += 1) {
    const component = componentList[i];
    const { mount } = await get(`${node}/backup/getvolumedataofcomponent/${appname}/${component}/B/0/mount`, 10000);
    const folder = encodeURIComponent(`${mount}/backup/local`);
    const files = await get(`${node}/backup/getlocalbackuplist/${folder}/B/0/true/${appname}`, 30000)
      .catch((error) => {
        if (NO_ARCHIVE_LISTED.test(error.message)) return [];
        throw error;
      });
    const name = fullArchiveName(component);
    archives.push((Array.isArray(files) ? files : []).find((file) => String(file.name).toLowerCase() === name) || null);
  }
  return archives;
}

/**
 * Wait for the archives of a backup whose answer was cut: the node goes on
 * without the connection. A size that stops changing only says when to fetch;
 * whether the file is whole is checked on the download (assertCompleteTarGz).
 *
 * @param {Array} before - listFullArchives from before the request
 * @throws when no new archive settles in time
 */
async function waitForCutBackup(node, zelidAuth, appname, componentList, before) {
  const maxBytes = config.fluxDriveMaxFileSizeMb * 1024 * 1024;
  let previous = null;
  let stalled = 0;
  let settled = 0;
  // Listings that failed one after another: one now and then says nothing.
  let failures = 0;
  for (let poll = 1; before && poll <= CUT_BACKUP_MAX_POLLS && stalled < CUT_BACKUP_STALL_POLLS; poll += 1) {
    await new Promise((resolve) => { setTimeout(resolve, CUT_BACKUP_POLL_MS); });
    let now = null;
    try {
      now = await listFullArchives(node, zelidAuth, appname, componentList);
    } catch (error) {
      log.warn(`Could not look for the cut backup of ${appname}: ${error.message}`);
    }
    if (now === null) {
      failures += 1;
      if (failures >= CUT_BACKUP_STALL_POLLS) break;
    } else {
      failures = 0;
      // One past what FluxDrive takes can never be stored: no use waiting.
      if (now.some((file, i) => file && file.create !== before[i]?.create && Number(file.size) > maxBytes)) {
        const over = new Error(`The node's answer was cut and the archive is over FluxDrive's ${config.fluxDriveMaxFileSizeMb} MB limit`);
        over.failureStage = 'backup_interrupted';
        throw over;
      }
      // One that was there before the request is an older run's.
      const fresh = now.map((file, i) => (file && file.create !== before[i]?.create ? `${file.create}:${file.size}` : ''));
      const seen = fresh.join('|');
      const unchanged = seen === previous;
      const ready = now.every((file, i) => fresh[i] && Number(file.size) > 0);
      settled = ready && unchanged ? settled + 1 : 0;
      if (settled >= CUT_BACKUP_SETTLED_POLLS) return;
      stalled = unchanged || !fresh.some(Boolean) ? stalled + 1 : 0;
      previous = seen;
    }
  }
  const error = new Error('The node\'s answer was cut and no finished archive appeared; the app is not stopped again for another try on this node');
  error.failureStage = 'backup_interrupted';
  throw error;
}

async function requestFullBackupOnNode(node, zelidAuth, appname, componentList, diagnostics) {
  const createEndpoint = `${node}/apps/appendbackuptask`;
  const backupPayload = {
    appname,
    backup: componentList.map((component) => ({
      component,
      backup: true,
    })),
  };

  // What is there already, to tell this run's archives from an older one. Tried
  // twice: without it a cut answer cannot be picked up.
  const list = () => listFullArchives(node, zelidAuth, appname, componentList);
  const before = await list().catch(list).catch((error) => {
    log.warn(`Could not list the archives of ${appname} before its backup: ${error.message}`);
    return null;
  });

  // Make the backup request
  let backupResponse;
  try {
    backupResponse = await authenticatedNodeRequest({
      method: 'post',
      url: createEndpoint,
      headers: {
        'Content-Type': 'application/json',
        zelidauth: zelidAuth,
      },
      data: backupPayload,
      timeout: 300000, // 5 minutes timeout for backup process
      httpsAgent,
      maxRedirects: 0,
    });
  } catch (error) {
    // Cut after the node had started answering: a connection silent for about
    // two minutes, as it is while a large archive is written, does not stay up.
    const answered = error.response?.status ?? error.request?.res?.statusCode;
    if (!error.isAxiosError || answered !== 200) throw error;
    log.warn(`The answer to the backup of ${appname} was cut (${error.message}); waiting for the node to finish`);
    await waitForCutBackup(node, zelidAuth, appname, componentList, before);
    diagnostics.push({
      check: 'Flux node backup creation',
      outcome: 'success',
      endpoint: createEndpoint,
      node,
      detail: 'The answer was cut; the archive was picked up once it stopped growing',
    });
    return { cut: true };
  }

  const { data } = backupResponse;
  // FluxOS streams progress and refusals with HTTP 200. Its success path ends
  // with "Finalizing..." and its stream can contain literal backslash-n breaks.
  const lastLine = typeof data === 'string'
    ? data.split(/\\n|\r?\n/).map((line) => line.trim()).filter(Boolean).pop()
    : null;
  if (lastLine !== 'Finalizing...' && data?.status !== 'success') {
    const detail = getSafeApiMessage(data) || lastLine?.slice(0, 240);
    const error = new Error(detail
      ? `Flux node did not confirm backup completion: ${detail}`
      : 'Flux node did not confirm backup completion');
    error.response = { status: backupResponse.status };
    // Whole: the message above is cut short, and every component counts.
    error.refusal = lastLine;
    throw error;
  }

  diagnostics.push({
    check: 'Flux node backup creation',
    outcome: 'success',
    endpoint: createEndpoint,
    node,
    httpStatus: backupResponse.status,
    detail: 'Node accepted the backup task',
  });

  log.info(`Backup task created successfully for ${appname}`);

  // Wait longer for backup creation to ensure files are generated
  log.info(`Waiting for backup files to be created for ${appname}...`);
  await new Promise((resolve) => { setTimeout(resolve, 5 * 60 * 1000); }); // Wait 5 minutes
  return { cut: false };
}

/**
 * How long a listing may take. The node adds up the size of every folder it
 * lists, so one holding a large world is slow: about 19 s for 1.3 GB in
 * 476,095 files, on a local disk (2026-12-31).
 */
const LIST_FOLDER_TIMEOUT_MS = 60 * 1000;

/**
 * List a directory of a component's volume.
 *
 * @param {string} folder - path relative to the volume root (appdata/...)
 * @returns {Promise<Array|null>} the entries, or null when the directory does not exist
 * @throws when the node cannot answer, so a transient failure is never read as "missing"
 */
async function listVolumeFolder(node, zelidAuth, appname, component, folder) {
  const endpoint = `${node}/apps/getfolderinfo/${appname}/${component}/${encodeURIComponent(folder)}`;
  const response = await authenticatedNodeRequest({
    method: 'get',
    url: endpoint,
    headers: { zelidauth: zelidAuth },
    timeout: LIST_FOLDER_TIMEOUT_MS,
    httpsAgent,
    maxRedirects: 0,
  });
  const { data } = response;
  if (data?.status === 'success' && Array.isArray(data.data)) return data.data;
  if (data?.status === 'error' && isMissingPathResponse(data)) return null;
  const error = new Error(`Could not list ${folder}: ${getSafeApiMessage(data) || 'unexpected response'}`);
  error.endpoint = endpoint;
  throw error;
}

/** Create a directory on the volume; one that already exists is fine. */
async function ensureVolumeFolder(node, zelidAuth, appname, component, folder) {
  const endpoint = `${node}/apps/createfolder/${appname}/${component}/${encodeURIComponent(folder)}`;
  const response = await authenticatedNodeRequest({
    method: 'get',
    url: endpoint,
    headers: { zelidauth: zelidAuth },
    timeout: 60000,
    httpsAgent,
    maxRedirects: 0,
    validateStatus: () => true,
  });
  const { data } = response;
  if (data?.status === 'success') return;
  const code = data?.data?.code || data?.code;
  const message = getSafeApiMessage(data) || `HTTP ${response.status}`;
  if (code === 'EEXIST' || /already exists|file exists/i.test(message)) return;
  const error = new Error(`Could not create ${folder}: ${message}`);
  error.endpoint = endpoint;
  throw error;
}

/**
 * Run one of FluxOS's volume file operations and wait for it to finish.
 *
 * The node answers 200 when the operation finished inline, 202 with a job to
 * poll when it continues in the background, and 503 with Retry-After when
 * another operation holds this app's volume. A job's outcome is its status
 * field, never the HTTP code: a failed job is a 200 that says Failed.
 *
 * @param {string} label - the operation's name, which starts every error message
 * @param {object} request - the axios request, without headers or agent
 * @param {function(object): void} [onAnswer] - sees the final non-503 answer
 *   first, to throw for a status this operation gives its own meaning
 * @throws when the node refuses, the job does not succeed, or it outlives
 *   FILE_OPERATION_TIMEOUT_MS
 */
async function runVolumeOperation(node, zelidAuth, label, request, onAnswer = () => {}) {
  let response;
  for (let attempt = 0; ; attempt += 1) {
    response = await authenticatedNodeRequest({
      ...request,
      headers: { ...(request.data ? { 'Content-Type': 'application/json' } : {}), zelidauth: zelidAuth },
      timeout: 60000,
      httpsAgent,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (response.status !== 503 || attempt >= FILE_OPERATION_MAX_BUSY_RETRIES) break;
    const waitMs = retryAfterMs(response.headers);
    await new Promise((resolve) => { setTimeout(resolve, waitMs); });
  }

  const body = response.data;
  onAnswer(response);
  if (response.status === 202 && body?.data?.jobId) {
    const offered = body.data.statusUrl;
    // Only a path on this node: an offered URL naming another host would carry the zelidauth there.
    const statusPath = typeof offered === 'string' && offered.startsWith('/') && !offered.startsWith('//')
      ? offered
      : `/apps/operations/${body.data.jobId}`;
    const giveUpAt = Date.now() + FILE_OPERATION_TIMEOUT_MS;
    let failures = 0;
    while (Date.now() < giveUpAt) {
      await new Promise((resolve) => { setTimeout(resolve, 2000); });
      try {
        const poll = await authenticatedNodeRequest({
          method: 'get',
          url: `${node}${statusPath}`,
          headers: { zelidauth: zelidAuth },
          timeout: 30000,
          httpsAgent,
          maxRedirects: 0,
        });
        const view = poll.data?.data || {};
        if (FILE_OPERATION_TERMINAL_STATES.includes(view.status)) {
          if (view.status === 'Succeeded') return;
          const failed = new Error(`${label} ${view.status}: ${view.error?.detail || view.error?.title || 'no detail'}`);
          failed.terminal = true;
          throw failed;
        }
        failures = 0;
      } catch (error) {
        if (error.terminal) throw error;
        failures += 1;
        if (failures >= 3) throw error;
      }
    }
    throw new Error(`${label} did not finish within ${FILE_OPERATION_TIMEOUT_MS / 60000} minutes`);
  }
  if (response.status < 200 || response.status >= 300 || body?.status === 'error') {
    throw new Error(`${label} refused: ${getSafeApiMessage(body) || `HTTP ${response.status}`}`);
  }
}

/** Run compressobject and wait for it to finish. */
async function compressOnNode(node, zelidAuth, payload) {
  await runVolumeOperation(node, zelidAuth, 'compressobject', {
    method: 'post',
    url: `${node}/apps/compressobject`,
    data: payload,
  }, (response) => {
    if (response.status === 404) {
      throw new Error('Node does not support compressobject (FluxOS older than 8.18.0)');
    }
  });
}

/**
 * Delete a file or folder of a component's volume. One already gone is fine:
 * the node removes with rm -rf, which succeeds on a missing path.
 *
 * @param {string} object - path relative to the volume root
 * @throws when the node does not confirm the removal
 */
async function removeVolumeObject(node, zelidAuth, appname, component, object) {
  const endpoint = `${node}/apps/removeobject/${appname}/${component}/${encodeURIComponent(object)}`;
  try {
    await runVolumeOperation(node, zelidAuth, 'removeobject', { method: 'get', url: endpoint });
  } catch (error) {
    error.endpoint = endpoint;
    throw error;
  }
}

const NOTHING_INDEXED = /^(.+?): nothing in the sync index yet - cannot confirm this copy holds the data$/;

/**
 * The components a node refused to back up only because its sync index holds
 * nothing for them; empty for any other answer.
 */
function componentsWithNothingIndexed(refusal) {
  const summary = /^Refusing to back up an incomplete copy - (.+)\. Back up from /.exec(refusal || '')?.[1];
  const named = (summary ? summary.split('; ') : []).map((part) => NOTHING_INDEXED.exec(part)?.[1]);
  return named.every(Boolean) ? named : [];
}

/** How many folders are looked through before a volume is not called empty. */
const EMPTY_CHECK_MAX_FOLDERS = 50;
const SYNC_MARKERS = new Set(['.stfolder', '.stignore']);

/** Whether a component's appdata holds no byte of the app's, on the given node. */
async function holdsNothing(node, zelidAuth, appname, component) {
  const folders = ['appdata'];
  for (let i = 0; i < folders.length; i += 1) {
    if (i >= EMPTY_CHECK_MAX_FOLDERS) return false;
    const entries = await listVolumeFolder(node, zelidAuth, appname, component, folders[i]);
    // A folder that cannot be found proves nothing about what it held.
    if (!entries) return false;
    const own = entries.filter((entry) => !SYNC_MARKERS.has(entry.name));
    if (own.some((entry) => !entry.isDirectory && !(entry.isFile && entry.size === 0))) return false;
    own.filter((entry) => entry.isDirectory).forEach((entry) => folders.push(`${folders[i]}/${entry.name}`));
  }
  return true;
}

/**
 * The full backup, leaving out components that hold nothing. A node refuses the
 * whole app when one synced component has nothing in its sync index, which an
 * empty helper (ddns) never has. Emptiness is read on the primary: an empty
 * standby is the very thing the node is guarding against. One that an earlier
 * backup holds data of is never left out.
 *
 * @returns {Promise<{components: string[], cut: boolean}>} the components
 *   backed up, and whether their archives still have to be proven whole
 */
async function requestFullBackup(node, zelidAuth, appname, componentList, diagnostics, reachPrimary, hadData) {
  try {
    const { cut } = await requestFullBackupOnNode(node, zelidAuth, appname, componentList, diagnostics);
    return { components: componentList, cut };
  } catch (error) {
    const named = componentsWithNothingIndexed(error.refusal);
    const rest = componentList.filter((component) => !named.includes(component));
    if (!reachPrimary || !hadData || named.length === 0 || rest.length === 0) throw error;
    try {
      // Emptied since its last backup: that is a loss to report, and counting
      // runs without it would age out the copies that still hold its data.
      for (let i = 0; i < named.length; i += 1) {
        if (await hadData(named[i])) throw error;
      }
      const primary = await reachPrimary();
      for (let i = 0; i < named.length; i += 1) {
        if (!await holdsNothing(primary.node, primary.zelidAuth, appname, named[i])) throw error;
      }
    } catch (checkError) {
      if (checkError !== error) log.warn(`Could not see on the primary whether ${named.join(', ')} of ${appname} is empty: ${checkError.message}`);
      throw error;
    }
    log.info(`Leaving ${named.join(', ')} of ${appname} out of the backup: nothing in it on the primary`);
    diagnostics.push({
      check: 'Empty components', outcome: 'skipped', node, detail: `Nothing to back up in ${named.join(', ')}`,
    });
    const { cut } = await requestFullBackupOnNode(node, zelidAuth, appname, rest, diagnostics);
    return { components: rest, cut };
  }
}

/** The empty folder every partial archive starts with; see backupProfiles.PROFILE_MARKER_DIR. */
const PROFILE_MARKER = `appdata/${backupProfiles.PROFILE_MARKER_DIR}`;
/** How often, and how many times, to look for a marker made on the primary to reach the standby. */
const PROFILE_MARKER_SYNC_WAIT_MS = 15 * 1000;
const PROFILE_MARKER_SYNC_CHECKS = 8;

/** FluxOS 8.21+ refusing a write on a standby, whose copy follows the primary's. */
function isReadOnlyCopyRefusal(error) {
  return /read-only copy/i.test(error?.message || '');
}

/**
 * Make sure the marker is on the node the archive is written on.
 *
 * Since FluxOS 8.21 a standby refuses writes into appdata, which is the
 * replicated part of its volume: syncthing would never send them and the
 * standby reverts them. The marker is then made on the primary, which owns
 * the copy, and arrives on the standby like any other file. Being an empty
 * folder, it is harmless to the game, and once there it stays: later backups
 * find it and ask the primary for nothing. A full backup carries it too, and
 * is still told apart by its first entry, `./`.
 *
 * @param {function(): Promise<{node: string, zelidAuth: string}>} [reachPrimary]
 * @throws when the marker cannot be put on this node
 */
async function ensureProfileMarker(node, zelidAuth, appname, component, reachPrimary) {
  const present = () => listVolumeFolder(node, zelidAuth, appname, component, PROFILE_MARKER);
  if (await present()) return;
  try {
    // Accepted by a primary, a standby on FluxOS older than 8.21, and an app with no synced copy.
    await ensureVolumeFolder(node, zelidAuth, appname, component, PROFILE_MARKER);
    return;
  } catch (error) {
    if (!isReadOnlyCopyRefusal(error) || !reachPrimary) throw error;
  }
  const primary = await reachPrimary();
  await ensureVolumeFolder(primary.node, primary.zelidAuth, appname, component, PROFILE_MARKER);
  for (let check = 0; check < PROFILE_MARKER_SYNC_CHECKS; check += 1) {
    await new Promise((resolve) => { setTimeout(resolve, PROFILE_MARKER_SYNC_WAIT_MS); });
    if (await present()) return;
  }
  throw new Error(`${PROFILE_MARKER} was made on the primary ${primary.node} but had not reached this node after ${(PROFILE_MARKER_SYNC_WAIT_MS * PROFILE_MARKER_SYNC_CHECKS) / 1000}s`);
}

/**
 * How long to wait before listing again a volume whose files were still
 * arriving. Syncthing delivers a save in seconds; this leaves it a wide margin
 * without holding the backup worker long.
 */
const PROFILE_UNSETTLED_WAIT_MS = 90 * 1000;
/** Archives written before giving up on a volume that keeps changing under them. */
const PROFILE_ARCHIVE_ATTEMPTS = 2;

/**
 * Where a profile's partial archive goes: its own name, so it never replaces
 * the owner's local backup and is never picked up as a full archive.
 */
const profiledArchiveName = (component) => `flux-profile_${component.toLowerCase()}.tar.gz`;

/**
 * On the primary the game keeps writing to the volume the archive is staged
 * on. It is written only when what it can take leaves this much free, and at
 * most this share of what is free.
 */
const PRIMARY_MIN_FREE_AFTER_BYTES = 1024 ** 3;
const PRIMARY_MAX_FREE_SHARE = 0.25;
/**
 * A `primaryDeep` archive waits for a moment this long after the last write,
 * unless the profile says `primaryQuiet: false`: a save spanning several files
 * is then unlikely to be half written.
 */
const PRIMARY_QUIET_MS = 10 * 1000;
/**
 * How an archive fails when a file changed or went away under it: what GNU tar
 * says of one, and FluxOS of a source gone before tar started.
 */
const ARCHIVE_SOURCE_CHANGED = /file changed as we read it|file removed before we read it|file shrank by|cannot stat: no such file|appdata\/.* does not exist/i;

/** The bytes free on a component's volume, as the node reports them. */
async function getVolumeAvailableBytes(node, zelidAuth, appname, component) {
  const endpoint = `${node}/backup/getvolumedataofcomponent/${appname}/${component}/B/0/available`;
  const response = await authenticatedNodeRequest({
    method: 'get', url: endpoint, headers: { zelidauth: zelidAuth }, timeout: 10000, httpsAgent, maxRedirects: 0,
  });
  const available = Number(response.data?.data?.available);
  if (response.data?.status !== 'success' || !Number.isFinite(available)) {
    const error = new Error(`could not read the free space of the volume: ${getSafeApiMessage(response.data) || 'no answer'}`);
    error.endpoint = endpoint;
    throw error;
  }
  return available;
}

/**
 * Write a profile's partial archive where appendbackuptask writes the full one,
 * backup/local/backup_<component>.tar.gz, so everything after this - the
 * readiness check, the download and the upload - is the same for both.
 *
 * No stop is needed: backups are taken on the secondary, where a g: app's
 * container does not run. Syncthing still writes there, though, so the paths
 * are listed again once the archive is written: when anything changed, the
 * archive may hold half of a save, and it is written again from the new
 * listing. Tar failing because a file changed under it is the same thing seen
 * earlier, and is written again after a wait. A listing whose `validate` finds
 * a save still arriving (unsettled)
 * is listed again after PROFILE_UNSETTLED_WAIT_MS before giving up: the full
 * backup would only archive the same half-synced files, and fifty times more.
 *
 * On the primary (options.onPrimary) the server is running, so the archive is
 * only written when the volume has room for it beside the game (noRoom
 * otherwise).
 *
 * @returns {Promise<{fits: boolean, archiveFailed?: boolean, changing?: boolean, tooLarge?: boolean,
 *   noRoom?: boolean, reason?: string}>}
 *   fits:false when the app does not have the profile's layout, when the node
 *   could not write the partial archive (archiveFailed), when the volume
 *   changed under every attempt (changing), when there is more than a
 *   `primaryDeep` comparison walks (tooLarge), or when the primary has no room
 *   for it (noRoom); the caller then takes the full backup, except on the
 *   primary
 * @throws when the profile's paths cannot be listed, so a transient failure is
 *   retried on another node rather than read as a missing layout
 */
async function createProfiledArchiveOnNode(node, zelidAuth, appname, component, profile, diagnostics, reachPrimary = null, options = {}) {
  const list = (folder) => listVolumeFolder(node, zelidAuth, appname, component, folder ? `appdata/${folder}` : 'appdata');
  const listAll = () => backupProfiles.collectProfileListings(profile, list);
  const deep = Boolean(options.onPrimary && profile.primaryDeep);
  // The plan for a listing, listed once more after a wait when its files were still arriving.
  const settle = async (first) => {
    let listed = first;
    let planned = backupProfiles.planProfiledArchive(profile, listed);
    if (!planned.fits && planned.unsettled) {
      log.info(`Backup profile ${profile.id} found ${appname}/${component} still syncing (${planned.reason}); listing again in ${PROFILE_UNSETTLED_WAIT_MS / 1000}s`);
      await new Promise((resolve) => { setTimeout(resolve, PROFILE_UNSETTLED_WAIT_MS); });
      listed = await listAll();
      planned = backupProfiles.planProfiledArchive(profile, listed);
    }
    return { listed, planned };
  };
  let { listed: listings, planned: plan } = await settle(await listAll());
  if (!plan.fits) return plan;

  if (options.onPrimary) {
    let available;
    try {
      available = await getVolumeAvailableBytes(node, zelidAuth, appname, component);
    } catch (error) {
      return { fits: false, archiveFailed: true, reason: error?.message || String(error) };
    }
    if (plan.bytes > available * PRIMARY_MAX_FREE_SHARE || available - plan.bytes < PRIMARY_MIN_FREE_AFTER_BYTES) {
      return { fits: false, noRoom: true, reason: `${plan.bytes} bytes to archive with ${available} free on the running server's volume` };
    }
  }

  // From here on a failure is the node not writing the partial archive: a
  // FluxOS older than 8.18 without compressobject, a refused or failed job.
  // appendbackuptask can still take the full one, as it did before
  // profiles existed. Never a reason to leave the app with no backup at all.
  try {
    await ensureProfileMarker(node, zelidAuth, appname, component, reachPrimary);
    // appendbackuptask makes backup/local itself; on a node that never ran one it is not there yet.
    await ensureVolumeFolder(node, zelidAuth, appname, component, 'backup');
    await ensureVolumeFolder(node, zelidAuth, appname, component, 'backup/local');
  } catch (error) {
    return { fits: false, archiveFailed: true, reason: error?.message || String(error) };
  }

  const wantsQuiet = deep && profile.primaryQuiet !== false;
  const pause = () => new Promise((resolve) => { setTimeout(resolve, PROFILE_UNSETTLED_WAIT_MS); });
  // The files changed under an attempt: plan the next one. Where the archive
  // waits for quiet, it waits before listing again, or the write that spoiled
  // this attempt would end the next one too.
  const replan = async (listed) => {
    if (wantsQuiet) await pause();
    ({ listed: listings, planned: plan } = await settle(wantsQuiet ? await listAll() : listed || await listAll()));
  };
  const attempts = profile.archiveAttempts || PROFILE_ARCHIVE_ATTEMPTS;
  // The attempt, not a count of archives: an earlier one may have written none.
  const keptChanging = () => ({ fits: false, changing: true, reason: `the files changed while archiving, on attempt ${attempts} of ${attempts}` });

  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= attempts;
    let before = null;
    if (deep) {
      before = await backupProfiles.collectDeepSnapshot(plan.sources, list);
      if (before.tooLarge) return { fits: false, tooLarge: true, reason: before.reason };
      const busy = before.complete && wantsQuiet && before.quietFor < PRIMARY_QUIET_MS;
      if (!before.complete || busy) {
        if (last) {
          const reason = busy ? `files were written in the last ${PRIMARY_QUIET_MS / 1000}s, on attempt ${attempt} of ${attempts}` : before.reason;
          return { fits: false, changing: true, reason };
        }
        // Without a quiet wait there is still a moment to give a folder that
        // was renamed away while it was walked.
        if (!wantsQuiet) await pause();
        await replan(null);
        if (!plan.fits) return plan;
        continue; // eslint-disable-line no-continue
      }
    }

    try {
      await compressOnNode(node, zelidAuth, {
        appname,
        component,
        source: plan.sources,
        destination: `backup/local/${profiledArchiveName(component)}`,
        overwrite: true,
      });
    } catch (error) {
      const reason = error?.message || String(error);
      // A file changing under tar is the game writing on the primary, or sync on
      // a standby, not a node that cannot archive.
      if (!ARCHIVE_SOURCE_CHANGED.test(reason)) return { fits: false, archiveFailed: true, reason };
      if (last) return keptChanging();
      log.info(`Backup profile ${profile.id}: ${appname}/${component} changed while being read; writing the archive again`);
      // On a standby the sync is given time to finish what it was bringing.
      if (!options.onPrimary) await pause();
      try {
        await replan(null);
      } catch (listingError) {
        // The archive already failed, so there is still the full backup to take.
        return { fits: false, archiveFailed: true, reason: `${reason}; ${listingError.message}` };
      }
      if (!plan.fits) return plan;
      continue; // eslint-disable-line no-continue
    }

    let after;
    try {
      after = await listAll();
    } catch (listingError) {
      // On an attempt only this profile asks for, the full backup is still there.
      if (attempt <= PROFILE_ARCHIVE_ATTEMPTS) throw listingError;
      return { fits: false, archiveFailed: true, reason: listingError.message };
    }
    // `ignoreChanges` is for files a game replaces whole on the standby: on the
    // running primary every change counts.
    let unchanged = backupProfiles.sameListings(listings, after, deep ? null : profile.ignoreChanges);
    if (unchanged && deep) {
      const now = await backupProfiles.collectDeepSnapshot(plan.sources, list);
      unchanged = now.complete && now.state === before.state;
    }
    if (unchanged) break;
    if (last) return keptChanging();
    log.info(`Backup profile ${profile.id}: ${appname}/${component} changed while archiving; writing the archive again`);
    // The first rewrite is immediate, which is enough for a single write. Only
    // an attempt the profile asks for beyond that lets the sync finish first.
    const extra = attempt >= PROFILE_ARCHIVE_ATTEMPTS;
    const syncing = extra && !options.onPrimary;
    if (syncing) await pause();
    try {
      await replan(syncing ? null : after);
    } catch (listingError) {
      // Before an extra attempt the full backup is still there to take.
      if (!extra) throw listingError;
      return { fits: false, archiveFailed: true, reason: `the files changed while archiving; ${listingError.message}` };
    }
    if (!plan.fits) return plan;
  }

  diagnostics.push({
    check: `Flux node profiled archive (${component})`,
    outcome: 'success',
    endpoint: `${node}/apps/compressobject`,
    node,
    detail: `${profile.id}: ${plan.sources.join(', ')}`,
  });
  log.info(`Profiled archive ${profile.id} written for ${appname}/${component}: ${plan.sources.join(', ')}`);
  return { fits: true };
}

/**
 * Creates a backup task for an application and retrieves backup lists for each component.
 *
 * @async
 * @param {string} node - The node URL (e.g., 'https://68-69-240-14-16157.node.api.runonflux.io')
 * @param {string} zelidAuth - The authentication string
 * @param {string} appname - The application name
 * @param {Array} componentList - Array of component names
 * @param {Object} [options]
 * @param {boolean} [options.onPrimary] - the node is the primary, where the
 *   app's container runs: only the profile's partial archive is taken, never
 *   the full backup, which stops the app for the customer
 * @returns {Promise<Object|null>} - Combined backup data for all components, or null if failed
 */
async function createBackupTaskOnNode(node, zelidAuth, appname, componentList, componentProfiles = null, reachPrimary = null, options = {}) {
  const diagnostics = [];
  const createEndpoint = `${node}/apps/appendbackuptask`;
  const usedProfiles = {};
  const onPrimary = options.onPrimary === true;
  try {
    log.info(`Creating backup task for ${appname} with components: ${JSON.stringify(componentList)}${onPrimary ? ' on the primary' : ''}`);

    if (onPrimary && !componentProfiles) {
      throw new Error('A backup on the primary needs a backup profile; the full backup would stop the server');
    }

    let profiled = false;
    if (componentProfiles) {
      profiled = true;
      for (let i = 0; i < componentList.length && profiled; i += 1) {
        const component = componentList[i];
        const profile = componentProfiles[component];
        const outcome = await createProfiledArchiveOnNode(node, zelidAuth, appname, component, profile, diagnostics, reachPrimary, { onPrimary });
        if (outcome.fits) {
          usedProfiles[component] = profile.id;
        } else {
          let why = 'does not fit';
          if (outcome.archiveFailed) why = 'archive failed';
          else if (outcome.changing) why = 'kept changing';
          else if (outcome.tooLarge) why = 'holds too much to compare';
          else if (outcome.noRoom) why = 'no room on the primary';
          else if (outcome.unsettled) why = 'still syncing';
          log.info(`Backup profile ${profile.id} ${why} for ${appname}/${component} (${outcome.reason}); taking the full backup instead`);
          diagnostics.push({
            check: `Backup profile (${component})`,
            outcome: 'skipped',
            node,
            detail: `${profile.id} ${why}: ${outcome.reason}`,
          });
          profiled = false;
        }
      }
      if (!profiled) {
        Object.keys(usedProfiles).forEach((component) => { delete usedProfiles[component]; });
        // The partial archives this attempt wrote for the components that fit
        // are not uploaded: the backup is taken whole, or not at all.
        for (let i = 0; i < componentList.length; i += 1) {
          await removeVolumeObject(node, zelidAuth, appname, componentList[i], `backup/local/${profiledArchiveName(componentList[i])}`);
        }
        // A partial archive written under the full one's name by a middleware
        // older than profiledArchiveName may still sit there (the node reaps
        // backup/local after 24 hours). appendbackuptask only replaces it once
        // it has stopped the app, and it can refuse before that in its
        // streamed answer, which reads as success here; what follows would then
        // upload the partial archive as a full one, and a full one is restored
        // over a wiped appdata. Cleared first, so a refusal leaves nothing to
        // pick up. Never on the primary, which takes no full backup and where
        // that file is the owner's own. A node that cannot clear it fails this
        // attempt, which moves on to another node.
        for (let i = 0; i < componentList.length && !onPrimary && !options.profiledOnly; i += 1) {
          await removeVolumeObject(node, zelidAuth, appname, componentList[i], `backup/local/${fullArchiveName(componentList[i])}`);
        }
        if (onPrimary) {
          const skipped = diagnostics.filter((diagnostic) => diagnostic.outcome === 'skipped').pop();
          throw new Error(`Backup profile could not be used on the primary (${skipped?.detail || 'no detail'}); the full backup would stop the server`);
        }
        if (options.profiledOnly) {
          const skipped = diagnostics.filter((diagnostic) => diagnostic.outcome === 'skipped').pop();
          throw new Error(`Backup profile could not be used (${skipped?.detail || 'no detail'}); the full backup was already cut once in this run`);
        }
      }
    }

    // The components with an archive to fetch.
    let wanted = componentList;
    // Archives whose creation was not confirmed are checked before the upload.
    let verify = false;
    if (!profiled) {
      ({ components: wanted, cut: verify } = await requestFullBackup(node, zelidAuth, appname, componentList, diagnostics, reachPrimary, options.hadData));
    }

    // Get volume mount paths for all components upfront
    const componentMounts = {};
    for (let i = 0; i < wanted.length; i += 1) {
      const component = wanted[i];
      try {
        const volumeEndpoint = `${node}/backup/getvolumedataofcomponent/${appname}/${component}/B/0/mount`;
        const volumeResponse = await authenticatedNodeRequest({
          method: 'get',
          url: volumeEndpoint,
          headers: {
            zelidauth: zelidAuth,
          },
          timeout: 10000,
          httpsAgent,
          maxRedirects: 0,
        });

        if (volumeResponse.data && volumeResponse.data.status === 'success' && volumeResponse.data.data.mount) {
          componentMounts[component] = volumeResponse.data.data.mount;
          log.info(`Got mount path for component ${component}: ${componentMounts[component]}`);
        } else {
          diagnostics.push({
            check: `Flux volume lookup (${component})`,
            outcome: 'failed',
            endpoint: volumeEndpoint,
            node,
            httpStatus: volumeResponse.status,
            detail: getSafeApiMessage(volumeResponse.data) || 'Mount path was not returned',
          });
          log.error(`Failed to get mount path for component ${component}`);
        }
      } catch (error) {
        diagnostics.push({
          check: `Flux volume lookup (${component})`,
          outcome: 'failed',
          endpoint: `${node}/backup/getvolumedataofcomponent/${appname}/${component}/B/0/mount`,
          node,
          ...getRequestFailure(error),
        });
        log.error(`Error fetching volume data for component ${component}: ${error.message}`);
      }
    }

    // Verify backup creation completed by checking task status
    let backupReady = false;
    let statusCheckCount = 0;
    let lastReadinessFailure = null;
    let readinessEndpoint = null;
    const maxStatusChecks = 20; // Maximum 20 checks * 5 seconds = 100 seconds total

    while (!backupReady && statusCheckCount < maxStatusChecks) {
      try {
        // Check if backup files exist for the first component as indicator
        const firstComponent = wanted[0];
        const firstMount = componentMounts[firstComponent];

        if (!firstMount) {
          throw new Error(`No mount path available for component ${firstComponent}`);
        }

        const testPath = encodeURIComponent(`${firstMount}/backup/local`);
        const testUrl = `${node}/backup/getlocalbackuplist/${testPath}/B/0/true/${appname}`;
        readinessEndpoint = testUrl;

        const testResponse = await authenticatedNodeRequest({
          method: 'get',
          url: testUrl,
          headers: {
            zelidauth: zelidAuth,
          },
          timeout: 10000,
          httpsAgent,
          maxRedirects: 0,
        });

        if (testResponse.data && testResponse.data.status === 'success' && testResponse.data.data.length > 0) {
          // Found backup files, proceed
          backupReady = true;
          log.info(`Backup files detected for ${appname}, proceeding to retrieve all components`);
        } else {
          lastReadinessFailure = {
            check: 'Flux backup readiness',
            outcome: 'failed',
            endpoint: testUrl,
            node,
            httpStatus: testResponse.status,
            detail: getSafeApiMessage(testResponse.data) || 'Backup file list was empty',
          };
          statusCheckCount += 1;
          if (statusCheckCount < maxStatusChecks) {
            log.info(`Waiting for backup creation to complete (check ${statusCheckCount}/${maxStatusChecks})...`);
            await new Promise((resolve) => { setTimeout(resolve, 5000); });
          }
        }
      } catch (error) {
        lastReadinessFailure = {
          check: 'Flux backup readiness',
          outcome: 'failed',
          endpoint: readinessEndpoint,
          node,
          ...getRequestFailure(error),
        };
        statusCheckCount += 1;
        if (statusCheckCount < maxStatusChecks) {
          log.info(`Backup not ready yet (check ${statusCheckCount}/${maxStatusChecks}): ${error.message}`);
          await new Promise((resolve) => { setTimeout(resolve, 5000); });
        }
      }
    }

    if (!backupReady) {
      diagnostics.push(lastReadinessFailure || {
        check: 'Flux backup readiness',
        outcome: 'failed',
        node,
        detail: `Backup files were not detected after ${maxStatusChecks} checks`,
      });
      log.warn(`Backup creation may not have completed for ${appname} after ${maxStatusChecks} checks, proceeding anyway`);
    }

    // Get backup lists for each component
    const backupResults = [];
    const maxRetries = 10;

    for (let i = 0; i < wanted.length; i += 1) {
      const component = wanted[i];
      let componentBackupData = null;
      let retryCount = 0;
      let lastComponentFailure = null;
      let backupListEndpoint = null;

      while (retryCount < maxRetries && !componentBackupData) {
        try {
          // Use the cached mount path for this component
          const mount = componentMounts[component];
          if (!mount) {
            throw new Error(`No mount path available for component ${component}`);
          }

          const backupPath = encodeURIComponent(`${mount}/backup/local`);
          const backupListUrl = `${node}/backup/getlocalbackuplist/${backupPath}/B/0/true/${appname}`;
          backupListEndpoint = backupListUrl;

          log.info(`Fetching backup list for component ${component}, attempt ${retryCount + 1}, mount: ${mount}`);

          const backupListResponse = await authenticatedNodeRequest({
            method: 'get',
            url: backupListUrl,
            headers: {
              zelidauth: zelidAuth,
            },
            timeout: 30000, // 30 seconds timeout
            httpsAgent,
            maxRedirects: 0,
          });

          if (backupListResponse.data && backupListResponse.data.status === 'success') {
            const responseData = backupListResponse.data.data;
            log.info(`Backup list response for component ${component}: received ${Array.isArray(responseData) ? responseData.length : 0} files`);

            // Log all file names received for debugging
            if (Array.isArray(responseData) && responseData.length > 0) {
              const fileNames = responseData.map((f) => f.name).join(', ');
              log.info(`Files in backup directory for ${component}: ${fileNames}`);
            } else {
              log.warn(`No files found in backup directory for component ${component}, attempt ${retryCount + 1}`);
            }

            // This component's archive, by its exact name: the partial one under
            // its own name, the full one where appendbackuptask writes it.
            const expectedName = usedProfiles[component] ? profiledArchiveName(component) : fullArchiveName(component);
            const allBackups = responseData.filter((backup) => String(backup.name).toLowerCase() === expectedName);

            log.info(`Looking for "${expectedName}": found ${allBackups.length} matching backup(s)`);

            if (allBackups.length > 0) {
              // Sort by create timestamp (descending) and get the latest
              const latestBackup = allBackups.sort((a, b) => Number(b.create) - Number(a.create))[0];

              const encodedFileName = encodeURIComponent(latestBackup.name);
              componentBackupData = {
                component,
                profile: usedProfiles[component] || null,
                ...(verify ? { verify: true } : {}),
                backups: latestBackup,
                host: `${node}/backup/downloadlocalfile/${backupPath}%2F${encodedFileName}/${appname}`,
              };

              log.info(`Found ${allBackups.length} backup(s) for component ${component}, selected latest: ${latestBackup.name} (created: ${latestBackup.create})`);
            } else {
              log.warn(`No backup named "${expectedName}" for component ${component}, attempt ${retryCount + 1}`);
            }
          } else {
            const detail = getSafeApiMessage(backupListResponse.data) || 'Node rejected backup list request';
            lastComponentFailure = {
              check: `Flux backup list (${component})`,
              outcome: 'failed',
              endpoint: backupListUrl,
              node,
              httpStatus: backupListResponse.status,
              detail,
            };
            log.warn(`Backup list request failed for component ${component}, attempt ${retryCount + 1}. Status: ${backupListResponse.data?.status}, Message: ${detail}`);
          }
        } catch (error) {
          lastComponentFailure = {
            check: `Flux backup list (${component})`,
            outcome: 'failed',
            endpoint: backupListEndpoint,
            node,
            ...getRequestFailure(error),
          };
          log.error(`Error fetching backup list for component ${component}, attempt ${retryCount + 1}: ${error.message}`);
        }

        retryCount += 1;

        // Wait before retry
        if (retryCount < maxRetries && !componentBackupData) {
          await new Promise((resolve) => { setTimeout(resolve, 5000); });
        }
      }

      if (componentBackupData) {
        backupResults.push(componentBackupData);
      } else {
        const componentFailure = lastComponentFailure || {
          check: `Flux backup list (${component})`,
          outcome: 'failed',
          node,
          detail: `No matching backup file after ${maxRetries} attempts`,
        };
        diagnostics.push(componentFailure);
        log.error(`Failed to get backup data for component ${component} after ${maxRetries} attempts`);
        backupResults.push({
          component,
          backups: [],
          error: `${componentFailure.detail}; node=${node}${componentFailure.endpoint ? `; endpoint=${componentFailure.endpoint}` : ''}`,
        });
      }
    }

    const result = {
      appname,
      status: 'completed',
      components: backupResults,
      totalComponents: wanted.length,
      successfulComponents: backupResults.filter((r) => r.backups && r.backups.length > 0).length,
      diagnostics,
    };

    log.info(`Backup task completed for ${appname}. ${result.successfulComponents}/${result.totalComponents} components successful`);
    return result;
  } catch (error) {
    // Whatever this attempt wrote for a profile is not uploaded: on the running
    // server it would only take room beside the game.
    for (let i = 0; onPrimary && componentProfiles && i < componentList.length; i += 1) {
      await removeVolumeObject(node, zelidAuth, appname, componentList[i], `backup/local/${profiledArchiveName(componentList[i])}`)
        .catch((cleanupError) => log.warn(`Could not remove the partial archive of ${appname}/${componentList[i]}: ${cleanupError.message}`));
    }
    diagnostics.push({
      check: 'Flux node backup creation',
      outcome: 'failed',
      // A profile's listing or the clearing of the archive slot names its own.
      endpoint: error?.endpoint || createEndpoint,
      node,
      ...getRequestFailure(error),
    });
    log.error(`Error creating backup task for ${appname}: ${error.message}`, { stack: error.stack });
    return {
      appname,
      status: 'failed',
      components: [],
      error: error.message,
      ...(error.failureStage ? { failureStage: error.failureStage } : {}),
      diagnostics,
    };
  }
}

async function createBackupTaskWithTeamCredentials(
  node,
  appname,
  componentList,
  verifier = verifyLoginDetailed,
  backupCreator = createBackupTaskOnNode,
  componentProfiles = null,
  options = {},
) {
  try {
    // eslint-disable-next-line no-param-reassign
    node = nodeAuthentication.authenticatedNodeOrigin(node);
  } catch (error) {
    const failure = nodeAuthentication.teamAuthFailure(node, error);
    return {
      appname, status: 'failed', components: [], error: failure.reason, failureStage: 'node_auth', diagnostics: failure.diagnostics,
    };
  }
  const credentials = await getTeamCredentials();
  if (credentials.length === 0) {
    return {
      appname,
      status: 'failed',
      components: [],
      error: 'No complete team Flux credentials are configured',
      failureStage: 'node_auth',
      diagnostics: [{
        check: 'Team Flux credentials',
        outcome: 'failed',
        node,
        detail: 'Configure teamFluxID/teamPK or teamFluxID2/teamPK2',
      }],
    };
  }

  const diagnostics = [];
  let lastResult = null;
  let failureStage = 'node_auth';

  for (let index = 0; index < credentials.length; index += 1) {
    const credential = credentials[index];
    // eslint-disable-next-line no-await-in-loop
    const loginResult = await verifier(credential.zelid, credential.privateKey, node);
    diagnostics.push(...labelLoginDiagnostics(loginResult.diagnostics, credential.label));

    if (!loginResult.zelidAuth) {
      lastResult = {
        appname,
        status: 'failed',
        components: [],
        error: loginResult.reason || `Failed to authenticate with ${node}`,
      };
      const hasAnotherCredential = index + 1 < credentials.length;
      if (!hasAnotherCredential || !reachedCredentialVerification(loginResult)) break;
      log.warn(`Team authentication with ${credential.label} credentials was rejected by ${node}; trying the next credentials`);
      // eslint-disable-next-line no-continue
      continue;
    }

    // A profiled backup may need the primary for its marker (see
    // ensureProfileMarker), and a refused full one to see that a component is
    // empty (see requestFullBackup). Reached with the credential the standby
    // accepted.
    // Asked for at most once, and only when needed. On the primary the marker
    // is made in place.
    let primaryAccess = null;
    const reachPrimary = !options.onPrimary ? () => {
      primaryAccess = primaryAccess || (async () => {
        const address = await getPrimaryNodeAddress(appname, []);
        if (!address) throw new Error('the primary node could not be identified');
        const primaryNode = nodeAuthentication.authenticatedNodeOrigin(`http://${address}`);
        if (primaryNode === node) throw new Error(`${node} is the primary itself`);
        const primaryLogin = await verifier(credential.zelid, credential.privateKey, primaryNode);
        if (!primaryLogin.zelidAuth) {
          throw new Error(`could not log in on the primary ${primaryNode}: ${primaryLogin.reason || 'refused'}`);
        }
        return { node: primaryNode, zelidAuth: primaryLogin.zelidAuth };
      })();
      return primaryAccess;
    } : null;

    // eslint-disable-next-line no-await-in-loop
    const backupResult = await backupCreator(
      node,
      loginResult.zelidAuth,
      appname,
      componentList,
      componentProfiles,
      reachPrimary,
      options,
    );
    lastResult = backupResult;
    diagnostics.push(...labelLoginDiagnostics(backupResult?.diagnostics, credential.label));

    if (backupResult && backupResult.status !== 'failed' && backupResult.components) {
      if (credential.label === 'secondary') {
        log.info(`Backup creation for ${appname} authorized with secondary team credentials`);
      }
      return {
        ...backupResult,
        diagnostics,
        credential: credential.label,
      };
    }

    failureStage = backupResult?.failureStage || 'create_backup';
    const hasAnotherCredential = index + 1 < credentials.length;
    if (!hasAnotherCredential || !isExplicitAuthorizationFailure(backupResult)) break;
    log.warn(`Backup creation for ${appname} was denied with ${credential.label} credentials; trying the next credentials`);
  }

  return {
    appname,
    status: 'failed',
    components: [],
    error: lastResult?.error || `Failed to create backup tasks on ${node}`,
    failureStage,
    diagnostics,
    credential: null,
  };
}

module.exports = {
  parseSecondaryNodeFromHAProxyStats,
  getAppSpecs,
  getBlockHeight,
  verifyAppOwner,
  getAppOwnerDetailed,
  getAppOwner,
  getAppExpireHeight,
  getLoginPhraseDetailed,
  verifyLoginDetailed,
  verifyLogin,
  getTeamCredentials,
  isTeamFluxId,
  verifyTeamLoginDetailed,
  verifyTeamLogin,
  discoverAppsWithSyncthing,
  getAppsWithSyncthing,
  isAppExpiredInGlobalSpecs,
  getSecondaryNodeSelection,
  getSecondaryNodeFromHAProxy,
  getPrimaryNodeAddress,
  createBackupTaskOnNode,
  createBackupTaskWithTeamCredentials,
  isExplicitAuthorizationFailure,
  testHooks: {
    signMessage,
    listVolumeFolder,
    ensureVolumeFolder,
    removeVolumeObject,
    compressOnNode,
    createProfiledArchiveOnNode,
    ensureProfileMarker,
    getPrimaryNodeAddress,
  },
};
