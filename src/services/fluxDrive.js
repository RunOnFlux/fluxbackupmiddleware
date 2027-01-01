/* eslint-disable no-param-reassign */
const axios = require('axios');
const http = require('http');
const https = require('https');
const FormData = require('form-data');
const { URL } = require('url');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const log = require('../lib/log');
const config = require('../../config/default');
const Vault = require('./Vault');
const taskFileStorage = require('./utils/taskFileStorage');

/**
 * Builds a full URL for FluxDrive API endpoints.
 * Handles both URLs with and without protocol prefix.
 *
 * @param {string} serverUrl - The FluxDrive server URL (with or without protocol)
 * @param {string} endpoint - The API endpoint path
 * @returns {string} - The full URL with protocol
 */
function buildFluxDriveUrl(serverUrl, endpoint) {
  if (serverUrl.startsWith('http://') || serverUrl.startsWith('https://')) {
    return `${serverUrl}${endpoint}`;
  }
  return `http://${serverUrl}${endpoint}`;
}

function getUploadFailureReason(result, fallback) {
  if (typeof result === 'string' && result.length > 0) {
    return result;
  }
  if (typeof result?.message === 'string' && result.message.length > 0) {
    return result.message;
  }
  if (typeof result?.error === 'string' && result.error.length > 0) {
    return result.error;
  }
  if (typeof result?.reason === 'string' && result.reason.length > 0) {
    return result.reason;
  }
  if (typeof result?.data === 'string' && result.data.length > 0) {
    return result.data;
  }
  if (typeof result?.data?.message === 'string' && result.data.message.length > 0) {
    return result.data.message;
  }
  return fallback;
}

function logUploadFailure(file, fileName, fileSize, reason, statusCode = null) {
  const sizeMiB = (fileSize / (1024 * 1024)).toFixed(2);
  const status = statusCode === null ? '' : `, httpStatus=${statusCode}`;
  log.error(`FluxDrive upload failed: taskId=${file.taskId}, appname=${file.appname}, file=${fileName}, size=${fileSize} bytes (${sizeMiB} MiB)${status}, reason=${reason}`);
}

function formatResponseBody(response) {
  if (response === null || typeof response === 'undefined') return null;
  const value = typeof response === 'string' ? response : JSON.stringify(response);
  return value.replace(/[\r\n]+/g, ' ').slice(0, 500);
}

function createUploadError(
  reason,
  endpoint,
  fileSize,
  httpStatus = null,
  errorCode = null,
  responseBody = null,
) {
  const error = new Error(reason);
  if (errorCode) error.code = errorCode;
  error.diagnostic = {
    check: 'FluxDrive upload',
    outcome: 'failed',
    endpoint,
    node: new URL(endpoint).origin,
    httpStatus,
    errorCode,
    fileSize,
    responseBody: formatResponseBody(responseBody),
    detail: reason,
  };
  return error;
}

function getInventoryEntries(response) {
  if (Array.isArray(response)) return response;
  if (!response || typeof response !== 'object') return null;
  if (response.status && response.status !== 'success') return null;

  const candidates = [
    response.files,
    response.data,
    response.data?.files,
    response.result,
    response.result?.files,
    response.result?.entries,
  ];
  return candidates.find((candidate) => Array.isArray(candidate)) || null;
}

function getInventoryEntryHash(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return null;
  return entry.hash || entry.Hash || entry.cid || entry.Cid || entry.CID || null;
}

function inventoryHasMorePages(response) {
  if (!response || typeof response !== 'object') return false;
  const containers = [response, response.data, response.result].filter(
    (value) => value && typeof value === 'object',
  );
  return containers.some((value) => (
    value.hasMore === true
    || value.has_more === true
    || Boolean(value.nextCursor)
    || Boolean(value.next_cursor)
    || Boolean(value.nextPage)
  ));
}

/**
 * Parses a successful FluxDrive file-list response into an authoritative hash set.
 * Unknown response shapes are rejected so they cannot be mistaken for an empty drive.
 *
 * @param {Object|Array} response - Raw response from /api/v0/ls
 * @returns {{success: boolean, hashes: Set<string>, message?: string}}
 */
function parseFileInventory(response) {
  if (inventoryHasMorePages(response)) {
    return {
      success: false,
      hashes: new Set(),
      message: 'FluxDrive returned a paginated file list with more pages',
    };
  }

  const entries = getInventoryEntries(response);
  if (!entries) {
    return {
      success: false,
      hashes: new Set(),
      message: 'FluxDrive returned an unrecognized file-list response',
    };
  }

  const hashes = new Set();
  let unrecognizedEntries = 0;
  entries.forEach((entry) => {
    const hash = getInventoryEntryHash(entry);
    if (typeof hash === 'string' && hash.length > 0) {
      hashes.add(hash);
    } else {
      unrecognizedEntries += 1;
    }
  });
  if (unrecognizedEntries > 0) {
    return {
      success: false,
      hashes: new Set(),
      message: `FluxDrive file list contained ${unrecognizedEntries} unrecognized entries`,
    };
  }
  return { success: true, hashes };
}

/**
 * Retrieves the status from the FluxDrive server.
 *
 * @async
 * @returns {Promise<Object|null>} - A promise that resolves to the status data if the request is successful, or null if the request fails.
 */
async function getStatus() {
  try {
    const ZELID = await Vault.getKey('zelid');
    const API_KEY = await Vault.getKey('apikey');
    const FD_SERVER = await Vault.getKey('fluxDriveServer');
    const result = await axios({
      method: 'post',
      url: buildFluxDriveUrl(FD_SERVER, '/api/v0/status'),
      headers: {
        Authorization: `Basic ${Buffer.from(`${ZELID}:${API_KEY}`).toString('base64')}`,
      },
    });
    return result.data;
  } catch (e) {
    log.error(e);
    return null;
  }
}
/**
 * Removes given hash.
 *
 * @async
 * @returns {Promise<Object|null>} - A promise that resolves to the status data if the request is successful, or null if the request fails.
 */
async function removeFile(hash) {
  try {
    const ZELID = await Vault.getKey('zelid');
    const API_KEY = await Vault.getKey('apikey');
    const FD_SERVER = await Vault.getKey('fluxDriveServer');
    const result = await axios({
      method: 'post',
      url: buildFluxDriveUrl(FD_SERVER, '/api/v0/rm'),
      data: { hash },
      headers: {
        Authorization: `Basic ${Buffer.from(`${ZELID}:${API_KEY}`).toString('base64')}`,
      },
    });
    return result.data;
  } catch (e) {
    const httpStatus = e.response?.status || null;
    const message = getUploadFailureReason(e.response?.data, e.message || 'FluxDrive removal request failed');
    // The account no longer has the file, which is what removing it was for.
    // Anything else, a bare 404 from a proxy included, leaves the task listed.
    if (httpStatus === 404 && /^file not found\.?$/i.test(message.trim())) {
      log.warn(`FluxDrive has no file ${hash} to remove; treating it as removed`);
      return { status: 'success', alreadyRemoved: true };
    }
    log.error(e);
    return {
      status: 'error', success: false, httpStatus, message,
    };
  }
}

/**
 * Retrieves filelist from the FluxDrive server.
 *
 * @async
 * @returns {Promise<Object|null>} - A promise that resolves to the file list if the request is successful, or null if the request fails.
 */
async function getFileList() {
  try {
    const ZELID = await Vault.getKey('zelid');
    const API_KEY = await Vault.getKey('apikey');
    const FD_SERVER = await Vault.getKey('fluxDriveServer');
    const result = await axios({
      method: 'post',
      url: buildFluxDriveUrl(FD_SERVER, '/api/v0/ls'),
      headers: {
        Authorization: `Basic ${Buffer.from(`${ZELID}:${API_KEY}`).toString('base64')}`,
      },
    });
    return result.data;
  } catch (e) {
    log.error(e);
    return null;
  }
}

async function getFileInventory() {
  const response = await getFileList();
  return parseFileInventory(response);
}

/**
 * Removes a file from FluxDrive.
 *
 * The list endpoint is paginated/capped and therefore cannot prove that a hash
 * is absent. Only an explicit successful removal response is authoritative.
 *
 * @param {string} hash - FluxDrive file hash
 * @returns {Promise<Object>} - FluxDrive removal result
 */
async function removeFileVerified(hash) {
  return removeFile(hash);
}

/**
 * Uploads a file to the FluxDrive server.
 *
 * @async
 * @param {Object} file - The task object from task Queue.
 * @returns {Promise<Object>} - A promise that resolves to the server's response when the file is successfully uploaded.
 * @throws Will throw an error if the upload fails.
 */
async function uploadFile(file) {
  const { filename } = file;
  const filePath = taskFileStorage.getTaskFilePath(file);
  const ZELID = await Vault.getKey('zelid');
  const API_KEY = await Vault.getKey('apikey');
  const FD_SERVER = await Vault.getKey('fluxDriveServer');
  const form = new FormData();
  const fileName = filename;
  const fileSize = fs.statSync(filePath).size;

  const fullUrl = buildFluxDriveUrl(FD_SERVER, '/api/v0/put');
  const parsedUrl = new URL(fullUrl);
  const isHttps = parsedUrl.protocol === 'https:';
  const httpModule = isHttps ? https : http;

  const options = {
    hostname: parsedUrl.hostname,
    path: parsedUrl.pathname + parsedUrl.search,
    port: parsedUrl.port,
    method: 'POST',
    headers: {
      ...form.getHeaders(),
      Authorization: `Basic ${Buffer.from(`${ZELID}:${API_KEY}`).toString('base64')}`,
    },
  };
  const fileStream = fs.createReadStream(filePath);
  form.append('file', fileStream, { filename: fileName, knownLength: fileSize });
  let progress = 0;
  fileStream.on('data', (chunk) => {
    progress += chunk.length;
    file.status = { state: 'uploading', message: 'Uploading file to FluxDrive', progress: Number(((progress / fileSize) * 100).toFixed(2)) };
    // console.log(file.status);
  });
  let req;
  const cleanupUpload = async () => {
    fileStream.unpipe();
    form.destroy();
    if (req && !req.destroyed) req.destroy();
    // Wait for the descriptor to close before callers delete or retry the file.
    if (!fileStream.closed) {
      await new Promise((resolve) => {
        fileStream.once('close', resolve);
        fileStream.destroy();
      });
    }
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const failUpload = (error, statusCode = null, responseBody = null) => {
      if (settled) return;
      settled = true;
      const reason = error.message || 'FluxDrive request failed';
      logUploadFailure(file, fileName, fileSize, reason, statusCode);
      file.status = { state: 'failed', message: reason, progress: 0 };
      if (req && !req.destroyed) req.destroy();
      reject(createUploadError(
        reason,
        fullUrl,
        fileSize,
        statusCode,
        error.code || null,
        responseBody,
      ));
    };

    req = httpModule.request(options, (res) => {
      let data = '';

      res.on('data', (chunk) => {
        data += chunk;
      });

      res.on('end', () => {
        if (settled) return;
        let result;
        try {
          result = JSON.parse(data);
        } catch (error) {
          failUpload(
            new Error(`Invalid FluxDrive response: ${error.message}`),
            res.statusCode,
            data,
          );
          return;
        }
        // console.log(result);
        if (res.statusCode >= 200 && res.statusCode < 300 && result?.hash) {
          settled = true;
          console.log(`${fileName} uploaded successfully!`);
          file.uploaded = true;
          file.hash = result.hash;
          // console.log(file);
          resolve(result);
        } else {
          const reason = getUploadFailureReason(result, 'FluxDrive did not return an upload hash');
          failUpload(new Error(reason), res.statusCode, result);
        }
      });

      res.on('aborted', () => {
        failUpload(new Error('FluxDrive upload response was aborted'), res.statusCode, data);
      });
      res.on('error', (error) => failUpload(error, res.statusCode, data));
    });

    req.on('error', (error) => failUpload(error));
    req.setTimeout(config.fluxDriveUploadInactivityTimeoutMs, () => {
      const timeoutError = new Error(
        `FluxDrive upload timed out after ${config.fluxDriveUploadInactivityTimeoutMs}ms of inactivity`,
      );
      timeoutError.code = 'FLUXDRIVE_UPLOAD_TIMEOUT';
      failUpload(timeoutError);
    });
    fileStream.on('error', (error) => failUpload(error));
    form.on('error', (error) => failUpload(error));

    form.pipe(req);
  }).finally(cleanupUpload);
}

async function getFile(req, res) {
  try {
    const ZELID = await Vault.getKey('zelid');
    const API_KEY = await Vault.getKey('apikey');
    const FD_SERVER = await Vault.getKey('fluxDriveServer');
    let { filename } = req.params || {};
    filename = filename || (req.query || {}).filename;
    if (!filename) {
      res.status(400).json({ status: 'error', data: { message: 'filename is required' } });
      return;
    }
    const response = await axios({
      method: 'post',
      url: buildFluxDriveUrl(FD_SERVER, '/api/v0/cat'),
      data: { hash: filename },
      responseType: 'stream',
      timeout: 60000,
      headers: {
        Authorization: `Basic ${Buffer.from(`${ZELID}:${API_KEY}`).toString('base64')}`,
      },
    });
    res.setHeader('Content-Type', response.headers['content-type'] || 'application/x-tar');
    res.set('Content-Disposition', `attachment; filename=${filename}`);
    await pipeline(response.data, res);
  } catch (e) {
    log.error(`FluxDrive file retrieval failed: ${e.stack || e.message || e}`);
    if (!res.headersSent) {
      res.status(502).json({ status: 'error', data: { message: 'Error fetching the file' } });
    } else if (!res.destroyed) {
      res.destroy(e);
    }
  }
}

async function getUsedStorage() {
  const result = await getStatus();
  return result?.result?.storage_used;
}

module.exports = {
  getStatus,
  getUsedStorage,
  getFileList,
  getFileInventory,
  parseFileInventory,
  uploadFile,
  getFile,
  removeFile,
  removeFileVerified,
};
