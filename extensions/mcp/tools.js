import fs from 'node:fs';
import path from 'node:path';
import { NativeDirectProvider } from '../../src/native-provider.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.mjs';
import { automaticRecoveryKind } from '../../src/gateway/automatic-recovery.mjs';
import { MODEL_SPECS } from '../../src/openai-contract.mjs';
import { createValidatedImageCache, decodeImageBytes, decodeImageDataUrl, MAX_IMAGE_BYTES } from '../../src/image-input.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription, isNeonExcludedTier } from '../../src/gateway/subscription.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import {
  buildMcpToolDefinitions,
  normalizeAskGeminiArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  formatMcpCitationsMarkdown,
  MAX_MCP_TOOL_IMAGES,
} from '../../src/gateway/mcp-core.mjs';
import { formatQuotaDisplay, SUBSCRIPTION_LABELS } from '../pi/provider.js';

const DEFAULT_TIMEOUT_MS = 180_000;
const STREAM_PREFIX_BYTES = 2048;
const ALLOWED_DIRECT_MODELS = Object.freeze(Object.keys(MODEL_SPECS));

function splitCompleteCodePoints(str) {
  if (!str) return { ready: '', trailing: '' };
  const last = str.charCodeAt(str.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    const head = str.slice(0, -1);
    return {
      ready: head.isWellFormed() ? head : head.toWellFormed(),
      trailing: str.slice(-1),
    };
  }
  return {
    ready: str.isWellFormed() ? str : str.toWellFormed(),
    trailing: '',
  };
}

export const MCP_TOOL_DEFINITIONS = buildMcpToolDefinitions({
  allowLocalImagePaths: true,
  includeYoutube: false,
  models: ALLOWED_DIRECT_MODELS,
});

export function parseMcpNativeYoutubeEnv(raw) {
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw Object.assign(
    new Error('Invalid GEMINI_MCP_NATIVE_YOUTUBE value; expected "0" or "1".'),
    { code: 'INVALID_NATIVE_YOUTUBE' },
  );
}

function detectImageMime(bytes, filePath) {
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    (bytes.toString('latin1', 0, 6) === 'GIF87a' || bytes.toString('latin1', 0, 6) === 'GIF89a')
  ) {
    return 'image/gif';
  }
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  throw Object.assign(new Error('Unsupported image format; only PNG, JPEG, WebP, and GIF are supported.'), {
    code: 'UNSUPPORTED_IMAGE_FORMAT',
  });
}

function readLocalImageBounded(filePath) {
  const resolved = path.resolve(filePath);
  // Use O_NONBLOCK alongside O_NOFOLLOW so a FIFO path cannot stall the event loop before fstatSync rejects it.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (err) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
      cause: err,
    });
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Image path is not a regular file: ${filePath}`), {
        code: 'INVALID_IMAGE_PATH',
      });
    }
    if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      throw Object.assign(new Error(`Image file size must be between 1 byte and ${MAX_IMAGE_BYTES} bytes`), {
        code: 'IMAGE_TOO_LARGE',
      });
    }
    // Bounded read directly from the validated fd to prevent TOCTOU swaps/growth.
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${MAX_IMAGE_BYTES} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    return Buffer.concat(chunks, total);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

async function readLocalImageBoundedAsync(filePath) {
  const resolved = path.resolve(filePath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let handle;
  try {
    handle = await fs.promises.open(resolved, flags);
  } catch (err) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
      cause: err,
    });
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Image path is not a regular file: ${filePath}`), {
        code: 'INVALID_IMAGE_PATH',
      });
    }
    if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      throw Object.assign(new Error(`Image file size must be between 1 byte and ${MAX_IMAGE_BYTES} bytes`), {
        code: 'IMAGE_TOO_LARGE',
      });
    }
    // Bounded read directly from the validated FileHandle to prevent TOCTOU swaps/growth.
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${MAX_IMAGE_BYTES} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    if (total === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    return Buffer.concat(chunks, total);
  } finally {
    try {
      await handle.close();
    } catch {}
  }
}

function validateImageEntryList(images) {
  if (images === undefined) return null;
  if (!Array.isArray(images)) {
    throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (images.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(new Error(`Too many images (max ${MAX_MCP_TOOL_IMAGES})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return images;
}

function parseImageEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('Each image entry must be an object with `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  const hasPath = typeof item.path === 'string' && item.path.trim().length > 0;
  const hasUrl = typeof item.url === 'string' && item.url.trim().length > 0;
  if (hasPath === hasUrl) {
    throw Object.assign(new Error('Each image entry must specify exactly one of `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  return hasUrl ? { kind: 'url', value: item.url.trim() } : { kind: 'path', value: item.path.trim() };
}

function loadLocalOrInlineImageParts(images, { imageCache } = {}) {
  const list = validateImageEntryList(images);
  if (!list) return [];
  const parts = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      const decoded = imageCache ? imageCache.decodeDataUrl(entry.value) : decodeImageDataUrl(entry.value);
      parts.push({ type: 'image_url', image_url: { url: decoded.url, detail: 'auto' } });
      continue;
    }
    const bytes = readLocalImageBounded(entry.value);
    const mimeType = detectImageMime(bytes, entry.value);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : (decodeImageBytes(bytes, mimeType), `data:${mimeType};base64,${bytes.toString('base64')}`);
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'auto' },
    });
  }
  return parts;
}

async function loadLocalOrInlineImagePartsAsync(images, { imageCache } = {}) {
  const list = validateImageEntryList(images);
  if (!list) return [];
  const parts = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      const decoded = imageCache ? imageCache.decodeDataUrl(entry.value) : decodeImageDataUrl(entry.value);
      parts.push({ type: 'image_url', image_url: { url: decoded.url, detail: 'auto' } });
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value);
    const mimeType = detectImageMime(bytes, entry.value);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : (decodeImageBytes(bytes, mimeType), `data:${mimeType};base64,${bytes.toString('base64')}`);
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'auto' },
    });
  }
  return parts;
}

function formatFriendlyMcpError(err, loginCommand = 'npx mcp-gemini-app login') {
  const code = err?.code || '';
  if (code === 'MCP_AUTH_REQUIRED') {
    return err.message;
  }
  if (
    code === 'NATIVE_PERMISSION_OR_AUTH' ||
    code === 'NATIVE_AUTH_REJECTED' ||
    code === 'NATIVE_PERMISSION_REJECTED' ||
    code === 'OAUTH_REFRESH_FAILED' ||
    code === 'QUOTA_AUTH_REJECTED'
  ) {
    return `Google authentication failed (${code}). Run \`${loginCommand}\` to sign in again.`;
  }
  if (code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'QUOTA_RATE_LIMITED') {
    return `Google Gemini quota exhausted or rate-limited (${code}). Try \`gemini-hydrogen\` or wait for quota reset.`;
  }
  const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    const detail = upstreamMessage ? ` (upstream: ${upstreamMessage})` : '';
    return `Google rejected the request (${code})${detail}. Try \`gemini-auto\` or reconnect with \`${loginCommand} --accept-terms\` if native Gemini Terms of Service have not been accepted.`;
  }
  const msg = err?.message || String(err || 'Unknown error');
  const base = code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
  return upstreamMessage ? `${base} (upstream: ${upstreamMessage})` : base;
}

export function createMcpToolHandlers({
  authManager,
  clientLabel = 'mcp-gemini-app',
  loginCommand = 'npx mcp-gemini-app login',
  openTurn = defaultOpenDirectTurn,
  uploadImages,
  deleteConversation,
  fetchGoogleUsageInfo,
  fetchGoogleSubscription,
  decodeUsageInfo = defaultDecodeUsageInfo,
  decodeSubscription = defaultDecodeSubscription,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  enableYoutube = false,
} = {}) {
  const youtubeEnabled = enableYoutube === true;
  const usageFetch = fetchGoogleUsageInfo || defaultFetchGoogleUsageInfo;
  const subFetch = fetchGoogleSubscription || (fetchGoogleUsageInfo ? null : defaultFetchGoogleSubscription);
  const imageBlobCache = createImageBlobCache();
  const tools = buildMcpToolDefinitions({
    allowLocalImagePaths: true,
    models: ALLOWED_DIRECT_MODELS,
    includeYoutube: youtubeEnabled,
  });

  async function callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true } = {}) {
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const requestedModel = payload.model;
    const effectiveModel = !payload.native_search && !payload.native_youtube
      ? confirmedTier === 'free'
        ? 'gemini-auto'
        : !modelExplicit && isNeonExcludedTier(confirmedTier) && requestedModel === 'gemini-neon'
          ? 'gemini-hydrogen'
          : requestedModel
      : requestedModel;
    const effectivePayload = {
      ...payload,
      model: effectiveModel,
    };
    if (effectiveModel === 'gemini-auto') delete effectivePayload.thinking_level;
    const effectiveTimeout = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = effectiveTimeout > 0 ? Date.now() + effectiveTimeout : null;
    const remainingTimeoutMs = () => {
      if (deadlineAt === null) return effectiveTimeout;
      const left = deadlineAt - Date.now();
      if (left <= 0) {
        throw Object.assign(new Error('Direct Gemini request timed out'), { code: 'REQUEST_TIMEOUT' });
      }
      return Math.max(1, left);
    };
    const hasTools = Array.isArray(effectivePayload.tools) && effectivePayload.tools.length > 0;
    const wantStream =
      typeof onTextDelta === 'function' &&
      !effectivePayload.native_search &&
      !effectivePayload.native_youtube &&
      !effectivePayload.response_format &&
      !hasTools;
    let publishedToCallback = false;

    const invoke = async (accessToken, { recoveryCode, recoveryReason } = {}) => {
      const attemptTimeout = remainingTimeoutMs();
      let textBuffer = '';
      let pendingSurrogate = '';
      let committed = false;
      let publishedBytes = 0;

      const emitReady = (delta) => {
        if (!delta) return;
        const { ready, trailing } = splitCompleteCodePoints(pendingSurrogate + delta);
        pendingSurrogate = trailing;
        if (ready) {
          onTextDelta(ready);
          publishedBytes += Buffer.byteLength(ready, 'utf8');
          publishedToCallback = true;
        }
      };

      const onDelta = wantStream
        ? (event) => {
            if (!event || typeof event !== 'object') return;
            if (event.reset) {
              if (!committed) {
                textBuffer = '';
                pendingSurrogate = '';
                return;
              }
              throw Object.assign(
                new Error('Upstream stream reset after output already started'),
                { code: 'NON_MONOTONIC_NATIVE_RESPONSE' },
              );
            }
            if (typeof event.content === 'string' && event.content.length > 0) {
              if (committed) {
                emitReady(event.content);
              } else {
                textBuffer += event.content;
                const { ready } = splitCompleteCodePoints(textBuffer);
                if (Buffer.byteLength(ready, 'utf8') >= STREAM_PREFIX_BYTES) {
                  committed = true;
                  const toFlush = textBuffer;
                  textBuffer = '';
                  emitReady(toFlush);
                }
              }
            }
          }
        : () => {};

      const provider = new NativeDirectProvider(
        { getValidAccessToken: async () => accessToken },
        {
          openTurn,
          ...(uploadImages ? { uploadImages } : {}),
          ...(deleteConversation ? { deleteConversation } : {}),
          nativeToolRunner: runNativeToolTurn,
          blobCache: imageBlobCache,
          modelAlias: effectiveModel,
          allowAutoModel: effectiveModel === 'gemini-auto',
          timeoutMs: attemptTimeout,
        },
      );
      const turnResult = await provider.runTurn(clientLabel, effectivePayload, onDelta, {
        incrementalOutput: wantStream,
        ...(wantStream
          ? {
              getOutputCommitState: () => ({
                publishedBytes: committed ? publishedBytes : 0,
                toolCallCount: 0,
              }),
            }
          : {}),
        ...(recoveryCode ? { recoveryCode, recoveryReason } : {}),
        ...(imageCache?.size ? { imageCache } : {}),
        signal,
        timeoutMs: attemptTimeout,
      });
      const content = typeof turnResult?.content === 'string' ? turnResult.content : '';
      const toolCalls = Array.isArray(turnResult?.calls) ? turnResult.calls : [];
      const incomplete = Boolean(turnResult?.incomplete);
      if (wantStream && !incomplete) {
        if (textBuffer.length > 0) {
          committed = true;
          const toFlush = textBuffer;
          textBuffer = '';
          emitReady(toFlush);
        } else if (!committed && !publishedToCallback && content.length > 0) {
          committed = true;
          emitReady(content);
        }
        if (pendingSurrogate) {
          onTextDelta('\uFFFD');
          publishedBytes += Buffer.byteLength('\uFFFD', 'utf8');
          publishedToCallback = true;
          pendingSurrogate = '';
        }
      }
      return {
        content,
        toolCalls,
        model: turnResult?.model || effectiveModel,
        annotations: Array.isArray(turnResult?.annotations) ? turnResult.annotations : [],
        ...(turnResult?.nativeYoutube ? { nativeYoutube: turnResult.nativeYoutube } : {}),
        usage: turnResult?.usage ?? null,
        incomplete,
        incompleteReason: turnResult?.outputError?.code || turnResult?.incompleteDetails?.reason || null,
        streamed: publishedToCallback,
      };
    };

    const canRecoverProtocol = hasTools || Boolean(effectivePayload.response_format);
    const invokeWithRecovery = async (accessToken) => {
      try {
        return await invoke(accessToken);
      } catch (err) {
        const kind = canRecoverProtocol && !publishedToCallback && !signal?.aborted
          ? automaticRecoveryKind(err, effectiveModel, { allowAutoModel: effectiveModel === 'gemini-auto' })
          : null;
        if (kind === 'structured_output' || kind === 'tool_protocol') {
          return await invoke(accessToken, {
            recoveryCode: err.code,
            recoveryReason: err.toolProtocolReason ?? err.nativeEvidence?.toolProtocolReason ?? null,
          });
        }
        throw err;
      }
    };

    try {
      return await invokeWithRecovery(cred.access);
    } catch (err) {
      if (
        !publishedToCallback &&
        (err?.code === 'NATIVE_PERMISSION_OR_AUTH' ||
          err?.code === 'NATIVE_AUTH_REJECTED' ||
          err?.code === 'NATIVE_PERMISSION_REJECTED') &&
        !signal?.aborted
      ) {
        // Pin retry strictly to the original request's account epoch so switching accounts
        // between attempt 1 and retry can never send Account A's prompt/images to Account B.
        const refreshed = await authManager.getValidCredential({
          signal,
          forceRefresh: true,
          ...(cred.accountEpoch !== undefined ? { expectedAccountEpoch: cred.accountEpoch } : {}),
        });
        return await invokeWithRecovery(refreshed.access);
      }
      throw err;
    }
  }

  async function runAskGemini(args, { signal, onTextDelta, timeoutMs: reqTimeoutMs, responseFormat } = {}) {
    // Validate non-image args synchronously first so argument/model errors precede filesystem reads.
    let payload = normalizeAskGeminiArgs(args, {
      allowedModels: ALLOWED_DIRECT_MODELS,
      loadImages: () => [],
    });
    let imageCache;
    if (args?.images !== undefined) {
      imageCache = createValidatedImageCache();
      const preloadedParts = await loadLocalOrInlineImagePartsAsync(args.images, { imageCache });
      if (preloadedParts.length > 0) {
        payload = normalizeAskGeminiArgs(args, {
          allowedModels: ALLOWED_DIRECT_MODELS,
          loadImages: () => preloadedParts,
        });
      }
    }
    if (responseFormat) payload.response_format = responseFormat;
    const modelExplicit = args?.model !== undefined;
    return callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
  }

  async function runChatTurn(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true } = {}) {
    return callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
  }

  async function runGeminiSearch(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const payload = normalizeGeminiSearchArgs(args);
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs });
  }

  async function runGeminiYoutube(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const payload = normalizeGeminiYoutubeArgs(args);
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs });
  }

  async function handleAskGemini(args, { signal } = {}) {
    const result = await runAskGemini(args, { signal });
    const text = result.content || '(empty response)';
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true, ...(result.usage ? { usage: result.usage } : {}) },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiSearch(args, { signal } = {}) {
    const result = await runGeminiSearch(args, { signal });
    const sourcesMd = formatMcpCitationsMarkdown(result.annotations);
    const text = (result.content || '(empty response)') + sourcesMd;
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true, citations: result.annotations.length },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        citations: result.annotations.length,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiYoutube(args, { signal } = {}) {
    const result = await runGeminiYoutube(args, { signal });
    const text = result.content || '(empty response)';
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        ...(result.nativeYoutube ? { conversationCleanedUp: result.nativeYoutube.conversationCleanedUp } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiQuota(_args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const quotaTimeoutMs = reqTimeoutMs ?? 10_000;
    const cred = await authManager.getValidCredential({ signal });
    const fetchSubOnly = async (accessToken) => {
      if (!subFetch) return { subscriptionInfo: null, subAuthRejected: false };
      try {
        const res = await subFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs });
        if (res?.payload) {
          try {
            return { subscriptionInfo: decodeSubscription(res.payload), subAuthRejected: false };
          } catch {}
        }
        return { subscriptionInfo: null, subAuthRejected: false };
      } catch (err) {
        if (signal?.aborted) throw err;
        return { subscriptionInfo: null, subAuthRejected: err?.code === 'SUBSCRIPTION_AUTH_REJECTED' };
      }
    };
    const fetchOnce = async (accessToken) => {
      const [usageResult, subOutcome] = await Promise.all([
        usageFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs }).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        ),
        fetchSubOnly(accessToken),
      ]);
      if (!usageResult.ok) throw usageResult.error;
      const usageInfo = decodeUsageInfo(usageResult.value.payload);
      return { usageInfo, subscriptionInfo: subOutcome.subscriptionInfo, subAuthRejected: subOutcome.subAuthRejected };
    };
    let quota;
    let refreshedOnce = false;
    try {
      quota = await fetchOnce(cred.access);
    } catch (err) {
      if (err?.code === 'QUOTA_AUTH_REJECTED' && !signal?.aborted) {
        refreshedOnce = true;
        const refreshed = await authManager.getValidCredential({ signal, forceRefresh: true });
        quota = await fetchOnce(refreshed.access);
      } else {
        throw err;
      }
    }
    if (quota.subAuthRejected && !refreshedOnce && !signal?.aborted) {
      const refreshed = await authManager.getValidCredential({ signal, forceRefresh: true });
      const retrySub = await fetchSubOnly(refreshed.access);
      quota = { ...quota, subscriptionInfo: retrySub.subscriptionInfo };
    }
    const tierLabel = SUBSCRIPTION_LABELS[quota.subscriptionInfo?.tier] || quota.subscriptionInfo?.tier || 'Unknown';
    const text = formatQuotaDisplay(quota.usageInfo, quota.subscriptionInfo);
    return {
      content: [{ type: 'text', text }],
      _meta: {
        subscriptionTier: quota.subscriptionInfo?.tier || 'unknown',
        tierLabel,
      },
    };
  }

  async function callTool(name, args, { signal } = {}) {
    try {
      if (name === 'ask_gemini') return await handleAskGemini(args, { signal });
      if (name === 'gemini_search') return await handleGeminiSearch(args, { signal });
      if (name === 'gemini_youtube') {
        if (!youtubeEnabled) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: '[NATIVE_YOUTUBE_DISABLED] Native YouTube analysis is disabled by default in mcp-gemini-app. Set GEMINI_MCP_NATIVE_YOUTUBE=1 (or pass --enable-youtube) to opt in.',
              },
            ],
          };
        }
        return await handleGeminiYoutube(args, { signal });
      }
      if (name === 'gemini_quota') return await handleGeminiQuota(args, { signal });
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: formatFriendlyMcpError(err, loginCommand) }],
      };
    }
  }

  return {
    tools,
    callTool,
    runAskGemini,
    runChatTurn,
    runGeminiSearch,
    runGeminiYoutube,
    handleAskGemini,
    handleGeminiSearch,
    handleGeminiYoutube,
    handleGeminiQuota,
    loadLocalOrInlineImageParts,
    loadLocalOrInlineImagePartsAsync,
    createImageCache: createValidatedImageCache,
    formatError: (err) => formatFriendlyMcpError(err, loginCommand),
  };
}
