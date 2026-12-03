// ==========================================
// backend/Code.js - Google Apps Script Backend for NumPal AI Expiry Scanner
// Handles AI expiry date scanning and admin AI model management when the frontend
// is hosted on static hosting such as GitHub Pages.
//
// Required Script Properties (Apps Script > Project Settings > Script Properties):
//   GEMINI_API_KEY         = Your Gemini API key
//   AI_Model_Change        = Admin password for the hidden AI Model Settings screen
// Optional Script Properties:
//   GEMINI_FLASH_MODEL     = Main AI Model ID (default: gemini-4-hydrogen)
//   GEMINI_FALLBACK_MODEL  = Backup AI Model ID on any Main model failure (default: gemini-3.1-flash-lite)
// ==========================================

const DEFAULT_GEMINI_FLASH_MODEL = 'gemini-4-hydrogen';
const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.1-flash-lite';
const ADMIN_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
const ADMIN_MAX_FAILED_ATTEMPTS = 10;
const ADMIN_LOCKOUT_SECONDS = 600; // 10 minutes
const MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,99}$/;

const ALLOWED_IMAGE_MIME_TYPES = {
  'image/jpeg': true,
  'image/png': true,
  'image/webp': true,
  'image/heic': true,
  'image/heif': true
};

function jsonOutput(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function daysInMonth(year, month1Based) {
  return new Date(year, month1Based, 0).getDate();
}

function getScriptConfig() {
  const props = PropertiesService.getScriptProperties();
  const apiKey = String(props.getProperty('GEMINI_API_KEY') || '').trim();
  const model = String(props.getProperty('GEMINI_FLASH_MODEL') || DEFAULT_GEMINI_FLASH_MODEL).trim();
  const fallbackModel = String(
    props.getProperty('GEMINI_FALLBACK_MODEL') || DEFAULT_GEMINI_FALLBACK_MODEL
  ).trim();
  const adminPassword = String(props.getProperty('AI_Model_Change') || '');
  return { apiKey, model, fallbackModel, adminPassword };
}

function isRetryableStatus(statusCode) {
  return (
    statusCode === 429 ||
    statusCode === 500 ||
    statusCode === 502 ||
    statusCode === 503 ||
    statusCode === 504
  );
}

function sanitizeErrorDetail(msg) {
  return String(msg || '')
    .replace(/AIza[0-9A-Za-z\-_]+/g, '[redacted]')
    .slice(0, 240);
}

function constantTimeEquals(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  const maxLen = Math.max(strA.length, strB.length);
  let diff = strA.length ^ strB.length;
  for (let i = 0; i < maxLen; i++) {
    const codeA = i < strA.length ? strA.charCodeAt(i) : 0;
    const codeB = i < strB.length ? strB.charCodeAt(i) : 0;
    diff |= codeA ^ codeB;
  }
  return diff === 0;
}

function getOrCreateTokenSigningKey(adminPassword) {
  const props = PropertiesService.getScriptProperties();
  let secret = String(props.getProperty('ADMIN_TOKEN_SECRET') || '').trim();
  if (!secret) {
    secret = Utilities.getUuid() + '-' + Utilities.getUuid();
    props.setProperty('ADMIN_TOKEN_SECRET', secret);
  }
  return secret + ':' + adminPassword;
}

function signAdminToken(adminPassword) {
  const payload = String(Date.now() + ADMIN_TOKEN_TTL_MS) + '.' + Utilities.getUuid().replace(/-/g, '');
  const sigBytes = Utilities.computeHmacSha256Signature(
    payload,
    getOrCreateTokenSigningKey(adminPassword),
    Utilities.Charset.UTF_8
  );
  const sig = Utilities.base64EncodeWebSafe(sigBytes);
  return payload + '.' + sig;
}

function verifyAdminToken(token, adminPassword) {
  if (!token || typeof token !== 'string' || !adminPassword) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;

  const expiresAt = Number(parts[0]);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return false;
  }

  const payload = parts[0] + '.' + parts[1];
  const expectedBytes = Utilities.computeHmacSha256Signature(
    payload,
    getOrCreateTokenSigningKey(adminPassword),
    Utilities.Charset.UTF_8
  );
  const expectedSig = Utilities.base64EncodeWebSafe(expectedBytes);
  return constantTimeEquals(parts[2], expectedSig);
}

function checkAdminRateLimit() {
  try {
    const cache = CacheService.getScriptCache();
    const count = Number(cache.get('admin_auth_fails') || '0');
    return count >= ADMIN_MAX_FAILED_ATTEMPTS;
  } catch (_err) {
    return false;
  }
}

function recordAdminAuthFailure() {
  try {
    const cache = CacheService.getScriptCache();
    const count = Number(cache.get('admin_auth_fails') || '0') + 1;
    cache.put('admin_auth_fails', String(count), ADMIN_LOCKOUT_SECONDS);
  } catch (_err) {
    // Ignore cache quota errors
  }
}

function clearAdminAuthFailures() {
  try {
    CacheService.getScriptCache().remove('admin_auth_fails');
  } catch (_err) {
    // Ignore cache errors
  }
}

// ==========================================
// Live Google Free Gemini / Gemma Model Catalog
// Cross-references Google's live /v1beta/models endpoint with Google's official
// Gemini Developer API pricing & deprecations documentation on every refresh.
// Fail-closed: only models explicitly verified as Free of charge ($0) on the
// Free Tier, non-deprecated, and capable of image expiry scanning are shown.
// ==========================================
const OFFICIAL_PRICING_DOC_URLS = [
  'https://ai.google.dev/gemini-api/docs/pricing.md.txt',
  'https://aistudio.google.com/docs/pricing.md'
];

const OFFICIAL_DEPRECATIONS_DOC_URLS = [
  'https://ai.google.dev/gemini-api/docs/deprecations.md.txt',
  'https://aistudio.google.com/docs/deprecations.md'
];

// Fallback snapshot verified directly from ai.google.dev/gemini-api/docs/pricing.md.txt
// Used ONLY if Google's documentation hosts are temporarily unreachable during a live refresh.
const VERIFIED_FREE_GEMINI_SNAPSHOT = {
  'gemini-4-hydrogen': { freeTierEligible: true, alwaysFree: false },
  'gemini-3.8-flash': { freeTierEligible: true, alwaysFree: false },
  'gemini-3.6-flash': { freeTierEligible: true, alwaysFree: false },
  'gemini-3.5-flash-lite': { freeTierEligible: true, alwaysFree: false },
  'gemini-3.1-flash-lite': { freeTierEligible: true, alwaysFree: false },
  'gemini-3-flash-preview': { freeTierEligible: true, alwaysFree: false }
};

// Baseline deprecated, shut-down, auto-routed, or restricted-access models from
// ai.google.dev/gemini-api/docs/deprecations.md.txt (gemini-2.5-flash-lite returns 404
// on projects without prior Gemini 2.5 usage).
const BASELINE_DEPRECATED_MODELS = {
  'gemini-4-argon': true,
  'gemini-3.7-flash': true,
  'gemini-3.5-flash': true,
  'gemini-3-pro-preview': true,
  'gemini-3.1-flash-lite-preview': true,
  'gemini-2.5-pro': true,
  'gemini-2.5-pro-preview-03-25': true,
  'gemini-2.5-pro-preview-05-06': true,
  'gemini-2.5-pro-preview-06-05': true,
  'gemini-2.5-flash': true,
  'gemini-2.5-flash-lite': true,
  'gemini-2.5-flash-lite-preview-09-2025': true,
  'gemini-2.5-flash-preview-05-20': true,
  'gemini-2.5-flash-preview-09-2025': true,
  'gemini-2.0-flash': true,
  'gemini-2.0-flash-001': true,
  'gemini-2.0-flash-lite': true,
  'gemini-2.0-flash-lite-001': true,
  'gemini-2.0-flash-lite-preview': true,
  'gemini-2.0-flash-lite-preview-02-05': true
};

function parseOfficialPricingDoc(markdownText) {
  const result = {
    models: {},
    entryCount: 0,
    gemmaFree: false,
    gemmaAlwaysFree: false
  };
  if (!markdownText || typeof markdownText !== 'string') return result;

  const sections = markdownText.split(/(?=^##\s+)/m);
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    const hMatch = sec.match(/^##\s+([^\n{]+)/);
    if (!hMatch) continue;
    const title = hMatch[1].trim();
    if (/^(AI Agent Context|Pricing for|Notes)/i.test(title)) continue;

    // Inspect the Standard tier table (or the first table if the section has no tabs)
    const stdTabMatch = sec.match(/\{%\s*tab\s+title="Standard"\s*%\}([\s\S]*?)\{%\s*\/tab\s*%\}/i);
    const searchScope = stdTabMatch ? stdTabMatch[1] : sec;
    const tblMatch = searchScope.match(/\{%\s*table\s*%\}([\s\S]*?)\{%\s*\/table\s*%\}/i);
    if (!tblMatch) continue;

    let freeInput = '';
    let freeOutput = '';
    let paidInput = '';
    let paidOutput = '';

    const rows = tblMatch[1].split(/^\s*---\s*$/m);
    for (let r = 0; r < rows.length; r++) {
      const rawCells = rows[r].split(/^\s*\*\s+/m);
      const cells = [];
      for (let c = 0; c < rawCells.length; c++) {
        const cleaned = rawCells[c].replace(/\s+/g, ' ').trim();
        if (cleaned) cells.push(cleaned);
      }
      if (cells.length >= 3) {
        if (/^input price/i.test(cells[0])) {
          freeInput = cells[1];
          paidInput = cells[2];
        } else if (/^output price/i.test(cells[0])) {
          freeOutput = cells[1];
          paidOutput = cells[2];
        }
      }
    }

    const isFreeInput = /free of charge/i.test(freeInput) && !/not available|\$/i.test(freeInput);
    const isFreeOutput =
      (/free of charge/i.test(freeOutput) && !/not available|\$/i.test(freeOutput)) ||
      /not applicable/i.test(freeOutput);
    const freeTierEligible = isFreeInput && isFreeOutput;
    const alwaysFree =
      freeTierEligible &&
      /not available/i.test(paidInput) &&
      /not available/i.test(paidOutput);

    if (/\bgemma\b/i.test(title)) {
      if (freeTierEligible) {
        result.gemmaFree = true;
        if (alwaysFree) result.gemmaAlwaysFree = true;
      }
    }

    // Collect backticked model IDs declared in the section header area (before tabs/table)
    const headArea = sec.split(/\{%\s*(?:tabs|table)\s*%\}/i)[0] || sec.slice(0, 600);
    const idRegex = /`((?:gemini|gemma|imagen|veo|lyria|genie)[a-z0-9._-]*)`/gi;
    let idMatch;
    while ((idMatch = idRegex.exec(headArea)) !== null) {
      const modelId = idMatch[1].toLowerCase();
      if (!result.models[modelId]) {
        result.entryCount++;
      }
      result.models[modelId] = {
        freeTierEligible: freeTierEligible,
        alwaysFree: alwaysFree
      };
    }
  }

  return result;
}

function parseOfficialDeprecationsDoc(markdownText) {
  const deprecated = {};
  const baseKeys = Object.keys(BASELINE_DEPRECATED_MODELS);
  for (let i = 0; i < baseKeys.length; i++) {
    deprecated[baseKeys[i]] = true;
  }
  if (!markdownText || typeof markdownText !== 'string') return deprecated;

  // Exclude models restricted to prior/existing users (which return 404 on newer API keys)
  const restrictedRegex = /Access to `([a-z0-9._-]+)` requires prior/gi;
  let restrictedMatch;
  while ((restrictedMatch = restrictedRegex.exec(markdownText)) !== null) {
    deprecated[restrictedMatch[1].toLowerCase()] = true;
  }

  const nowMs = Date.now();
  const sections = markdownText.split(/(?=^#{2,3}\s+)/m);
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    const hMatch = sec.match(/^#{2,3}\s+([^\n{]+)/);
    if (!hMatch) continue;
    const heading = hMatch[1].trim();
    const isDeprecatedSection = /deprecated/i.test(heading);

    const tableRegex = /\{%\s*table\s*%\}([\s\S]*?)\{%\s*\/table\s*%\}/gi;
    let tblMatch;
    while ((tblMatch = tableRegex.exec(sec)) !== null) {
      const rows = tblMatch[1].split(/^\s*---\s*$/m);
      for (let r = 0; r < rows.length; r++) {
        const rawCells = rows[r].split(/^\s*\*\s+/m);
        const cells = [];
        for (let c = 0; c < rawCells.length; c++) {
          const cleaned = rawCells[c].replace(/\s+/g, ' ').trim();
          if (cleaned) cells.push(cleaned);
        }
        if (cells.length < 3 || /^model$/i.test(cells[0])) continue;
        const idMatch = cells[0].match(/`([a-z0-9._-]+)`/i);
        if (!idMatch) continue;

        const modelId = idMatch[1].toLowerCase();
        const shutdownStr = cells[2] || '';
        const replacementStr = cells[3] || '';

        let isDep = isDeprecatedSection;
        if (/is deprecated|no longer available|automatically routes/i.test(replacementStr)) {
          isDep = true;
        }
        if (shutdownStr && !/no shutdown|n\/a/i.test(shutdownStr)) {
          const parsedDate = Date.parse(shutdownStr);
          if (!isNaN(parsedDate) && parsedDate <= nowMs) {
            isDep = true;
          }
        }
        if (isDep) {
          deprecated[modelId] = true;
        }
      }
    }
  }

  return deprecated;
}

function fetchDocTextWithFallback(urls, initialResponse) {
  if (initialResponse && initialResponse.getResponseCode() >= 200 && initialResponse.getResponseCode() < 300) {
    const initialText = initialResponse.getContentText() || '';
    if (initialText.length > 200) return initialText;
  }

  const startIndex = initialResponse ? 1 : 0;
  for (let i = startIndex; i < urls.length; i++) {
    try {
      const res = UrlFetchApp.fetch(urls[i], {
        method: 'get',
        muteHttpExceptions: true
      });
      const code = res.getResponseCode();
      if (code >= 200 && code < 300) {
        const txt = res.getContentText() || '';
        if (txt.length > 200) return txt;
      }
    } catch (_err) {
      // Try next fallback URL
    }
  }
  return '';
}

function resolveOfficialPricingEntry(lowerId, pricingInfo) {
  if (pricingInfo.models[lowerId]) {
    return pricingInfo.models[lowerId];
  }
  // Allow stable numeric revision aliases (e.g. -001, -002) ONLY if not preview/experimental
  if (!/(preview|exp)/i.test(lowerId) && /-\d{3}$/.test(lowerId)) {
    const baseId = lowerId.replace(/-\d{3}$/, '');
    if (pricingInfo.models[baseId]) {
      return pricingInfo.models[baseId];
    }
  }
  return null;
}

function classifyEligibleFreeExpiryModel(rawModel, pricingInfo, deprecatedMap) {
  if (!rawModel || typeof rawModel.name !== 'string') return null;
  const methods = Array.isArray(rawModel.supportedGenerationMethods)
    ? rawModel.supportedGenerationMethods
    : [];
  if (methods.indexOf('generateContent') === -1) return null;

  const id = rawModel.name.replace(/^models\//i, '').trim();
  const lower = id.toLowerCase();

  const isGemini = lower.indexOf('gemini-') === 0;
  const isGemma = lower.indexOf('gemma-') === 0;
  if (!isGemini && !isGemma) return null;

  // Exclude non-scanning / specialized modalities (audio, TTS, image gen, video, embeddings, robotics, etc.)
  if (
    /(embedding|tts|transcribe|translate|live|audio|image|imagen|nano-banana|veo|lyria|omni|genie|decision|robotics|computer-use|deep-research|aqa|customtools|bisociative)/i.test(
      lower
    )
  ) {
    return null;
  }

  // Exclude moving aliases (-latest) and experimental snapshots whose pricing/target can change silently
  if (/(-latest$|\bexp\b|-exp-|-exp$)/i.test(lower)) return null;

  // Exclude officially deprecated, shut-down, or auto-routed models
  const baseNoRev = lower.replace(/-\d{3}$/, '');
  if (deprecatedMap[lower] || (baseNoRev !== lower && deprecatedMap[baseNoRev])) {
    return null;
  }

  if (isGemini) {
    // Exclude deprecated legacy 1.x / 2.0 / unversioned pro models
    if (/^gemini-(1\.0|1\.5|2\.0|pro\b)/i.test(lower)) return null;

    // Fail-closed cost verification against Google's official pricing documentation
    const entry = resolveOfficialPricingEntry(lower, pricingInfo);
    if (!entry || !entry.freeTierEligible) {
      return null;
    }

    return {
      family: 'gemini',
      costTier: entry.alwaysFree ? 'always_free' : 'free_tier'
    };
  }

  if (isGemma) {
    // Exclude text-only Gemma variants (Gemma 1/2, Gemma 3 1B, Gemma 3n) that do not support image input on Gemini API
    if (/^gemma-(1|2)\b/i.test(lower)) return null;
    if (/^gemma-3-1b\b/i.test(lower)) return null;
    if (/^gemma-3n\b/i.test(lower)) return null;

    // Keep multimodal Gemma 3 (4B/12B/27B) and Gemma 4+ models only if official pricing confirms Free of charge
    if (!/^gemma-([3-9]|[1-9]\d)/i.test(lower)) return null;

    const exactEntry = pricingInfo.models[lower];
    if (exactEntry) {
      if (!exactEntry.freeTierEligible) return null;
      return {
        family: 'gemma',
        costTier: exactEntry.alwaysFree ? 'always_free' : 'free_tier'
      };
    }

    if (!pricingInfo.gemmaFree) return null;
    return {
      family: 'gemma',
      costTier: pricingInfo.gemmaAlwaysFree ? 'always_free' : 'free_tier'
    };
  }

  return null;
}

function getModelSortWeight(modelObj) {
  const lower = modelObj.id.toLowerCase();
  const isGemma = modelObj.family === 'gemma';
  const familyWeight = isGemma ? 1 : 0;

  let versionScore = 0;
  const verMatch = lower.match(/^(?:gemini|gemma)-(\d+(?:\.\d+)?)/);
  if (verMatch) {
    versionScore = parseFloat(verMatch[1]) || 0;
  }

  let sizeScore = 0;
  const sizeMatch = lower.match(/(\d+)b\b/);
  if (sizeMatch) {
    sizeScore = parseInt(sizeMatch[1], 10) || 0;
  }

  const isLite = /lite/i.test(lower) ? 1 : 0;
  const isPreview = /(preview|exp)/i.test(lower) ? 1 : 0;
  const isDated = /\d{2}-\d{4}|\d{4}-\d{2}/.test(lower) ? 1 : 0;

  return { familyWeight, versionScore, sizeScore, isLite, isPreview, isDated };
}

function fetchLiveFreeModels(apiKey) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set in Google Apps Script Script Properties.');
  }

  const firstModelsUrl = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100';
  let firstModelsRes = null;
  let initialPricingRes = null;
  let initialDeprecationsRes = null;

  // Fetch /v1beta/models + official pricing & deprecations docs in parallel (never cached)
  try {
    const batch = UrlFetchApp.fetchAll([
      {
        url: firstModelsUrl,
        method: 'get',
        headers: { 'x-goog-api-key': apiKey },
        muteHttpExceptions: true
      },
      {
        url: OFFICIAL_PRICING_DOC_URLS[0],
        method: 'get',
        muteHttpExceptions: true
      },
      {
        url: OFFICIAL_DEPRECATIONS_DOC_URLS[0],
        method: 'get',
        muteHttpExceptions: true
      }
    ]);
    firstModelsRes = batch[0];
    initialPricingRes = batch[1];
    initialDeprecationsRes = batch[2];
  } catch (_batchErr) {
    // If any docs host caused fetchAll to throw, fetch /v1beta/models directly
    firstModelsRes = UrlFetchApp.fetch(firstModelsUrl, {
      method: 'get',
      headers: { 'x-goog-api-key': apiKey },
      muteHttpExceptions: true
    });
  }

  // Parse live official pricing doc (or fall back to curated verified snapshot)
  let pricingSource = 'verified_snapshot';
  let pricingInfo = {
    models: VERIFIED_FREE_GEMINI_SNAPSHOT,
    entryCount: Object.keys(VERIFIED_FREE_GEMINI_SNAPSHOT).length,
    gemmaFree: true,
    gemmaAlwaysFree: true
  };

  const pricingDocText = fetchDocTextWithFallback(OFFICIAL_PRICING_DOC_URLS, initialPricingRes);
  if (pricingDocText) {
    const parsedPricing = parseOfficialPricingDoc(pricingDocText);
    if (parsedPricing.entryCount >= 5) {
      pricingInfo = parsedPricing;
      pricingSource = 'live_official_docs';
    }
  }

  // Parse live official deprecations doc merged with baseline deprecated models
  const deprecationsDocText = fetchDocTextWithFallback(
    OFFICIAL_DEPRECATIONS_DOC_URLS,
    initialDeprecationsRes
  );
  const deprecatedMap = parseOfficialDeprecationsDoc(deprecationsDocText);

  // Collect all pages from /v1beta/models
  const allModels = [];
  let pageToken = '';
  let pageCount = 0;

  do {
    let res;
    if (pageCount === 0 && firstModelsRes) {
      res = firstModelsRes;
    } else {
      let url = firstModelsUrl;
      if (pageToken) {
        url += '&pageToken=' + encodeURIComponent(pageToken);
      }
      res = UrlFetchApp.fetch(url, {
        method: 'get',
        headers: { 'x-goog-api-key': apiKey },
        muteHttpExceptions: true
      });
    }

    const code = res.getResponseCode();
    const text = res.getContentText() || '';
    if (code < 200 || code >= 300) {
      let errMsg = text;
      try {
        const parsedErr = JSON.parse(text);
        if (parsedErr && parsedErr.error && parsedErr.error.message) {
          errMsg = parsedErr.error.message;
        }
      } catch (_ignored) {}
      throw new Error('Could not fetch Google models (' + code + '): ' + sanitizeErrorDetail(errMsg));
    }

    const data = JSON.parse(text);
    const items = Array.isArray(data.models) ? data.models : [];
    for (let i = 0; i < items.length; i++) {
      allModels.push(items[i]);
    }
    pageToken = data.nextPageToken || '';
    pageCount++;
  } while (pageToken && pageCount < 5);

  const seen = {};
  const filtered = [];
  for (let i = 0; i < allModels.length; i++) {
    const raw = allModels[i];
    const classification = classifyEligibleFreeExpiryModel(raw, pricingInfo, deprecatedMap);
    if (!classification) continue;

    const id = raw.name.replace(/^models\//i, '').trim();
    if (!id || seen[id]) continue;
    seen[id] = true;

    filtered.push({
      id: id,
      displayName: String(raw.displayName || id).trim(),
      family: classification.family,
      costTier: classification.costTier
    });
  }

  filtered.sort(function (a, b) {
    const wa = getModelSortWeight(a);
    const wb = getModelSortWeight(b);
    if (wa.familyWeight !== wb.familyWeight) return wa.familyWeight - wb.familyWeight;
    if (wa.versionScore !== wb.versionScore) return wb.versionScore - wa.versionScore;
    if (wa.sizeScore !== wb.sizeScore) return wb.sizeScore - wa.sizeScore;
    if (wa.isLite !== wb.isLite) return wa.isLite - wb.isLite;
    if (wa.isPreview !== wb.isPreview) return wa.isPreview - wb.isPreview;
    if (wa.isDated !== wb.isDated) return wa.isDated - wb.isDated;
    return a.id.localeCompare(b.id);
  });

  return {
    models: filtered,
    pricingSource: pricingSource,
    refreshedAt: new Date().toISOString()
  };
}

// ==========================================
// Admin Action Handlers
// ==========================================
function handleAdminAuth(body) {
  const cfg = getScriptConfig();
  if (!cfg.adminPassword) {
    return jsonOutput({
      ok: false,
      error: 'Admin password (AI_Model_Change) is not set in Google Apps Script Script Properties.'
    });
  }

  if (checkAdminRateLimit()) {
    return jsonOutput({
      ok: false,
      error: 'Too many failed password attempts. Please wait a few minutes and try again.'
    });
  }

  const candidate = typeof body.password === 'string' ? body.password : '';
  if (!candidate || !constantTimeEquals(candidate, cfg.adminPassword)) {
    recordAdminAuthFailure();
    return jsonOutput({
      ok: false,
      error: 'Incorrect password. Please try again.'
    });
  }

  clearAdminAuthFailures();

  const token = signAdminToken(cfg.adminPassword);

  // When the frontend immediately performs a live refresh on Admin Settings load,
  // return auth + current settings without doing a duplicate Google API fetch.
  if (body.deferModelFetch === true) {
    return jsonOutput({
      ok: true,
      adminToken: token,
      currentMainModel: cfg.model,
      currentBackupModel: cfg.fallbackModel
    });
  }

  let catalog;
  try {
    catalog = fetchLiveFreeModels(cfg.apiKey);
  } catch (err) {
    return jsonOutput({
      ok: false,
      error: sanitizeErrorDetail(err && err.message ? err.message : 'Failed to load models from Google.')
    });
  }

  return jsonOutput({
    ok: true,
    adminToken: token,
    currentMainModel: cfg.model,
    currentBackupModel: cfg.fallbackModel,
    models: catalog.models,
    pricingSource: catalog.pricingSource,
    refreshedAt: catalog.refreshedAt
  });
}

function handleAdminRefreshModels(body) {
  const cfg = getScriptConfig();
  if (!cfg.adminPassword || !verifyAdminToken(body.adminToken, cfg.adminPassword)) {
    return jsonOutput({
      ok: false,
      authExpired: true,
      error: 'Session expired. Please re-enter the admin password.'
    });
  }

  try {
    const catalog = fetchLiveFreeModels(cfg.apiKey);
    return jsonOutput({
      ok: true,
      currentMainModel: cfg.model,
      currentBackupModel: cfg.fallbackModel,
      models: catalog.models,
      pricingSource: catalog.pricingSource,
      refreshedAt: catalog.refreshedAt
    });
  } catch (err) {
    return jsonOutput({
      ok: false,
      error: sanitizeErrorDetail(err && err.message ? err.message : 'Failed to refresh models from Google.')
    });
  }
}

function handleAdminUpdateModels(body) {
  const cfg = getScriptConfig();
  if (!cfg.adminPassword || !verifyAdminToken(body.adminToken, cfg.adminPassword)) {
    return jsonOutput({
      ok: false,
      authExpired: true,
      error: 'Session expired. Please re-enter the admin password.'
    });
  }

  const mainModel = typeof body.mainModel === 'string' ? body.mainModel.trim() : '';
  const backupModel = typeof body.backupModel === 'string' ? body.backupModel.trim() : '';

  if (!MODEL_ID_REGEX.test(mainModel) || !MODEL_ID_REGEX.test(backupModel)) {
    return jsonOutput({
      ok: false,
      error: 'Please select valid Main and Backup AI models.'
    });
  }

  // Strictly verify BOTH selected models against the live zero-cost official catalog
  try {
    const catalog = fetchLiveFreeModels(cfg.apiKey);
    const allowedSet = {};
    for (let i = 0; i < catalog.models.length; i++) {
      allowedSet[catalog.models[i].id] = true;
    }

    if (!allowedSet[mainModel] || !allowedSet[backupModel]) {
      return jsonOutput({
        ok: false,
        error: 'Only currently active, officially verified free ($0) Gemini or Gemma models can be saved.'
      });
    }
  } catch (err) {
    return jsonOutput({
      ok: false,
      error: sanitizeErrorDetail(err && err.message ? err.message : 'Could not validate models against Google API.')
    });
  }

  PropertiesService.getScriptProperties().setProperties({
    GEMINI_FLASH_MODEL: mainModel,
    GEMINI_FALLBACK_MODEL: backupModel
  });

  return jsonOutput({
    ok: true,
    mainModel: mainModel,
    backupModel: backupModel
  });
}

// ==========================================
// Expiry Date Scanner Helpers
// ==========================================
function parseModelJsonResponse(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('Empty model response');
  }
  try {
    return JSON.parse(trimmed);
  } catch (_directErr) {
    const fenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    try {
      return JSON.parse(fenced);
    } catch (_fenceErr) {
      const start = fenced.indexOf('{');
      const end = fenced.lastIndexOf('}');
      if (start !== -1 && end > start) {
        return JSON.parse(fenced.slice(start, end + 1));
      }
      throw _fenceErr;
    }
  }
}

function callGeminiWithRetry(model, apiKey, payload, maxRetries) {
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) +
    ':generateContent';

  const options = {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-goog-api-key': apiKey
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  let lastResponse = null;
  let lastException = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      lastResponse = UrlFetchApp.fetch(url, options);
      lastException = null;
    } catch (fetchErr) {
      lastException = fetchErr;
      lastResponse = null;
      if (attempt < maxRetries) {
        Utilities.sleep(300 * Math.pow(2, attempt));
        continue;
      }
      return { response: null, exception: lastException };
    }

    const code = lastResponse.getResponseCode();
    if (code >= 200 && code < 300) {
      return { response: lastResponse, exception: null };
    }
    if (attempt < maxRetries && isRetryableStatus(code)) {
      Utilities.sleep(300 * Math.pow(2, attempt));
      continue;
    }
    return { response: lastResponse, exception: null };
  }
  return { response: lastResponse, exception: lastException };
}

function attemptExpiryScanWithModel(modelName, apiKey, payload, maxRetries) {
  const callResult = callGeminiWithRetry(modelName, apiKey, payload, maxRetries);

  if (callResult.exception || !callResult.response) {
    return {
      ok: false,
      model: modelName,
      statusCode: 0,
      upstreamMsg:
        callResult.exception && callResult.exception.message
          ? String(callResult.exception.message)
          : 'Network error contacting Google AI API.',
      errorType: 'network'
    };
  }

  const statusCode = callResult.response.getResponseCode();
  const resText = callResult.response.getContentText() || '';

  if (statusCode < 200 || statusCode >= 300) {
    let upstreamMsg = resText;
    try {
      const errJson = JSON.parse(resText);
      if (errJson && errJson.error && errJson.error.message) {
        upstreamMsg = errJson.error.message;
      }
    } catch (_ignored) {}

    return {
      ok: false,
      model: modelName,
      statusCode: statusCode,
      upstreamMsg: upstreamMsg,
      errorType: 'http'
    };
  }

  let apiJson;
  try {
    apiJson = JSON.parse(resText);
  } catch (_jsonErr) {
    return {
      ok: false,
      model: modelName,
      statusCode: statusCode,
      upstreamMsg: 'Model returned invalid JSON envelope.',
      errorType: 'unreadable'
    };
  }

  const parts =
    (apiJson &&
      apiJson.candidates &&
      apiJson.candidates[0] &&
      apiJson.candidates[0].content &&
      apiJson.candidates[0].content.parts) ||
    [];

  let rawText = '';
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] && typeof parts[i].text === 'string' && !parts[i].thought) {
      rawText += parts[i].text;
    }
  }
  rawText = rawText.trim();

  if (!rawText) {
    const blockReason =
      apiJson && apiJson.promptFeedback && apiJson.promptFeedback.blockReason
        ? 'Blocked: ' + apiJson.promptFeedback.blockReason
        : 'Empty model response.';
    return {
      ok: false,
      model: modelName,
      statusCode: statusCode,
      upstreamMsg: blockReason,
      errorType: 'unreadable'
    };
  }

  let parsed;
  try {
    parsed = parseModelJsonResponse(rawText);
  } catch (_parseErr) {
    return {
      ok: false,
      model: modelName,
      statusCode: statusCode,
      upstreamMsg: 'Model returned unreadable JSON output.',
      errorType: 'unreadable'
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      model: modelName,
      statusCode: statusCode,
      upstreamMsg: 'Model returned unexpected JSON structure.',
      errorType: 'unreadable'
    };
  }

  return {
    ok: true,
    model: modelName,
    parsed: parsed
  };
}

function isApiKeyAuthFailure(failure) {
  if (!failure) return false;
  const code = failure.statusCode;
  const msg = String(failure.upstreamMsg || '');
  return (
    code === 401 ||
    /API_KEY_INVALID|API key not valid/i.test(msg) ||
    (code === 403 && /API_KEY|PERMISSION_DENIED/i.test(msg))
  );
}

// Health check endpoint (open the /exec URL in a browser to verify deployment & key status)
function doGet() {
  const cfg = getScriptConfig();
  return jsonOutput({
    ok: true,
    service: 'NumPal Expiry AI Scanner',
    backendVersion: '2026-12-03-failover-v2',
    model: cfg.model,
    fallbackModel: cfg.fallbackModel || null,
    configured: Boolean(cfg.apiKey),
    adminConfigured: Boolean(cfg.adminPassword)
  });
}

function doPost(e) {
  const startTime = Date.now();

  try {
    if (!e || !e.postData || typeof e.postData.contents !== 'string' || !e.postData.contents.trim()) {
      return jsonOutput({ ok: false, error: 'Missing request body.' });
    }

    let body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (_parseErr) {
      return jsonOutput({ ok: false, error: 'Invalid JSON payload.' });
    }

    // Route admin model-selection actions
    if (body && body.action === 'admin_auth') {
      return handleAdminAuth(body);
    }
    if (body && body.action === 'admin_refresh_models') {
      return handleAdminRefreshModels(body);
    }
    if (body && body.action === 'admin_update_models') {
      return handleAdminUpdateModels(body);
    }

    const rawInput =
      typeof body.imageBase64 === 'string' && body.imageBase64.trim()
        ? body.imageBase64.trim()
        : typeof body.image === 'string' && body.image.trim()
          ? body.image.trim()
          : '';

    if (!rawInput) {
      return jsonOutput({ ok: false, error: 'Missing image data.' });
    }

    let rawBase64 = rawInput;
    let detectedMimeType = typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';

    const dataUrlMatch = rawBase64.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    if (dataUrlMatch) {
      if (!detectedMimeType) {
        detectedMimeType = dataUrlMatch[1].toLowerCase();
      }
      rawBase64 = dataUrlMatch[2];
    }

    const mimeType = ALLOWED_IMAGE_MIME_TYPES[detectedMimeType] ? detectedMimeType : 'image/jpeg';

    if (rawBase64.length > 10 * 1024 * 1024) {
      return jsonOutput({ ok: false, error: 'Image is too large. Please try a closer photo.' });
    }

    const cfg = getScriptConfig();
    if (!cfg.apiKey) {
      return jsonOutput({
        ok: false,
        error: 'GEMINI_API_KEY is not set in Google Apps Script Project Settings > Script Properties.'
      });
    }

    let refDate = new Date();
    if (typeof body.todayIso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.todayIso)) {
      const partsIso = body.todayIso.split('-');
      const parsedRef = new Date(Number(partsIso[0]), Number(partsIso[1]) - 1, Number(partsIso[2]));
      if (!isNaN(parsedRef.getTime())) {
        refDate = parsedRef;
      }
    }
    const refYear = refDate.getFullYear();

    const systemInstruction = [
      'You read product packaging photos to extract the EXPIRATION DATE (also labeled EXP, EXPIRY, BEST BEFORE, BBE, BB, USE BY, USE BEFORE, CONSUME BY, SELL BY, VALID UNTIL).',
      'Ignore manufacturing, production, packed, or lot dates (MFG, MFD, PROD, PKD, DOM, LOT, BATCH).',
      'If BOTH a manufacturing date and an expiration date appear, ALWAYS return the expiration date (the later date).',
      'If ONLY a manufacturing/production date is visible and no expiration date exists, return foundDate: false with reason: "only_mfg_found".',
      'If no date is clearly legible, return foundDate: false with reason: "no_date" or "illegible". Never guess or invent a date.',
      'Pay close attention to dot-matrix, inkjet, embossed, and low-contrast dates.',
      'Regional format: Default to DD/MM/YYYY or DD/MM/YY (Singapore/UK standard) when day vs month is ambiguous (e.g., 05/08/26 = 5 August 2026), unless the format is clearly YYYY/MM/DD or the second number exceeds 12 (MM/DD/YYYY).',
      'Expand 2-digit years relative to the current year (' + refYear + '), e.g. 26 -> 2026.',
      'If only month and year are printed (e.g. NOV 2026 or 11/2026), set isMonthOnly: true and day: 0.'
    ].join(' ');

    const promptText =
      'Inspect this product image and extract the expiration date. Today\'s reference year is ' +
      refYear +
      '. Return structured JSON only.';

    function buildRequestPayload(modelName) {
      const isGemma = /^gemma-/i.test(modelName);

      // Gemma models do not support systemInstruction or responseSchema JSON mode
      if (isGemma) {
        const combinedPrompt =
          systemInstruction +
          '\n\n' +
          promptText +
          '\nRespond with ONLY a raw JSON object (no markdown fences or extra text) matching this exact structure: ' +
          '{"foundDate": boolean, "year": integer (4-digit or 0), "month": integer (1-12 or 0), "day": integer (1-31 or 0), "isMonthOnly": boolean, "matchedText": string, "reason": "ok"|"no_date"|"only_mfg_found"|"illegible"}';

        return {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: mimeType,
                    data: rawBase64
                  }
                },
                {
                  text: combinedPrompt
                }
              ]
            }
          ]
        };
      }

      const generationConfig = {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            foundDate: {
              type: 'BOOLEAN',
              description: 'True if an expiration / best-before / use-by date is clearly legible.'
            },
            year: {
              type: 'INTEGER',
              description: '4-digit year (e.g. 2026) or 0 if not found.'
            },
            month: {
              type: 'INTEGER',
              description: 'Month number 1-12 or 0 if not found.'
            },
            day: {
              type: 'INTEGER',
              description: 'Day of month 1-31, or 0 if only month & year are printed or not found.'
            },
            isMonthOnly: {
              type: 'BOOLEAN',
              description: 'True if only month and year are printed without a day.'
            },
            matchedText: {
              type: 'STRING',
              description: 'Exact date string read from the image.'
            },
            reason: {
              type: 'STRING',
              description: 'Short status: ok, no_date, only_mfg_found, or illegible.'
            }
          },
          required: ['foundDate', 'year', 'month', 'day', 'isMonthOnly', 'matchedText', 'reason']
        }
      };

      if (/^gemini-[34]/.test(modelName) && !/flash-lite/i.test(modelName)) {
        generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
      }

      return {
        systemInstruction: {
          parts: [{ text: systemInstruction }]
        },
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: mimeType,
                  data: rawBase64
                }
              },
              {
                text: promptText
              }
            ]
          }
        ],
        generationConfig: generationConfig
      };
    }

    // Build ordered failover chain: Main AI Model -> Backup AI Model
    const modelQueue = [];
    if (cfg.model) modelQueue.push(cfg.model);
    if (cfg.fallbackModel && cfg.fallbackModel !== cfg.model) {
      modelQueue.push(cfg.fallbackModel);
    }

    let successAttempt = null;
    let usedFallback = false;
    const failures = [];

    for (let mIdx = 0; mIdx < modelQueue.length; mIdx++) {
      const candidateModel = modelQueue[mIdx];
      const hasBackupRemaining = mIdx < modelQueue.length - 1;
      // Fail over quickly to the Backup model on any Main model error (no wasted backoff loops);
      // allow 1 quick retry on the last/only model in the chain for transient 429/5xx blips.
      const retriesForModel = hasBackupRemaining ? 0 : 1;

      const attempt = attemptExpiryScanWithModel(
        candidateModel,
        cfg.apiKey,
        buildRequestPayload(candidateModel),
        retriesForModel
      );

      if (attempt.ok) {
        successAttempt = attempt;
        usedFallback = mIdx > 0;
        break;
      }

      failures.push(attempt);
    }

    if (!successAttempt) {
      const lastFailure = failures[failures.length - 1] || {
        statusCode: 0,
        upstreamMsg: 'Unknown AI error',
        errorType: 'unknown',
        model: cfg.model
      };
      const allKeyErrors = failures.length > 0 && failures.every(isApiKeyAuthFailure);
      const allQuotaErrors =
        failures.length > 0 &&
        failures.every(function (f) {
          return f.statusCode === 429 || /RESOURCE_EXHAUSTED/i.test(String(f.upstreamMsg || ''));
        });
      const allNotFoundErrors =
        failures.length > 0 &&
        failures.every(function (f) {
          return f.statusCode === 404 || /NOT_FOUND/i.test(String(f.upstreamMsg || ''));
        });
      const triedBoth = failures.length > 1;

      if (allKeyErrors) {
        return jsonOutput({
          ok: false,
          error: 'Gemini API key error. Verify GEMINI_API_KEY in Google Apps Script Script Properties.',
          upstreamStatus: lastFailure.statusCode
        });
      }
      if (allQuotaErrors) {
        return jsonOutput({
          ok: false,
          error: triedBoth
            ? 'Both Main and Backup AI models reached quota. Please try again later or use Scan Offline.'
            : 'AI scan quota reached. Please try again later or use Scan Offline.',
          upstreamStatus: lastFailure.statusCode
        });
      }
      if (allNotFoundErrors) {
        return jsonOutput({
          ok: false,
          error: triedBoth
            ? 'Configured Main and Backup AI models were not found. Update them in Admin Settings.'
            : 'Configured AI model (' + lastFailure.model + ') was not found. Update it in Admin Settings.',
          upstreamStatus: lastFailure.statusCode
        });
      }

      return jsonOutput({
        ok: false,
        error: triedBoth
          ? 'Both Main and Backup AI models failed. Please try again or use Scan Offline.'
          : 'AI scan failed. Please check your connection or try Scan Offline.',
        upstreamStatus: lastFailure.statusCode,
        detail: sanitizeErrorDetail(lastFailure.upstreamMsg)
      });
    }

    const usedModel = successAttempt.model;
    const parsed = successAttempt.parsed;
    const durationMs = Date.now() - startTime;

    if (!parsed || !parsed.foundDate) {
      return jsonOutput({
        foundDate: false,
        reason: (parsed && parsed.reason) || 'no_date',
        matchedText: (parsed && parsed.matchedText) || '',
        model: usedModel,
        usedFallback: usedFallback,
        durationMs: durationMs
      });
    }

    const year = Number(parsed.year);
    const month = Number(parsed.month);
    const isMonthOnly = Boolean(parsed.isMonthOnly) || Number(parsed.day) === 0;
    const minYear = refYear - 10;
    const maxYear = refYear + 15;

    if (
      !Number.isInteger(year) ||
      year < minYear ||
      year > maxYear ||
      !Number.isInteger(month) ||
      month < 1 ||
      month > 12
    ) {
      return jsonOutput({
        foundDate: false,
        reason: 'invalid_date',
        matchedText: String(parsed.matchedText || ''),
        model: usedModel,
        usedFallback: usedFallback,
        durationMs: durationMs
      });
    }

    const maxDay = daysInMonth(year, month);
    const day = isMonthOnly ? maxDay : Number(parsed.day);

    if (!Number.isInteger(day) || day < 1 || day > maxDay) {
      return jsonOutput({
        foundDate: false,
        reason: 'invalid_day',
        matchedText: String(parsed.matchedText || ''),
        model: usedModel,
        usedFallback: usedFallback,
        durationMs: durationMs
      });
    }

    return jsonOutput({
      foundDate: true,
      year: year,
      month: month,
      day: day,
      isMonthOnly: isMonthOnly,
      matchedText: String(parsed.matchedText || ''),
      reason: 'ok',
      model: usedModel,
      usedFallback: usedFallback,
      durationMs: durationMs
    });
  } catch (error) {
    return jsonOutput({
      ok: false,
      error: 'AI scan failed on backend: ' + sanitizeErrorDetail(error && error.message ? error.message : error)
    });
  }
}