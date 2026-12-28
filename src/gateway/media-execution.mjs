import crypto from "node:crypto";
import { fault } from "./state.mjs";
import { errorPayload, effectiveImageGenMaxRefs, effectiveMaxImages, effectiveVideoGenMaxRefs } from "./http-utils.mjs";
import {
  normalizeImageGenerationRequest,
  resolveImageQualityRouting,
  runNativeImageGeneration,
  MAX_IMAGE_GEN_PROMPT_BYTES,
} from "./native-image-generation.mjs";
import {
  createMediaDiagnostics,
  formatMediaTimeoutMessage,
} from "./native-media-turn.mjs";
import {
  normalizeMusicGenerationRequest,
  runNativeMusicGeneration,
  MAX_MUSIC_GEN_PROMPT_BYTES,
} from "./native-music-generation.mjs";
import {
  normalizeVideoGenerationRequest,
  runNativeVideoGeneration,
  MAX_VIDEO_GEN_PROMPT_BYTES,
} from "./native-video-generation.mjs";

function awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason || fault("REQUEST_CANCELLED", 499));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason || fault("REQUEST_CANCELLED", 499));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function createMediaExecutor({
  store,
  accounts,
  provider,
  pool,
  openTurn,
  uploadImages,
  downloadGeneratedImage,
  downloadGeneratedMusic,
  downloadGeneratedVideo,
  pollVideoTurn,
  videoPollIntervalMs,
  effectiveDeleteConversation,
  assertPromptByteLimit,
  slotControls,
  state,
  auditStore,
  extractClientIp,
}) {
  const { acquireTurnSlot, releaseTurnSlot } = slotControls;

  async function executeCommittedNativeMedia(
    req,
    res,
    {
      owner = "api",
      mcp = false,
      mcpContext = null,
      signal: outerSignal = null,
      onEnterExecute = null,
      httpPath,
      mediaLabel = "media",
      model,
      routingModel,
      excludeConfirmedFree = false,
      requireConfirmedHighResImageTier = false,
      preferTierOrder = undefined,
      imageCount = 0,
      requestBody = null,
      renderedPrompt = "",
      auditParams = null,
      extractAuditResult = null,
      runAccount,
    },
  ) {
    if (state.isClosing()) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (state.getActive() >= settings.maxConcurrent) throw fault("GATEWAY_BUSY", 429);

    acquireTurnSlot();
    state.incTotalRequests();
    onEnterExecute?.();
    let resolveInFlight;
    const inFlightPromise = new Promise((r) => {
      resolveInFlight = r;
    });
    state.inFlightTasks.add(inFlightPromise);
    const controller = new AbortController();
    state.controllers.add(controller);
    const deadlineAt = Date.now() + settings.timeoutMs;
    const timer = setTimeout(
      () => controller.abort(fault("NATIVE_TURN_TIMEOUT", 504)),
      settings.timeoutMs,
    );
    const onOuterAbort = () => controller.abort(outerSignal.reason || fault("REQUEST_CANCELLED", 499));
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const disconnect = () => {
      if (!res.writableEnded) controller.abort(fault("CLIENT_DISCONNECTED", 499));
    };
    req.once("aborted", disconnect);
    res.once("close", disconnect);
    if (req.aborted || res.destroyed) disconnect();

    const id = "req_" + crypto.randomUUID().replace(/-/g, "");
    const at = Date.now();
    let accountId = null;
    let status = 200;
    let errorCode = null;
    let capturedError = null;
    let mediaResult = null;
    let providerAttempts = 0;
    let generationCommitted = false;
    let lastDiagnostics = null;
    const onGenerationCommitted = () => {
      generationCommitted = true;
    };
    if (!mcp && !res.headersSent) {
      res.setHeader("X-Request-ID", id);
    }

    try {
      const output = await pool.run(
        {
          owner,
          signal: controller.signal,
          model: routingModel,
          deadlineAt,
          ...(excludeConfirmedFree ? { excludeConfirmedFree: true } : {}),
          ...(requireConfirmedHighResImageTier ? { requireConfirmedHighResImageTier: true } : {}),
          ...(preferTierOrder !== undefined ? { preferTierOrder } : {}),
        },
        async (acc, { skipImageUpscale = false }) => {
          accountId = acc;
          providerAttempts++;
          let attemptCommitted = false;
          const onAttemptCommitted = () => {
            attemptCommitted = true;
            onGenerationCommitted();
          };
          const attemptDiagnostics = createMediaDiagnostics();
          lastDiagnostics = attemptDiagnostics;
          attemptDiagnostics.setPhase("auth");
          try {
            const accessToken = await awaitWithAbort(
              accounts.getValidAccessToken(acc),
              controller.signal,
            );
            return await runAccount({
              acc,
              skipImageUpscale,
              accessToken,
              signal: controller.signal,
              deadlineAt,
              onGenerationCommitted: onAttemptCommitted,
              diagnostics: attemptDiagnostics,
            });
          } catch (attemptErr) {
            if (attemptErr?.code === "NATIVE_QUOTA_EXHAUSTED" && attemptErr?.generationCommitted === false) {
              generationCommitted = false;
              attemptCommitted = false;
            } else if ((attemptCommitted || generationCommitted) && attemptErr && typeof attemptErr === "object") {
              generationCommitted = true;
              attemptErr.generationCommitted = true;
            }
            if (attemptErr && typeof attemptErr === "object" && !attemptErr.mediaDiagnostics) {
              attemptErr.mediaDiagnostics = attemptDiagnostics.snapshot();
            }
            throw attemptErr;
          }
        },
      );
      // If the runner already produced a complete result (e.g. optional cover timed out
      // right as the overall deadline elapsed), deliver it unless the client disconnected,
      // the server is shutting down, or an outer caller explicitly cancelled.
      if (controller.signal.aborted) {
        const reasonCode = controller.signal.reason?.code;
        if (
          reasonCode === "CLIENT_DISCONNECTED" ||
          reasonCode === "SERVER_SHUTDOWN" ||
          outerSignal?.aborted
        ) {
          const cancelErr = fault(reasonCode || "REQUEST_CANCELLED", reasonCode === "SERVER_SHUTDOWN" ? 503 : 499);
          if (generationCommitted) cancelErr.generationCommitted = true;
          throw cancelErr;
        }
      }
      mediaResult = output.result;
      return output.result;
    } catch (error) {
      if (error?.generationCommitted === true) {
        generationCommitted = true;
      }
      const diagSnapshot = error?.mediaDiagnostics || lastDiagnostics?.snapshot?.() || null;
      if (diagSnapshot && generationCommitted) {
        diagSnapshot.generationCommitted = true;
      }
      if (controller.signal.reason?.code === "NATIVE_TURN_TIMEOUT") {
        const genericCancelOrTimeout =
          !error?.code ||
          error.code === "REQUEST_CANCELLED" ||
          error.code === "NATIVE_IMAGE_UPLOAD_CANCELLED" ||
          error.code === "NATIVE_TRANSPORT_TIMEOUT" ||
          error.code === "NATIVE_TURN_TIMEOUT";
        if (genericCancelOrTimeout) {
          const timeoutErr = fault("NATIVE_TURN_TIMEOUT", 504);
          timeoutErr.publicMessage = error?.publicMessage || formatMediaTimeoutMessage(mediaLabel, diagSnapshot);
          if (diagSnapshot) timeoutErr.mediaDiagnostics = diagSnapshot;
          error = timeoutErr;
        }
      } else if (controller.signal.reason?.code === "SERVER_SHUTDOWN") {
        error = fault("SERVER_SHUTDOWN", 503);
      }
      if (generationCommitted && error && typeof error === "object") {
        error.generationCommitted = true;
      }
      status =
        Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
          ? error.status
          : 502;
      errorCode = errorPayload(error).error.code;
      capturedError = errorPayload(error).error;
      state.incTotalErrors();
      throw error;
    } finally {
      releaseTurnSlot();
      state.controllers.delete(controller);
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
      req.off("aborted", disconnect);
      res.off("close", disconnect);
      const finalDiag = lastDiagnostics?.snapshot?.() || null;
      if (finalDiag && generationCommitted) finalDiag.generationCommitted = true;
      const totalMs = Math.max(0, Date.now() - at);
      const reqPath = mcp ? "/mcp" : httpPath;
      const cancellationSource = controller.signal.aborted
        ? (controller.signal.reason?.code === "NATIVE_TURN_TIMEOUT"
            ? "request_deadline"
            : controller.signal.reason?.code === "SERVER_SHUTDOWN"
              ? "server_shutdown"
              : "client_disconnect")
        : null;
      state.requests.unshift({
        id,
        at,
        path: reqPath,
        model,
        accountId,
        status,
        durationMs: totalMs,
        errorCode,
        ...(cancellationSource ? { cancellationSource } : {}),
        providerAttempts,
        imageCount,
        ...(finalDiag ? { mediaDiagnostics: finalDiag } : {}),
      });
      state.requests.length = Math.min(200, state.requests.length);
      if (auditStore) try {
        let accountLabel = accountId || "";
        if (accountId) {
          const acct = accounts.list().find((a) => a.id === accountId);
          if (acct?.label) accountLabel = acct.label;
        }
        let resHeaders = null;
        try { resHeaders = res.getHeaders?.() ?? null; } catch {}
        const extracted = mediaResult && typeof extractAuditResult === "function"
          ? extractAuditResult(mediaResult)
          : null;
        auditStore.record({
          reqId: id,
          ts: at,
          clientIp: extractClientIp(req),
          method: req.method || "POST",
          path: reqPath,
          model,
          servedModel: mediaResult?.modelDisplayName || mediaResult?.model || "",
          stream: false,
          status,
          failed: status >= 400 || Boolean(errorCode),
          ttfbMs: totalMs,
          firstDataMs: totalMs,
          totalMs,
          attempts: providerAttempts,
          account: accountLabel,
          keyFp: owner || "",
          issue: errorCode || "",
          finishReason: status >= 400 ? "error" : "stop",
          userAgent: req.headers?.["user-agent"] || "",
          requestBody,
          reply: extracted?.reply || "",
          renderedPrompt,
          error: capturedError
            ? {
                ...capturedError,
                ...(generationCommitted ? { generationCommitted: true } : {}),
                ...(finalDiag ? { mediaDiagnostics: finalDiag } : {}),
              }
            : null,
          errorCode,
          params: {
            route: mediaLabel === "image" ? "images" : mediaLabel,
            ...(auditParams || {}),
            ...(mcpContext ? { mcp: mcpContext } : {}),
            routingModel,
            ...(mediaResult?.attribution ? { attribution: mediaResult.attribution } : {}),
            ...(extracted?.params || {}),
            ...(generationCommitted ? { generationCommitted: true } : {}),
            ...(cancellationSource ? { cancellationSource } : {}),
            ...(finalDiag ? { mediaDiagnostics: finalDiag } : {}),
            providerAttempts,
          },
          reqHeaders: req.headers,
          resHeaders,
          media: extracted?.media || null,
        });
      } catch { /* Audit persistence must never fail or disrupt requests. */ }
      state.inFlightTasks.delete(inFlightPromise);
      resolveInFlight();
    }
  }

  async function executeImageGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, mcpContext = null, signal: outerSignal = null, normalized: preNormalized = null, onEnterExecute = null } = {},
  ) {
    if (state.isClosing()) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
      : MAX_IMAGE_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeImageGenerationRequest(body, {
      maxPromptBytes,
      maxReferenceImages: effectiveImageGenMaxRefs(settings),
    });
    const qualityRouting = resolveImageQualityRouting(normalized.quality);
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      mcpContext,
      signal: outerSignal,
      onEnterExecute,
      httpPath: "/v1/images/generations",
      mediaLabel: "image",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      requireConfirmedHighResImageTier: qualityRouting.requireConfirmedHighResImageTier,
      preferTierOrder: qualityRouting.preferTierOrder,
      imageCount: normalized.images.length,
      requestBody: body ?? {
        prompt: normalized.prompt,
        model: normalized.model,
        ...(normalized.aspectRatio ? { aspect_ratio: normalized.aspectRatio } : {}),
        ...(normalized.images.length ? { reference_images: normalized.images.length } : {}),
      },
      renderedPrompt: normalized.effectivePrompt || normalized.prompt || "",
      auditParams: {
        quality: normalized.quality,
        qualityRouting: qualityRouting.routingLabel,
        ...(normalized.aspectRatio ? { aspectRatio: normalized.aspectRatio } : {}),
        referenceImageCount: normalized.images.length,
      },
      extractAuditResult: (result) => {
        const firstImg = result?.images?.[0] || null;
        return {
          reply: firstImg
            ? [
                `Generated image (${firstImg.width}x${firstImg.height}, ${firstImg.mimeType}, ${firstImg.data?.length ?? 0} bytes)`,
                result?.attribution || null,
              ].filter(Boolean).join(" | ")
            : "",
          params: firstImg
            ? {
                generatedImage: {
                  mimeType: firstImg.mimeType,
                  width: firstImg.width,
                  height: firstImg.height,
                  bytes: firstImg.data?.length ?? 0,
                  ...(firstImg.downloadSource ? { downloadSource: firstImg.downloadSource } : {}),
                },
              }
            : {},
          media: firstImg?.data ? { data: firstImg.data, mimeType: firstImg.mimeType } : null,
        };
      },
      runAccount: ({ acc, skipImageUpscale, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) =>
        runNativeImageGeneration(accessToken, skipImageUpscale ? { ...normalized, quality: 'standard' } : normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          accountId: acc,
          blobCache: provider.blobCache ?? null,
          clientInstanceId: accounts.getClientInstanceId?.(acc) ?? null,
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          ...(uploadImages ? { uploadImages } : {}),
          openTurn,
          downloadImage: downloadGeneratedImage,
          onGenerationCommitted,
          diagnostics,
        }),
    });
  }

  async function executeMusicGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, mcpContext = null, signal: outerSignal = null, normalized: preNormalized = null, maxBytes, onEnterExecute = null } = {},
  ) {
    if (state.isClosing()) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
      : MAX_MUSIC_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeMusicGenerationRequest(body, { maxPromptBytes });
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      mcpContext,
      signal: outerSignal,
      onEnterExecute,
      httpPath: "/v1/music/generations",
      mediaLabel: "music",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      preferTierOrder: "lowest_first",
      imageCount: 0,
      requestBody: body ?? {
        prompt: normalized.prompt,
        model: normalized.model,
        ...(normalized.format ? { format: normalized.format } : {}),
      },
      renderedPrompt: normalized.effectivePrompt || normalized.prompt || "",
      auditParams: {
        ...(normalized.format ? { requestedFormat: normalized.format } : {}),
      },
      extractAuditResult: (result) => {
        const first = result?.tracks?.[0] || null;
        const durSec = first?.durationMs ? `${(first.durationMs / 1000).toFixed(1)}s` : null;
        return {
          reply: first
            ? [
                `Generated music track (${first.filename}, ${first.mimeType}, ${first.data?.length ?? 0} bytes${durSec ? `, ${durSec}` : ""})`,
                result?.attribution || null,
              ].filter(Boolean).join(" | ")
            : "",
          params: first
            ? {
                generatedMusic: {
                  format: first.format,
                  mimeType: first.mimeType,
                  filename: first.filename,
                  bytes: first.data?.length ?? 0,
                  ...(first.durationMs ? { durationMs: first.durationMs } : {}),
                  ...(first.cover ? { hasCover: true, coverWidth: first.cover.width, coverHeight: first.cover.height, coverMimeType: first.cover.mimeType } : {}),
                },
              }
            : {},
          media: first?.data ? { data: first.data, mimeType: first.mimeType } : null,
        };
      },
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) =>
        runNativeMusicGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          clientInstanceId: accounts.getClientInstanceId?.(acc) ?? null,
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          openTurn,
          downloadMusic: downloadGeneratedMusic,
          downloadCover: downloadGeneratedImage,
          onGenerationCommitted,
          diagnostics,
        }),
    });
  }

  async function executeVideoGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, mcpContext = null, signal: outerSignal = null, normalized: preNormalized = null, maxBytes, onEnterExecute = null } = {},
  ) {
    if (state.isClosing()) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
      : MAX_VIDEO_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeVideoGenerationRequest(body, {
      maxPromptBytes,
      maxReferenceImages: effectiveVideoGenMaxRefs(settings),
      maxTotalAttachments: effectiveMaxImages(settings),
    });
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      mcpContext,
      signal: outerSignal,
      onEnterExecute,
      httpPath: "/v1/videos/generations",
      mediaLabel: "video",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      excludeConfirmedFree: true,
      preferTierOrder: "lowest_first",
      imageCount: normalized.images.length + (normalized.videos?.length ?? 0),
      requestBody: body ?? {
        prompt: normalized.prompt,
        model: normalized.model,
        ...(normalized.format ? { format: normalized.format } : {}),
        ...(normalized.aspectRatio ? { aspect_ratio: normalized.aspectRatio } : {}),
        ...(normalized.images.length ? { reference_images: normalized.images.length } : {}),
        ...(normalized.videos?.length ? { reference_videos: normalized.videos.length } : {}),
      },
      renderedPrompt: normalized.effectivePrompt || normalized.prompt || "",
      auditParams: {
        ...(normalized.format ? { requestedFormat: normalized.format } : {}),
        ...(normalized.aspectRatio ? { aspectRatio: normalized.aspectRatio } : {}),
        referenceImageCount: normalized.images.length,
        referenceVideoCount: normalized.videos?.length ?? 0,
      },
      extractAuditResult: (result) => {
        const first = result?.videos?.[0] || null;
        const durSec = first?.durationMs ? `${(first.durationMs / 1000).toFixed(1)}s` : null;
        const dims = first?.width && first?.height ? `${first.width}x${first.height}` : null;
        return {
          reply: first
            ? [
                `Generated video (${first.filename}, ${first.mimeType}, ${first.data?.length ?? 0} bytes${dims ? `, ${dims}` : ""}${durSec ? `, ${durSec}` : ""})`,
                result?.attribution || null,
              ].filter(Boolean).join(" | ")
            : "",
          params: first
            ? {
                generatedVideo: {
                  format: first.format,
                  mimeType: first.mimeType,
                  filename: first.filename,
                  bytes: first.data?.length ?? 0,
                  ...(first.aspectRatio ? { aspectRatio: first.aspectRatio } : {}),
                  ...(first.width ? { width: first.width } : {}),
                  ...(first.height ? { height: first.height } : {}),
                  ...(first.durationMs ? { durationMs: first.durationMs } : {}),
                  ...(result.conversationCleanedUp !== null && result.conversationCleanedUp !== undefined
                    ? { conversationCleanedUp: result.conversationCleanedUp }
                    : {}),
                },
              }
            : {},
          media: first?.data ? { data: first.data, mimeType: first.mimeType } : null,
        };
      },
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) => {
        diagnostics?.setPhase?.("generating");
        return runNativeVideoGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          clientInstanceId: accounts.getClientInstanceId?.(acc) ?? null,
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          ...(uploadImages ? { uploadImages } : {}),
          openTurn,
          pollTurn: pollVideoTurn,
          downloadVideo: downloadGeneratedVideo,
          downloadThumbnail: downloadGeneratedImage,
          deleteConversation: effectiveDeleteConversation,
          onGenerationCommitted,
        });
      },
    });
  }

  return { executeImageGeneration, executeMusicGeneration, executeVideoGeneration };
}
