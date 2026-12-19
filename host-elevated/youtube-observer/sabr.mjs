import { createHash } from "node:crypto";

const REQUEST_KEY = "O43z0dpjhgX20SCx4KAo";
const DIAGNOSTIC_LIMIT = 64;
const GOP_CACHE_LIMIT = 24;

const innertubeByCredential = new Map();
let poMinterPromise;
let nsigShimInstalled = false;
let domReady = false;
const playbackByVideo = new Map();
const diagnosticRing = [];

function youtubeCookie(options = {}) {
  const explicit = options.youtubeCookie ?? options.secrets?.YOUTUBE_COOKIE ?? options.secrets?.YOUTUBE_COOKIES;
  if (explicit != null) return String(explicit).trim();
  return String(process.env.YOUTUBE_COOKIE || process.env.YOUTUBE_COOKIES || "").trim();
}

function credentialKey(options = {}) {
  const cookie = youtubeCookie(options);
  return cookie ? createHash("sha256").update(cookie).digest("hex").slice(0, 16) : "anonymous";
}

function playbackKey(videoId, options = {}) {
  return String(videoId) + ":" + credentialKey(options);
}

function rememberDiagnostic(entry) {
  diagnosticRing.push({ at: new Date().toISOString(), ...entry });
  if (diagnosticRing.length > DIAGNOSTIC_LIMIT) diagnosticRing.splice(0, diagnosticRing.length - DIAGNOSTIC_LIMIT);
}

export function sabrDiagnostics({ clear = false } = {}) {
  const out = diagnosticRing.map((entry) => ({ ...entry }));
  if (clear) diagnosticRing.length = 0;
  return out;
}

export function forgetSabrPlayback(videoId) {
  const dispose = (session) => {
    try {
      session?.transport?.adapter?.dispose?.();
    } catch {}
  };
  if (videoId) {
    for (const [key, session] of playbackByVideo) {
      if (session?.videoId !== videoId) continue;
      dispose(session);
      playbackByVideo.delete(key);
    }
    return;
  }
  for (const session of playbackByVideo.values()) dispose(session);
  playbackByVideo.clear();
}

function asUint8Array(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function concatBytes(parts) {
  const chunks = parts.map(asUint8Array).filter((part) => part?.byteLength);
  const total = chunks.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function normalizeHeader(header) {
  if (!header) return null;
  const durationMs = Number(header.durationMs || 0) || (() => {
    const ticks = Number(header.timeRange?.durationTicks || 0);
    const scale = Number(header.timeRange?.timescale || 0);
    return ticks && scale ? Math.ceil((ticks / scale) * 1000) : 0;
  })();
  return {
    itag: Number(header.itag || header.formatId?.itag || 0),
    isInit: !!header.isInitSeg,
    startMs: Number(header.startMs || 0),
    durationMs,
    sequenceNumber: Number(header.sequenceNumber || 0),
    contentLength: Number(header.contentLength || 0),
  };
}

export function gopCoversTimeMs(header, timeMs) {
  const h = normalizeHeader(header);
  const target = Math.max(0, Math.round(Number(timeMs) || 0));
  if (!h || h.isInit || !h.durationMs || h.durationMs > 10000) return false;
  return h.startMs <= target && target <= h.startMs + h.durationMs && target - h.startMs <= 8000;
}

export function pickSabrVideoFormat(formats, videoQuality = "720p", opts = {}) {
  const videos = (formats || []).filter((format) => String(format.mimeType || "").includes("video"));
  if (opts.itag) {
    const exact = videos.find((format) => Number(format.itag) === Number(opts.itag));
    if (exact) return exact;
  }
  const want = String(videoQuality || "720p").toLowerCase();
  const height = Number.parseInt(want, 10) || 720;
  const labeled = videos.filter((format) => String(format.qualityLabel || "").toLowerCase() === want);
  const heightMatched = videos.filter((format) => Number(format.height || 0) === height);
  const pool = labeled.length ? labeled : heightMatched.length ? heightMatched : videos;
  const score = (format) => {
    const mime = String(format.mimeType || "").toLowerCase();
    if (opts.preferAvc) {
      if (mime.includes("mp4") && mime.includes("avc")) return 100;
      if (mime.includes("mp4")) return 70;
      return 40;
    }
    if (mime.includes("mp4") && (mime.includes("av01") || mime.includes("av1"))) return 100;
    if (mime.includes("mp4") && mime.includes("avc")) return 90;
    if (mime.includes("webm") && (mime.includes("vp9") || mime.includes("vp09"))) return 80;
    if (mime.includes("mp4")) return 70;
    return 40;
  };
  return [...pool].sort((a, b) => score(b) - score(a) || Number(b.bitrate || 0) - Number(a.bitrate || 0))[0] || null;
}

export function pickSabrAudioFormat(formats) {
  const audio = (formats || []).filter((format) => String(format.mimeType || "").includes("audio"));
  const original = audio.filter((format) => format.isOriginal !== false && !format.isDrc);
  const pool = original.length ? original : audio;
  return [...pool].sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0] || null;
}

async function ensureDomGlobals() {
  if (domReady) return;
  const { USER_AGENT } = await import("bgutils-js/utils");
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(" ", {
    url: "https://www.youtube.com/",
    referrer: "https://www.youtube.com/",
    userAgent: USER_AGENT,
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    origin: dom.window.origin,
  });
  if (!Reflect.has(globalThis, "navigator")) {
    Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator });
  }
  domReady = true;
}

async function installNsigShim() {
  if (nsigShimInstalled) return;
  const { Platform } = await import("youtubei.js");
  Platform.shim.eval = async (data) => new Function(data.output)();
  nsigShimInstalled = true;
}

async function loadBotGuardVm(interpreterJavascript) {
  if (!interpreterJavascript) throw new Error("Could not load BotGuard VM.");
  new Function(interpreterJavascript)();
}

async function requestIntegrityToken(botguardResponse, useYouTubeAPI) {
  const { buildURL, getHeaders } = await import("bgutils-js/utils");
  const integrityRes = await fetch(buildURL("GenerateIT", useYouTubeAPI), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify([REQUEST_KEY, botguardResponse]),
  });
  const integrityJson = await integrityRes.json();
  return { integrityRes, integrityJson };
}

async function createPoMinter() {
  await ensureDomGlobals();
  const { BotGuardClient, getChallenge } = await import("bgutils-js/botguard");
  const { WebPoMinter } = await import("bgutils-js/webpo");
  const challenge = await getChallenge({ requestKey: REQUEST_KEY, fetchFunction: fetch, useYouTubeAPI: false });
  if (!challenge?.program) throw new Error("BotGuard challenge was empty.");
  const wrapped = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (wrapped) {
    await loadBotGuardVm(wrapped);
  } else {
    const raw = challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
    if (!raw) throw new Error("BotGuard interpreter JavaScript was empty.");
    const href = raw.startsWith("http") ? raw : "https:" + raw;
    await loadBotGuardVm(await (await fetch(href)).text());
  }
  const botguard = await BotGuardClient.create({
    program: challenge.program,
    globalName: challenge.globalName,
    globalObject: globalThis,
  });
  const webPoSignalOutput = [];
  const botguardResponse = await botguard.snapshot({ webPoSignalOutput });
  let { integrityRes, integrityJson } = await requestIntegrityToken(botguardResponse, false);
  if (typeof integrityJson?.[0] !== "string") {
    const retry = await requestIntegrityToken(botguardResponse, true);
    integrityRes = retry.integrityRes;
    integrityJson = retry.integrityJson;
  }
  if (typeof integrityJson?.[0] !== "string") {
    throw new Error("Could not get BotGuard integrity token (http " + integrityRes.status + "): " + JSON.stringify(integrityJson).slice(0, 300));
  }
  return WebPoMinter.create({ integrityToken: integrityJson[0] }, webPoSignalOutput);
}

async function getPoMinter() {
  if (!poMinterPromise) poMinterPromise = createPoMinter();
  try {
    return await poMinterPromise;
  } catch (error) {
    poMinterPromise = null;
    throw error;
  }
}

async function getInnertube(options = {}) {
  const key = credentialKey(options);
  const existing = innertubeByCredential.get(key);
  if (existing) return existing;
  const promise = (async () => {
    await installNsigShim();
    const { Innertube, UniversalCache } = await import("youtubei.js");
    const cookie = youtubeCookie(options) || undefined;
    return Innertube.create({
      cache: new UniversalCache(!cookie),
      cookie,
      retrieve_player: true,
    });
  })();
  innertubeByCredential.set(key, promise);
  try {
    return await promise;
  } catch (error) {
    innertubeByCredential.delete(key);
    throw error;
  }
}

export function wrapWebPlayer(json, { signedUrl = false } = {}) {
  const streaming = json?.streamingData || {};
  const ustreamer = json?.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig;
  return {
    __signedWebUrl: !!signedUrl,
    playability_status: {
      status: json?.playabilityStatus?.status || "",
      reason: json?.playabilityStatus?.reason || "",
    },
    streaming_data: {
      server_abr_streaming_url: streaming.serverAbrStreamingUrl,
      adaptive_formats: streaming.adaptiveFormats || [],
    },
    player_config: {
      media_common_config: {
        media_ustreamer_request_config: { video_playback_ustreamer_config: ustreamer },
      },
    },
    basic_info: {
      duration: Number(json?.videoDetails?.lengthSeconds || 0),
      title: json?.videoDetails?.title || "",
    },
  };
}

async function fetchWebSignedPlayer(videoId, webPlayerFetcher) {
  if (typeof webPlayerFetcher !== "function") return null;
  const web = await webPlayerFetcher(videoId);
  if (web?.json?.playabilityStatus?.status !== "OK") return null;
  return wrapWebPlayer(web.json, { signedUrl: true });
}

async function makePlayerRequest(innertube, videoId, reloadPlaybackContext) {
  if (!reloadPlaybackContext) return innertube.getBasicInfo(videoId);
  const { YTNodes } = await import("youtubei.js");
  const watchEndpoint = new YTNodes.NavigationEndpoint({ watchEndpoint: { videoId } });
  const extraArgs = {
    playbackContext: {
      adPlaybackContext: { pyv: true },
      contentPlaybackContext: {
        vis: 0,
        splay: false,
        lactMilliseconds: "-1",
        signatureTimestamp: innertube.session.player?.signature_timestamp,
      },
      reloadPlaybackContext,
    },
    contentCheckOk: true,
    racyCheckOk: true,
  };
  if (innertube.session.po_token) extraArgs.serviceIntegrityDimensions = { poToken: innertube.session.po_token };
  return watchEndpoint.call(innertube.actions, { ...extraArgs, parse: true });
}

async function loadPlayerResponse(innertube, videoId, reloadPlaybackContext, webPlayerFetcher) {
  const parsed = await makePlayerRequest(innertube, videoId, reloadPlaybackContext);
  const status = parsed.playability_status?.status || "";
  if (!status || status === "OK") return parsed;
  const web = await fetchWebSignedPlayer(videoId, webPlayerFetcher);
  if (web) return web;
  throw new Error("SABR player " + status + ": " + (parsed.playability_status?.reason || "player failed"));
}

async function applyPlayerResponse(session, playerResponse) {
  const { buildSabrFormat } = await import("googlevideo/utils");
  const rawUrl = playerResponse.streaming_data?.server_abr_streaming_url;
  const signedUrl = !!playerResponse.__signedWebUrl;
  const serverAbrStreamingUrl = signedUrl ? rawUrl : await session.innertube.session.player?.decipher(rawUrl);
  const videoPlaybackUstreamerConfig = playerResponse.player_config?.media_common_config?.media_ustreamer_request_config?.video_playback_ustreamer_config;
  if (!serverAbrStreamingUrl) throw new Error("Player response has no server ABR streaming URL.");
  if (!videoPlaybackUstreamerConfig) throw new Error("Player response has no ustreamer config.");
  const sabrFormats = (playerResponse.streaming_data?.adaptive_formats || []).map((format) => buildSabrFormat(format));
  if (!sabrFormats.length) throw new Error("Player response has no SABR adaptive formats.");
  session.playerResponse = playerResponse;
  session.serverAbrStreamingUrl = serverAbrStreamingUrl;
  session.videoPlaybackUstreamerConfig = videoPlaybackUstreamerConfig;
  session.sabrFormats = sabrFormats;
  session.skipPoToken = signedUrl;
  session.title = playerResponse.basic_info?.title || session.title || "";
  const duration = Number(playerResponse.basic_info?.duration || playerResponse.video_details?.duration || 0);
  if (duration > 0) {
    session.durationSeconds = duration;
    session.durationMs = Math.round(duration * 1000);
  }
}

async function prepareSabrPlayback(videoId, opts = {}) {
  const key = playbackKey(videoId, opts);
  const cached = playbackByVideo.get(key);
  if (cached) return cached;
  const started = Date.now();
  const { Constants } = await import("youtubei.js");
  const innertube = await getInnertube(opts);
  let poToken = "";
  let playerResponse;
  if (opts.playerJson) {
    playerResponse = wrapWebPlayer(opts.playerJson, { signedUrl: true });
  } else {
    const minter = await getPoMinter();
    const visitor = innertube.session.context.client.visitorData;
    if (visitor) innertube.session.po_token = await minter.mintAsWebsafeString(visitor);
    poToken = await minter.mintAsWebsafeString(videoId);
    playerResponse = await loadPlayerResponse(innertube, videoId, undefined, opts.webPlayerFetcher);
  }
  const clientName = innertube.session.context.client.clientName;
  const session = {
    videoId,
    innertube,
    poToken,
    youtubeCookie: youtubeCookie(opts),
    webPlayerFetcher: opts.webPlayerFetcher,
    clientInfo: {
      clientName: Number(Constants.CLIENT_NAME_IDS[clientName] || Constants.CLIENT_NAME_IDS.WEB),
      clientVersion: innertube.session.context.client.clientVersion,
    },
    title: "",
    durationSeconds: 0,
    durationMs: undefined,
    transport: null,
    initCache: new Map(),
    gopCache: [],
    bootstrapMs: 0,
  };
  await applyPlayerResponse(session, playerResponse);
  session.bootstrapMs = Date.now() - started;
  playbackByVideo.set(key, session);
  return session;
}

export class HeadlessSparsePlayerAdapter {
  constructor() {
    this.targetSeconds = 0;
    this.videoFormat = null;
    this.audioFormat = null;
    this.requestInterceptor = null;
    this.responseInterceptor = null;
    this.requestMetadataManager = null;
    this.cacheManager = null;
  }

  initialize(_player, requestMetadataManager, cacheManager) {
    this.requestMetadataManager = requestMetadataManager;
    this.cacheManager = cacheManager;
  }

  setSelection(targetSeconds, videoFormat, audioFormat) {
    this.targetSeconds = Math.max(0, Number(targetSeconds) || 0);
    this.videoFormat = videoFormat || null;
    this.audioFormat = audioFormat || null;
  }

  getPlayerTime() {
    return this.targetSeconds;
  }

  getPlaybackRate() {
    return 1;
  }

  getBandwidthEstimate() {
    return 25_000_000;
  }

  getActiveTrackFormats(activeFormat) {
    if (activeFormat?.width || activeFormat?.height) {
      return { videoFormat: activeFormat, audioFormat: this.audioFormat || undefined };
    }
    return { audioFormat: activeFormat, videoFormat: this.videoFormat || undefined };
  }

  registerRequestInterceptor(interceptor) {
    this.requestInterceptor = interceptor;
  }

  registerResponseInterceptor(interceptor) {
    this.responseInterceptor = interceptor;
  }

  dispose() {
    this.requestInterceptor = null;
    this.responseInterceptor = null;
  }
}

async function ensureTransport(session) {
  if (session.transport) return session.transport;
  const { SabrStreamingAdapter, SabrUmpProcessor } = await import("googlevideo/sabr-streaming-adapter");
  const { FormatKeyUtils } = await import("googlevideo/utils");
  const player = new HeadlessSparsePlayerAdapter();
  const adapter = new SabrStreamingAdapter({
    playerAdapter: player,
    clientInfo: session.clientInfo,
    enableCaching: true,
    maxCacheSizeMB: 3,
    maxCacheAgeSeconds: 300,
  });
  adapter.setStreamingURL(session.serverAbrStreamingUrl);
  adapter.setUstreamerConfig(session.videoPlaybackUstreamerConfig);
  adapter.setServerAbrFormats(session.sabrFormats);
  if (!session.skipPoToken && session.poToken) adapter.onMintPoToken(async () => session.poToken);
  adapter.onReloadPlayerResponse(async (reloadPlaybackContext) => {
    const reloaded = await loadPlayerResponse(session.innertube, session.videoId, reloadPlaybackContext, session.webPlayerFetcher);
    await applyPlayerResponse(session, reloaded);
    adapter.setStreamingURL(session.serverAbrStreamingUrl);
    adapter.setUstreamerConfig(session.videoPlaybackUstreamerConfig);
    adapter.setServerAbrFormats(session.sabrFormats);
  });
  adapter.attach(null);
  session.transport = { adapter, player, SabrUmpProcessor, FormatKeyUtils };
  return session.transport;
}

function responseHeaders(response) {
  const out = {};
  for (const [key, value] of response.headers.entries()) out[key] = value;
  return out;
}

async function performPhysicalRequest(session, request, segment, trace) {
  const transport = await ensureTransport(session);
  const metadata = transport.player.requestMetadataManager?.getRequestMetadata(request.url, false);
  if (!metadata) throw new Error("googlevideo request metadata was not registered.");
  const started = Date.now();
  const response = await fetch(request.url, {
    method: request.method || "POST",
    headers: request.headers || {},
    body: request.body || undefined,
    signal: AbortSignal.timeout(20000),
  });
  const httpMs = Date.now() - started;
  if (!response.ok) throw new Error("SABR HTTP " + response.status + " " + response.statusText);
  const contentType = String(response.headers.get("content-type") || "");
  if (!contentType.includes("application/vnd.yt-ump")) throw new Error("Unexpected SABR content type: " + contentType);

  const processor = new transport.SabrUmpProcessor(metadata, transport.player.cacheManager);
  const reader = response.body.getReader();
  let bytesRead = 0;
  let result;
  const bodyStarted = Date.now();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value?.byteLength || 0;
      const next = await processor.processChunk(value);
      if (next?.done) {
        result = next;
        break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }
  const info = metadata.streamInfo || {};
  const record = {
    targetSeconds: segment.getStartTime(),
    init: segment.isInit(),
    httpMs,
    bodyMs: Date.now() - bodyStarted,
    bytesRead,
    dataBytes: asUint8Array(result?.data)?.byteLength || 0,
    media: normalizeHeader(info.mediaHeader),
    backoffMs: Number(info.nextRequestPolicy?.backoffTimeMs || 0),
    protectionStatus: Number(info.streamProtectionStatus?.status || 0),
    contextType: info.sabrContextUpdate?.type,
    reload: !!info.reloadPlaybackContext,
    redirect: !!info.redirect?.url,
  };
  trace.push(record);

  const playerResponse = {
    url: request.url,
    method: request.method || "POST",
    headers: responseHeaders(response),
    data: asUint8Array(result?.data) || undefined,
    makeRequest: async (url, headers = {}) => {
      const follow = await performLogicalRequest(session, {
        logicalUrl: url,
        headers,
        segment,
        trace,
      });
      const { makeRequest: _makeRequest, ...plain } = follow;
      return plain;
    },
  };
  return (await transport.player.responseInterceptor?.(playerResponse)) || playerResponse;
}

async function performLogicalRequest(session, { logicalUrl, headers = {}, segment, trace }) {
  const transport = await ensureTransport(session);
  const request = {
    url: logicalUrl,
    method: "GET",
    headers: { ...headers },
    segment,
    body: null,
  };
  const transformed = await transport.player.requestInterceptor?.(request);
  if (!transformed) throw new Error("googlevideo request interceptor returned no request.");
  return performPhysicalRequest(session, transformed, segment, trace);
}

async function requestTrackSegment(session, activeFormat, videoFormat, audioFormat, targetSeconds, { init = false } = {}) {
  const transport = await ensureTransport(session);
  transport.player.setSelection(targetSeconds, videoFormat, audioFormat);
  const formatKey = transport.FormatKeyUtils.fromFormat(activeFormat);
  if (!formatKey) throw new Error("Could not create googlevideo format key.");
  const trace = [];
  const segment = {
    getStartTime: () => Math.max(0, Number(targetSeconds) || 0),
    isInit: () => !!init,
  };
  const response = await performLogicalRequest(session, {
    logicalUrl: "sabr://video?key=" + encodeURIComponent(formatKey),
    segment,
    trace,
  });
  return { data: asUint8Array(response.data), trace };
}

async function requestVideoSegment(session, videoFormat, audioFormat, targetSeconds, { init = false } = {}) {
  return requestTrackSegment(session, videoFormat, videoFormat, audioFormat, targetSeconds, { init });
}

async function requestAudioSegment(session, videoFormat, audioFormat, targetSeconds, { init = false } = {}) {
  return requestTrackSegment(session, audioFormat, videoFormat, audioFormat, targetSeconds, { init });
}

function cacheKey(format) {
  return String(format?.itag || "") + ":" + String(format?.xtags || "");
}

async function ensureInitSegment(session, videoFormat, audioFormat) {
  const key = cacheKey(videoFormat);
  const cached = session.initCache.get(key);
  if (cached) return { bytes: cached, ms: 0, trace: [], cacheHit: true };
  const started = Date.now();
  const result = await requestVideoSegment(session, videoFormat, audioFormat, 0, { init: true });
  if (!result.data?.byteLength) throw new Error("SABR init request returned no video initialization bytes.");
  session.initCache.set(key, result.data);
  return { bytes: result.data, ms: Date.now() - started, trace: result.trace, cacheHit: false };
}

async function ensureAudioInitSegment(session, videoFormat, audioFormat) {
  const key = "audio:" + cacheKey(audioFormat);
  const cached = session.initCache.get(key);
  if (cached) return { bytes: cached, ms: 0, trace: [], cacheHit: true };
  const started = Date.now();
  const result = await requestAudioSegment(session, videoFormat, audioFormat, 0, { init: true });
  if (!result.data?.byteLength) throw new Error("SABR init request returned no audio initialization bytes.");
  session.initCache.set(key, result.data);
  return { bytes: result.data, ms: Date.now() - started, trace: result.trace, cacheHit: false };
}

function cachedGop(session, videoFormat, targetMs) {
  const key = cacheKey(videoFormat);
  return session.gopCache.find((entry) => entry.key === key && gopCoversTimeMs(entry.header, targetMs)) || null;
}

function rememberGop(session, videoFormat, header, bytes, fullBytes) {
  const key = cacheKey(videoFormat);
  const normalized = normalizeHeader(header);
  if (!normalized || normalized.isInit) return;
  const duplicate = session.gopCache.findIndex((entry) => entry.key === key && entry.header.sequenceNumber === normalized.sequenceNumber);
  if (duplicate >= 0) session.gopCache.splice(duplicate, 1);
  session.gopCache.push({ key, header: normalized, mediaBytes: bytes, bytes: fullBytes });
  if (session.gopCache.length > GOP_CACHE_LIMIT) session.gopCache.splice(0, session.gopCache.length - GOP_CACHE_LIMIT);
}

function summarizeTrace(trace) {
  return {
    networkRequests: trace.length,
    bytesRead: trace.reduce((sum, row) => sum + Number(row.bytesRead || 0), 0),
    backoffMs: trace.reduce((sum, row) => sum + Number(row.backoffMs || 0), 0),
    httpMs: trace.reduce((sum, row) => sum + Number(row.httpMs || 0), 0),
    bodyMs: trace.reduce((sum, row) => sum + Number(row.bodyMs || 0), 0),
  };
}

export async function fetchSabrVideoGops(videoId, timesSec, opts = {}) {
  const wanted = [...new Set((timesSec || []).map(Number).filter((t) => Number.isFinite(t) && t >= 0))].sort((a, b) => a - b);
  if (!wanted.length) throw new Error("At least one non-negative timestamp is required.");
  const callStarted = Date.now();
  const hadSession = playbackByVideo.has(playbackKey(videoId, opts));
  let session;
  try {
    session = await prepareSabrPlayback(videoId, opts);
  } catch (error) {
    rememberDiagnostic({
      type: "sabr-failure",
      stage: "bootstrap",
      videoId,
      times: wanted,
      wallMs: Date.now() - callStarted,
      error: String(error?.message || error),
    });
    throw error;
  }

  const videoQuality = String(opts.videoQuality || "720p");
  const videoFormat = pickSabrVideoFormat(session.sabrFormats, videoQuality, opts);
  const audioFormat = pickSabrAudioFormat(session.sabrFormats);
  if (!videoFormat) throw new Error("No suitable SABR video format found.");
  if (!audioFormat) throw new Error("No suitable SABR audio format found for session state.");

  let init;
  try {
    init = await ensureInitSegment(session, videoFormat, audioFormat);
  } catch (error) {
    rememberDiagnostic({
      type: "sabr-failure",
      stage: "init",
      videoId,
      times: wanted,
      wallMs: Date.now() - callStarted,
      bootstrapMs: hadSession ? 0 : session.bootstrapMs,
      error: String(error?.message || error),
    });
    throw error;
  }

  const gops = [];
  const targetMetrics = [];
  try {
    for (const target of wanted) {
      const targetMs = Math.round(target * 1000);
      const hit = cachedGop(session, videoFormat, targetMs);
      if (hit) {
        gops.push({
          times: [target],
          bytes: hit.bytes,
          itag: Number(videoFormat.itag),
          mimeType: videoFormat.mimeType || "",
          width: videoFormat.width,
          height: videoFormat.height,
          qualityLabel: videoFormat.qualityLabel || videoQuality,
          startMs: hit.header.startMs,
          durationMs: hit.header.durationMs,
          mediaBytes: hit.mediaBytes.byteLength,
          title: session.title,
          durationSeconds: session.durationSeconds,
          sabr: { cacheHit: true, wallMs: 0, networkRequests: 0, bytesRead: 0, backoffMs: 0 },
        });
        targetMetrics.push({ target, cacheHit: true, wallMs: 0, networkRequests: 0, bytesRead: 0 });
        continue;
      }

      const started = Date.now();
      const result = await requestVideoSegment(session, videoFormat, audioFormat, target, { init: false });
      const wallMs = Date.now() - started;
      const finalMedia = [...result.trace].reverse().find((row) => row.media && !row.media.isInit && row.dataBytes > 0)?.media;
      if (!result.data?.byteLength || !finalMedia) throw new Error("SABR request returned no complete target video segment.");
      if (!gopCoversTimeMs(finalMedia, targetMs)) {
        throw new Error("SABR returned a segment that does not cover target " + target + "s (" + finalMedia.startMs + "+" + finalMedia.durationMs + "ms).");
      }
      const fullBytes = concatBytes([init.bytes, result.data]);
      rememberGop(session, videoFormat, finalMedia, result.data, fullBytes);
      const summary = summarizeTrace(result.trace);
      const sabr = { cacheHit: false, wallMs, ...summary };
      if (opts.debug) sabr.trace = result.trace.map((row) => ({ ...row }));
      gops.push({
        times: [target],
        bytes: fullBytes,
        itag: Number(videoFormat.itag),
        mimeType: videoFormat.mimeType || "",
        width: videoFormat.width,
        height: videoFormat.height,
        qualityLabel: videoFormat.qualityLabel || videoQuality,
        startMs: finalMedia.startMs,
        durationMs: finalMedia.durationMs,
        mediaBytes: result.data.byteLength,
        title: session.title,
        durationSeconds: session.durationSeconds,
        sabr,
      });
      targetMetrics.push({ target, cacheHit: false, wallMs, ...summary });
    }
  } catch (error) {
    rememberDiagnostic({
      type: "sabr-failure",
      stage: "target",
      videoId,
      times: wanted,
      wallMs: Date.now() - callStarted,
      bootstrapMs: hadSession ? 0 : session.bootstrapMs,
      initMs: init.ms,
      initTrace: init.trace,
      targets: targetMetrics,
      error: String(error?.message || error),
    });
    throw error;
  }

  const wallMs = Date.now() - callStarted;
  const initSummary = summarizeTrace(init.trace);
  const anomaly = !hadSession && session.bootstrapMs >= 2500 || initSummary.backoffMs > 0 || wallMs >= 2500 || targetMetrics.some((row) => row.wallMs >= 2500 || row.networkRequests > 1);
  if (anomaly || opts.debug) {
    rememberDiagnostic({
      type: "sabr-call",
      videoId,
      times: wanted,
      quality: videoQuality,
      itag: Number(videoFormat.itag),
      wallMs,
      bootstrapMs: hadSession ? 0 : session.bootstrapMs,
      initMs: init.ms,
      init: { ...initSummary, cacheHit: init.cacheHit },
      targets: targetMetrics,
    });
  }
  return gops;
}

export async function collectSabrAudioSegments(startMs, endMs, readSegment) {
  const segments = [];
  const mediaParts = [];
  let cursorMs = Math.round(startMs);
  let coveredUntilMs = -Infinity;
  while (coveredUntilMs < endMs) {
    if (segments.length >= 128) throw new Error("SABR audio window exceeded segment request guard.");
    const { segment, data } = await readSegment(cursorMs);
    const segmentEndMs = segment.startMs + segment.durationMs;
    if (segmentEndMs <= coveredUntilMs) {
      throw new Error("SABR audio segments stopped advancing before the requested end.");
    }
    mediaParts.push(data);
    segments.push({ ...segment, bytes: data.byteLength });
    coveredUntilMs = segmentEndMs;
    // A boundary request can return the preceding segment. Seek just past
    // its end so that a rounded timestamp never skips the next segment.
    cursorMs = Math.max(cursorMs, coveredUntilMs) + 1;
  }
  return { segments, mediaParts };
}

export async function fetchSabrAudioWindow(videoId, startSeconds, endSeconds, opts = {}) {
  const start = Math.max(0, Number(startSeconds) || 0);
  const requestedEnd = Number(endSeconds);
  if (!Number.isFinite(requestedEnd) || requestedEnd <= start) throw new Error("endSeconds must be greater than startSeconds.");
  const callStarted = Date.now();
  const hadSession = playbackByVideo.has(playbackKey(videoId, opts));
  let session;
  try {
    session = await prepareSabrPlayback(videoId, opts);
  } catch (error) {
    rememberDiagnostic({
      type: "sabr-audio-failure",
      stage: "bootstrap",
      videoId,
      range: { startSeconds: start, endSeconds: requestedEnd },
      wallMs: Date.now() - callStarted,
      error: String(error?.message || error),
    });
    throw error;
  }

  const durationSeconds = Number(session.durationSeconds || 0);
  if (durationSeconds > 0 && start >= durationSeconds) throw new Error("startSeconds exceeds video duration " + durationSeconds);
  const end = durationSeconds > 0 ? Math.min(requestedEnd, durationSeconds) : requestedEnd;

  const audioFormat = pickSabrAudioFormat(session.sabrFormats);
  const videoFormat = pickSabrVideoFormat(session.sabrFormats, String(opts.videoQuality || "360p"), opts);
  if (!audioFormat) throw new Error("No suitable SABR audio format found for session state.");
  if (!videoFormat) throw new Error("No suitable SABR companion video format found for session state.");

  let init;
  try {
    init = await ensureAudioInitSegment(session, videoFormat, audioFormat);
  } catch (error) {
    rememberDiagnostic({
      type: "sabr-audio-failure",
      stage: "init",
      videoId,
      range: { startSeconds: start, endSeconds: end },
      wallMs: Date.now() - callStarted,
      bootstrapMs: hadSession ? 0 : session.bootstrapMs,
      error: String(error?.message || error),
    });
    throw error;
  }

  let requests = 0;
  const trace = [];
  let window;
  try {
    window = await collectSabrAudioSegments(start * 1000, end * 1000, async (cursorMs) => {
      requests += 1;
      const result = await requestAudioSegment(session, videoFormat, audioFormat, cursorMs / 1000, { init: false });
      trace.push(...result.trace);
      const media = [...result.trace]
        .reverse()
        .map((row) => row.media)
        .find((row) => row && !row.isInit && (!row.itag || Number(row.itag) === Number(audioFormat.itag)));
      if (!result.data?.byteLength || !media?.durationMs) {
        throw new Error("SABR request returned no complete target audio segment.");
      }
      return {
        segment: { itag: Number(audioFormat.itag), startMs: media.startMs, durationMs: media.durationMs, sequenceNumber: media.sequenceNumber },
        data: result.data,
      };
    });
  } catch (error) {
    rememberDiagnostic({
      type: "sabr-audio-failure",
      stage: "target",
      videoId,
      range: { startSeconds: start, endSeconds: end },
      requests,
      wallMs: Date.now() - callStarted,
      bootstrapMs: hadSession ? 0 : session.bootstrapMs,
      error: String(error?.message || error),
    });
    throw error;
  }

  const { segments, mediaParts } = window;
  const first = segments[0];
  const last = segments[segments.length - 1];
  const summary = summarizeTrace(trace);
  return {
    bytes: concatBytes([init.bytes, ...mediaParts]),
    itag: Number(audioFormat.itag),
    mimeType: audioFormat.mimeType || "",
    title: session.title,
    durationSeconds,
    startMs: first.startMs,
    endMs: last.startMs + last.durationMs,
    segments,
    sabr: {
      wallMs: Date.now() - callStarted,
      bootstrapMs: hadSession ? 0 : session.bootstrapMs,
      initCacheHit: init.cacheHit,
      requests,
      ...summary,
      ...(opts.debug ? { trace } : {}),
    },
  };
}

export async function fetchSabrVideoWindow(videoId, opts = {}) {
  const times = Array.isArray(opts.times) && opts.times.length ? opts.times : [Math.max(0, Number(opts.untilSeconds || 8) - 4)];
  const [gop] = await fetchSabrVideoGops(videoId, times, opts);
  return { ...gop, untilSeconds: Number(opts.untilSeconds || times[times.length - 1] + 4) };
}
