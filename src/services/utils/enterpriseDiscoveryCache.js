const { anyImageMayBeLeftOut } = require('./componentsNotBackedUp');

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    return [];
  }
}

function normalizeAppName(appName) {
  return String(appName || '').trim().toLowerCase();
}

function normalizeCacheRows(rows) {
  return new Map((rows || []).map((row) => [normalizeAppName(row.appname), {
    appname: row.appname,
    specHash: row.spec_hash,
    hasSyncthing: Boolean(row.has_syncthing),
    componentNames: parseJsonArray(row.components),
    repotags: parseJsonArray(row.repotags),
    containerData: row.container_data === null || row.container_data === undefined
      ? null
      : parseJsonArray(row.container_data),
  }]));
}

function buildCacheUpdate(spec, entry) {
  if (!spec?.name || !spec.hash) return null;
  return {
    appname: spec.name,
    specHash: spec.hash,
    hasSyncthing: Boolean(entry),
    componentNames: entry?.componentNames || [],
    repotags: entry?.repotags || [],
    containerData: entry?.containerData || [],
  };
}

function getReusableDiscovery(spec, cacheByName, knownAppsByName) {
  if (!spec?.name || !spec.hash) return null;

  const normalizedName = normalizeAppName(spec.name);
  const cached = cacheByName.get(normalizedName);
  // A row without containerData cannot say which components the backup leaves
  // out; it is decrypted again when it holds an image a rule may leave out, or
  // no images at all (a bootstrapped row), since then it cannot be told. A row
  // that was decrypted always has one containerData per component.
  const noContainerData = !cached?.containerData || cached.containerData.length === 0;
  const cannotJudge = Boolean(cached?.hasSyncthing) && noContainerData
    && (cached.repotags.length === 0 || anyImageMayBeLeftOut(cached.repotags));
  if (cached?.specHash === spec.hash && !cannotJudge) {
    return {
      source: 'cache',
      entry: cached.hasSyncthing ? {
        appName: spec.name,
        componentNames: cached.componentNames,
        repotags: cached.repotags,
        containerData: cached.containerData ?? [],
      } : null,
      cacheUpdate: null,
    };
  }

  const knownApp = knownAppsByName.get(normalizedName);
  if (!cached && knownApp && knownApp.is_marketplace !== null) {
    const entry = {
      appName: spec.name,
      componentNames: parseJsonArray(knownApp.components),
      repotags: [],
      containerData: [],
    };
    return {
      source: 'bootstrap',
      entry,
      cacheUpdate: buildCacheUpdate(spec, entry),
    };
  }

  return null;
}

module.exports = {
  parseJsonArray,
  normalizeCacheRows,
  buildCacheUpdate,
  getReusableDiscovery,
  normalizeAppName,
};
