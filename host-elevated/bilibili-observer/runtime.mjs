import { createHash } from "node:crypto";
import { mkdir, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  Conversion,
  Input,
  LogLevel,
  Logging,
  Output,
  UrlSource,
  VideoSampleSink,
  WavOutputFormat,
} from "mediabunny";
import { registerMediabunnyServer } from "@mediabunny/server";
import sharp from "sharp";
import { clipSegmentsToRange, clipTimestampedText, normalizeTranscriptRange } from "../shared/transcript-range.mjs";

registerMediabunnyServer();
Logging.level = LogLevel.Errors;

let loadedSecrets = Object.freeze({});

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
let FRAME_DIR = "";
const MAX_AUDIO_CLIP_SECONDS = 60;
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41,
  13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34,
  44, 52,
];

function readSessionCookie() {
  const raw = String(
    loadedSecrets.BILIBILI_COOKIE ||
      loadedSecrets.BILI_COOKIE ||
      loadedSecrets.BILIBILI_SESSDATA ||
      loadedSecrets.SESSDATA ||
      process.env.BILIBILI_COOKIE ||
      process.env.BILI_COOKIE ||
      process.env.BILIBILI_SESSDATA ||
      process.env.SESSDATA ||
      "",
  ).trim();
  if (!raw) return "";
  return /SESSDATA=/i.test(raw) ? raw : `SESSDATA=${raw}`;
}

function requireCookie() {
  const cookie = readSessionCookie();
  if (!cookie) {
    throw new Error("Bilibili login cookie missing; run npm run secrets:chrome, then reload bilibili-observer.");
  }
  return cookie;
}

function windowsPathToWslPath(value) {
  const text = String(value || "").replace(/\//g, "\\");
  const drive = text.match(/^([A-Za-z]):\\(.*)$/);
  if (drive) return "/mnt/" + drive[1].toLowerCase() + "/" + drive[2].replace(/\\/g, "/");
  const unc = text.match(/^\\\\wsl(?:\.localhost)?\\[^\\]+\\(.*)$/i);
  if (unc) return "/" + unc[1].replace(/\\/g, "/");
  if (text.startsWith("/")) return text;
  throw new Error("cannot map Host path into WSL: " + value);
}

function apiHeaders(referer, auth = true) {
  const headers = {
    "user-agent": UA,
    referer: referer || "https://www.bilibili.com/",
    accept: "application/json, text/plain, */*",
  };
  const cookie = auth ? readSessionCookie() : "";
  if (cookie) headers.cookie = cookie;
  return headers;
}

async function getJson(url, referer, auth = true) {
  const r = await fetch(url, { headers: apiHeaders(referer, auth) });
  const text = await r.text();
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error("Non-JSON response " + r.status + " from " + new URL(url).hostname);
  }
  if (!r.ok) {
    throw new Error(
      "HTTP " + r.status + " from " + new URL(url).hostname + (j && j.code != null ? " code " + j.code : ""),
    );
  }
  return j;
}

let wbiMixinKey = null;
async function getWbiMixinKey(referer) {
  if (wbiMixinKey) return wbiMixinKey;
  const nav = await getJson("https://api.bilibili.com/x/web-interface/nav", referer, true);
  const img = nav.data && nav.data.wbi_img;
  if (!img || !img.img_url || !img.sub_url) throw new Error("WBI key unavailable");
  const stem = (u) => new URL(u).pathname.split("/").pop().split(".")[0];
  const rawKey = stem(img.img_url) + stem(img.sub_url);
  wbiMixinKey = MIXIN_KEY_ENC_TAB.map((i) => rawKey[i]).join("").slice(0, 32);
  return wbiMixinKey;
}

async function wbiUrl(apiPath, params, referer) {
  const mixin = await getWbiMixinKey(referer);
  const signed = { ...params, wts: Math.round(Date.now() / 1000) };
  const query = Object.keys(signed)
    .filter((k) => signed[k] !== undefined && signed[k] !== null && signed[k] !== "")
    .sort()
    .map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(String(signed[k]).replace(/[!'()*]/g, "")))
    .join("&");
  const wRid = createHash("md5").update(query + mixin).digest("hex");
  return "https://api.bilibili.com" + apiPath + "?" + query + "&w_rid=" + wRid;
}

function stripHtml(s) {
  return String(s || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .trim();
}
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function compact(o) {
  for (const k of Object.keys(o)) {
    if (o[k] === undefined || o[k] === null || o[k] === "") delete o[k];
  }
  return o;
}
function parseDuration(v) {
  if (typeof v === "number") return v;
  const s = String(v || "").trim();
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return Number(s);
  const p = s.split(":").map(Number);
  if (p.some((x) => !Number.isFinite(x))) return undefined;
  return p.reduce((a, x) => a * 60 + x, 0);
}

function normalizeAudioClipRange(opts = {}, durationSeconds = Infinity) {
  const start = opts.startSeconds == null ? 0 : Number(opts.startSeconds);
  const end = opts.endSeconds == null ? start + 15 : Number(opts.endSeconds);
  if (!Number.isFinite(start) || start < 0) throw new Error("startSeconds must be a finite non-negative number");
  if (!Number.isFinite(end) || end <= start) throw new Error("endSeconds must be a finite number greater than startSeconds");
  if (end - start > MAX_AUDIO_CLIP_SECONDS) throw new Error("Audio clips are limited to " + MAX_AUDIO_CLIP_SECONDS + " seconds per call");
  const duration = Number(durationSeconds);
  if (Number.isFinite(duration) && start >= duration) throw new Error("startSeconds exceeds video duration " + duration);
  return {
    startSeconds: start,
    endSeconds: Number.isFinite(duration) ? Math.min(end, duration) : end,
  };
}
function candidate(x, source) {
  const ownerObj = x.owner || {};
  const stats = x.stat || {};
  return compact({
    bvid: x.bvid || x.bv_id || x.bvid_str,
    title: stripHtml(x.title),
    owner: compact({ mid: num(ownerObj.mid ?? x.mid ?? source?.mid), name: ownerObj.name || x.author || x.up_name }),
    duration: parseDuration(x.duration),
    pubdate: num(x.pubdate ?? x.created),
    stats: compact({
      views: num(stats.view ?? x.play),
      replies: num(stats.reply ?? x.review ?? x.reply),
      danmaku: num(stats.danmaku ?? x.video_review ?? x.danmaku),
      favorites: num(stats.favorite ?? x.favorites),
      likes: num(stats.like ?? x.like),
    }),
    source,
  });
}

async function resolveInput(input, partOverride) {
  let value = String(input || "").trim();
  let part = Number(partOverride || 0) || 0;
  let bvid = (value.match(/BV[0-9A-Za-z]+/i) || [])[0] || null;
  if (/^https?:/i.test(value)) {
    let u;
    try {
      u = new URL(value);
    } catch {}
    if (u && !part) part = Number(u.searchParams.get("p") || 0) || 0;
    if (!bvid && u && u.hostname.toLowerCase().replace(/:\d+$/, "") === "b23.tv") {
      const r = await fetch(value, { redirect: "follow", headers: { "user-agent": UA } });
      value = r.url;
      try {
        await r.body?.cancel();
      } catch {}
      bvid = (value.match(/BV[0-9A-Za-z]+/i) || [])[0] || null;
      try {
        const ru = new URL(value);
        if (!part) part = Number(ru.searchParams.get("p") || 0) || 0;
      } catch {}
    }
  }
  if (!bvid) throw new Error("Expected a Bilibili BV id, bilibili.com URL, or b23.tv URL");
  return { bvid, part: part || 1 };
}

function resolveUser(input) {
  const s = String(input || "").trim();
  const m = s.match(/(?:space\.bilibili\.com\/)?(\d{2,})/i);
  if (!m) throw new Error("Expected a Bilibili user mid or space.bilibili.com URL");
  return Number(m[1]);
}

async function baseMeta(input, options) {
  requireCookie();
  const p = await resolveInput(input, options.part);
  const referer = "https://www.bilibili.com/video/" + p.bvid + "/?p=" + p.part;
  const j = await getJson("https://api.bilibili.com/x/web-interface/view?bvid=" + encodeURIComponent(p.bvid), referer, true);
  if (j.code !== 0) throw new Error("view API " + j.code + ": " + j.message);
  const d = j.data;
  const pg = d.pages && d.pages[p.part - 1];
  if (!pg) throw new Error("Part " + p.part + " does not exist");
  return { p, referer, d, pg };
}

const isAi = (x) => !!(x && (Number(x.ai_type) > 0 || Number(x.ai_status) > 0 || /^ai-/i.test(String(x.lan || ""))));
const formatTime = (s) => {
  s = Math.max(0, Number(s) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.round((s - Math.floor(s)) * 1000);
  return (h ? String(h).padStart(2, "0") + ":" : "") + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0") + (ms ? "." + String(ms).padStart(3, "0") : "");
};
function u32(b, o) {
  return ((b[o] * 0x1000000) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]) >>> 0;
}
function u64(b, o) {
  return Number(BigInt(u32(b, o)) * 4294967296n + BigInt(u32(b, o + 4)));
}
function parseSidx(buf, absStart) {
  let o = 0;
  let box = null;
  while (o + 8 <= buf.length) {
    const size = u32(buf, o);
    const type = String.fromCharCode(buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7]);
    if (type === "sidx") {
      box = { o, size };
      break;
    }
    if (!size) break;
    o += size;
  }
  if (!box) throw new Error("DASH index did not contain sidx");
  o = box.o + 8;
  const ver = buf[o];
  o += 4;
  o += 4;
  const timescale = u32(buf, o);
  o += 4;
  let earliest;
  let firstOffset;
  if (ver === 0) {
    earliest = u32(buf, o);
    firstOffset = u32(buf, o + 4);
    o += 8;
  } else {
    earliest = u64(buf, o);
    firstOffset = u64(buf, o + 8);
    o += 16;
  }
  o += 2;
  const count = (buf[o] << 8) | buf[o + 1];
  o += 2;
  let byte = absStart + box.o + box.size + firstOffset;
  let time = earliest / timescale;
  const entries = [];
  for (let i = 0; i < count; i++) {
    const ri = u32(buf, o);
    const refType = ri >>> 31;
    const size = ri & 0x7fffffff;
    const dur = u32(buf, o + 4);
    if (!refType) entries.push({ i, start: byte, end: byte + size - 1, t0: time, t1: time + dur / timescale, size });
    byte += size;
    time += dur / timescale;
    o += 12;
  }
  return entries;
}

async function range(url, a, b, referer, counter) {
  const r = await fetch(url, { headers: { "user-agent": UA, referer, range: "bytes=" + a + "-" + b } });
  if (r.status !== 206 && r.status !== 200) throw new Error("media range HTTP " + r.status);
  const x = new Uint8Array(await r.arrayBuffer());
  if (counter) counter.bytes += x.length;
  return x;
}

async function cleanOld() {
  await mkdir(FRAME_DIR, { recursive: true });
  const now = Date.now();
  for (const n of await readdir(FRAME_DIR)) {
    const p = path.join(FRAME_DIR, n);
    try {
      const s = await stat(p);
      if (now - s.mtimeMs > 3600000) await unlink(p);
    } catch {}
  }
}

function isFramePath(file) {
  const resolved = path.resolve(String(file || ""));
  const root = path.resolve(FRAME_DIR);
  return resolved === root || resolved.startsWith(root + path.sep);
}

async function cleanupPaths(paths) {
  for (const p of paths || []) {
    if (typeof p === "string" && isFramePath(p)) {
      try {
        await unlink(p);
      } catch {}
    }
  }
}

async function metadata(raw, opts) {
  const { p, d, pg, referer } = await baseMeta(raw, opts);
  let tags = [];
  try {
    const tj = await getJson("https://api.bilibili.com/x/tag/archive/tags?bvid=" + encodeURIComponent(p.bvid), referer, true);
    if (tj.code === 0) tags = (tj.data || []).map((x) => x.tag_name).filter(Boolean);
  } catch {}
  return {
    bvid: d.bvid,
    aid: d.aid,
    title: d.title,
    description: d.desc,
    owner: d.owner ? { mid: d.owner.mid, name: d.owner.name } : null,
    pubdate: d.pubdate,
    duration: d.duration,
    totalParts: d.videos,
    stat: d.stat,
    tags,
    currentPart: { page: pg.page, cid: pg.cid, part: pg.part, duration: pg.duration },
    parts: (d.pages || []).map((x) => ({ page: x.page, cid: x.cid, part: x.part, duration: x.duration })),
  };
}

async function originalTranscript(raw, opts) {
  const { p, referer, d, pg } = await baseMeta(raw, opts);
  const playerUrl = await wbiUrl("/x/player/wbi/v2", { aid: d.aid, bvid: p.bvid, cid: pg.cid }, referer);
  const pj = await getJson(playerUrl, referer, true);
  if (pj.code !== 0) throw new Error("player API " + pj.code + ": " + pj.message);
  const sd = pj.data && pj.data.subtitle;
  const tracks = (sd && sd.subtitles) || [];
  const loggedIn = !!(pj.data && Number(pj.data.login_mid) > 0);
  if (!tracks.length) {
    return {
      status: "unavailable",
      reason: loggedIn ? "no_subtitle" : "login_required_or_no_subtitle",
      loggedIn,
      bvid: d.bvid,
      title: d.title,
      part: p.part,
      cid: pg.cid,
      duration: pg.duration,
      trackCount: 0,
    };
  }
  const declared = sd && sd.lan;
  const tr =
    tracks.find((x) => x.lan === declared) ||
    tracks.find((x) => !isAi(x) && /^zh/i.test(x.lan || "")) ||
    tracks.find((x) => !isAi(x)) ||
    tracks.find((x) => /^ai-zh/i.test(x.lan || "")) ||
    tracks[0];
  let su = String(tr.subtitle_url || "");
  if (!su) throw new Error("Signed player API returned a subtitle track without subtitle_url");
  if (su.startsWith("//")) su = "https:" + su;
  const uu = new URL(su);
  if (!(uu.hostname.endsWith(".hdslb.com") || uu.hostname.endsWith(".bilibili.com"))) {
    throw new Error("Unexpected subtitle host");
  }
  const sj = await getJson(su, referer, false);
  const body = (sj.body || []).map((x) => ({ from: Number(x.from) || 0, to: Number(x.to) || 0, content: String(x.content || "") }));
  const clipped = clipSegmentsToRange(body, opts);
  const selected = clipped.segments;
  return {
    status: "ok",
    loggedIn,
    bvid: d.bvid,
    title: d.title,
    part: p.part,
    cid: pg.cid,
    duration: pg.duration,
    language: tr.lan,
    languageDoc: tr.lan_doc || "",
    ai: isAi(tr),
    trackCount: tracks.length,
    availableTracks: tracks.map((x) => ({ language: x.lan, languageDoc: x.lan_doc || "", ai: isAi(x) })),
    transcript: selected.map((x) => formatTime(x.from) + " " + x.content).join("\n"),
    ...(clipped.range.ranged
      ? { range: { startSeconds: clipped.range.startSeconds, ...(Number.isFinite(clipped.range.endSeconds) ? { endSeconds: clipped.range.endSeconds } : {}) } }
      : {}),
  };
}

async function grabFrames(raw, times, opts) {
  if (!Array.isArray(times) || times.length < 1 || times.length > 8) throw new Error("times must contain 1-8 timestamps in seconds");
  const requested = times.map(Number);
  if (requested.some((x) => !Number.isFinite(x) || x < 0)) throw new Error("Frame timestamps must be finite non-negative seconds");
  const { p, referer, d, pg } = await baseMeta(raw, opts);
  if (requested.some((x) => x > Number(pg.duration) + 0.5)) throw new Error("A requested timestamp exceeds video duration " + pg.duration);
  const maxQ = Math.max(16, Math.min(Number(opts.maxStreamQuality || 80), 127));
  const play = await getJson(
    "https://api.bilibili.com/x/player/playurl?bvid=" +
      encodeURIComponent(p.bvid) +
      "&cid=" +
      encodeURIComponent(pg.cid) +
      "&qn=" +
      maxQ +
      "&fnval=4048&fourk=1",
    referer,
    true,
  );
  if (play.code !== 0) throw new Error("playurl API " + play.code + ": " + play.message);
  const vids = (play.data && play.data.dash && play.data.dash.video) || [];
  const avc = vids
    .filter((x) => String(x.codecs || "").startsWith("avc1") && Number(x.id) <= maxQ)
    .sort((a, b) => Number(b.id) - Number(a.id) || Number(b.bandwidth) - Number(a.bandwidth));
  const v =
    avc[0] ||
    vids.filter((x) => Number(x.id) <= maxQ).sort((a, b) => Number(b.id) - Number(a.id) || Number(b.bandwidth) - Number(a.bandwidth))[0] ||
    vids[0];
  if (!v) throw new Error("No DASH video representation");
  const sb = v.segment_base || v.SegmentBase;
  if (!sb || !sb.initialization || !sb.index_range) throw new Error("DASH SegmentBase index unavailable");
  const mediaUrl = v.baseUrl || v.base_url;
  if (!mediaUrl) throw new Error("DASH media URL missing");
  const pa = String(sb.initialization).split("-").map(Number);
  const pi = String(sb.index_range).split("-").map(Number);
  const counter = { bytes: 0 };
  const init = await range(mediaUrl, pa[0], pa[1], referer, counter);
  const idx = await range(mediaUrl, pi[0], pi[1], referer, counter);
  const entries = parseSidx(idx, pi[0]);
  if (!entries.length) throw new Error("DASH sidx contained no media references");
  const initInput = new Input({ formats: ALL_FORMATS, source: new BufferSource(init) });
  await cleanOld();
  const quality = Math.max(1, Math.min(Number(opts.quality || 85), 100));
  const out = [];
  try {
    for (let k = 0; k < requested.length; k++) {
      const t = requested[k];
      const last = entries[entries.length - 1];
      const seg = entries.find((e) => t >= e.t0 && t < e.t1) || (t >= last.t1 && t <= Number(pg.duration) + 0.5 ? last : null);
      if (!seg) throw new Error("No DASH fragment covers timestamp " + t);
      const media = await range(mediaUrl, seg.start, seg.end, referer, counter);
      const mi = new Input({ formats: ALL_FORMATS, source: new BufferSource(media), initInput });
      const track = await mi.getPrimaryVideoTrack();
      if (!track) {
        await mi.dispose();
        throw new Error("No video track in DASH fragment");
      }
      const first = await track.getFirstTimestamp();
      const end = await track.computeDuration({ skipLiveWait: true });
      const sink = new VideoSampleSink(track, { hardwareAcceleration: "prefer-software" });
      const query = t < first ? first : t >= end ? Infinity : t;
      const sample = await sink.getSample(query);
      if (!sample) {
        await mi.dispose();
        throw new Error("Could not decode frame at " + t);
      }
      const w = sample.displayWidth;
      const h = sample.displayHeight;
      const n = sample.allocationSize({ format: "RGBA" });
      const rgba = new Uint8Array(n);
      await sample.copyTo(rgba, { format: "RGBA" });
      const file = path.join(FRAME_DIR, Date.now() + "-" + process.pid + "-" + k + ".jpg");
      await sharp(rgba, { raw: { width: w, height: h, channels: 4 } }).jpeg({ quality }).toFile(file);
      out.push({
        requested: t,
        actual: sample.timestamp,
        width: w,
        height: h,
        path: file,
        segment: { index: seg.i, start: seg.t0, end: seg.t1, bytes: media.length },
      });
      sample.close();
      await mi.dispose();
    }
  } finally {
    await initInput.dispose();
  }
  return {
    bvid: d.bvid,
    title: d.title,
    part: p.part,
    cid: pg.cid,
    duration: pg.duration,
    stream: { qualityId: v.id, codecs: v.codecs, width: v.width, height: v.height, bandwidth: v.bandwidth },
    networkBytes: counter.bytes,
    frames: out,
  };
}

async function grabAudio(raw, opts = {}) {
  const { p, referer, d, pg } = await baseMeta(raw, opts);
  const clip = normalizeAudioClipRange(opts, pg.duration);
  const play = await getJson(
    "https://api.bilibili.com/x/player/playurl?bvid=" +
      encodeURIComponent(p.bvid) +
      "&cid=" +
      encodeURIComponent(pg.cid) +
      "&qn=80&fnval=4048&fourk=1",
    referer,
    true,
  );
  if (play.code !== 0) throw new Error("playurl API " + play.code + ": " + play.message);
  const tracks = (play.data && play.data.dash && play.data.dash.audio) || [];
  const track = [...tracks].sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0))[0];
  if (!track) throw new Error("No DASH audio representation");
  const mediaUrl = track.baseUrl || track.base_url;
  if (!mediaUrl) throw new Error("DASH audio URL missing");

  const source = new UrlSource(mediaUrl, {
    requestInit: { headers: { "user-agent": UA, referer } },
    maxCacheSize: 16 * 1024 * 1024,
  });
  const input = new Input({ source, formats: ALL_FORMATS });
  const target = new BufferTarget();
  const output = new Output({ format: new WavOutputFormat(), target });
  const conversion = await Conversion.init({
    input,
    output,
    tracks: "primary",
    audio: { codec: "pcm-s16", sampleRate: 32000, numberOfChannels: 1, forceTranscode: true },
    trim: { start: clip.startSeconds, end: clip.endSeconds },
    tags: {},
    showWarnings: false,
  });
  if (!conversion.isValid) {
    await input.dispose();
    throw new Error("Bilibili audio track cannot be converted to WAV");
  }
  try {
    await conversion.execute();
  } finally {
    await input.dispose();
  }
  if (!target.buffer) throw new Error("Bilibili audio conversion produced no output");
  return {
    status: "ok",
    bvid: d.bvid,
    title: d.title,
    part: p.part,
    cid: pg.cid,
    duration: pg.duration,
    range: clip,
    source: "dash-audio",
    itag: Number(track.id || 0) || undefined,
    mimeType: String(track.mimeType || track.mime_type || ""),
    wav: new Uint8Array(target.buffer),
  };
}

async function searchVideos(query, opts) {
  const q = String(query || "").trim();
  if (!q) throw new Error("searchVideos requires a non-empty query");
  requireCookie();
  const orderMap = { relevance: "totalrank", views: "click", new: "pubdate", danmaku: "dm", favorites: "stow", comments: "scores" };
  const durationMap = { all: 0, under10: 1, "10to30": 2, "30to60": 3, over60: 4 };
  const order = orderMap[opts.order] || orderMap.relevance;
  const duration = opts.duration == null ? 0 : (durationMap[opts.duration] ?? Number(opts.duration));
  const page = Math.max(1, Number(opts.page || 1));
  const pageSize = Math.max(1, Math.min(Number(opts.pageSize || 20), 50));
  const params = { search_type: "video", keyword: q, page, order, duration: Number.isFinite(duration) ? duration : 0, page_size: pageSize };
  if (opts.tid != null) params.tids = Number(opts.tid);
  const referer = "https://search.bilibili.com/video?keyword=" + encodeURIComponent(q);
  const url = await wbiUrl("/x/web-interface/wbi/search/type", params, referer);
  const j = await getJson(url, referer, true);
  if (j.code !== 0) throw new Error("search API " + j.code + ": " + j.message);
  const d = j.data || {};
  const items = (d.result || []).map((x) => candidate(x, { kind: "search", query: q, rank: x.rank_type }));
  return { query: q, page, pageSize, total: num(d.numResults ?? d.num_results ?? d.total) ?? items.length, totalPages: num(d.numPages ?? d.num_pages), items };
}

async function userVideos(user, opts) {
  requireCookie();
  const mid = resolveUser(user);
  const query = String(opts.query || "");
  const page = Math.max(1, Number(opts.page || 1));
  const pageSize = Math.max(1, Math.min(Number(opts.pageSize || 30), 100));
  const order = opts.order === "views" ? "views" : "pubdate";
  const referer = "https://space.bilibili.com/" + mid + "/video";
  const u = new URL("https://api.bilibili.com/x/series/recArchivesByKeywords");
  u.searchParams.set("mid", String(mid));
  u.searchParams.set("keywords", query);
  u.searchParams.set("pn", String(page));
  u.searchParams.set("ps", String(pageSize));
  u.searchParams.set("order", order);
  const j = await getJson(u.href, referer, true);
  if (j.code !== 0) throw new Error("user videos API " + j.code + ": " + j.message);
  const d = j.data || {};
  const arr = d.archives || d.list || [];
  return { mid, query, page, pageSize, order, total: num(d.page?.total ?? d.total) ?? arr.length, items: arr.map((x) => candidate(x, { kind: "user", mid })) };
}

async function userCollections(user, opts) {
  requireCookie();
  const mid = resolveUser(user);
  const page = Math.max(1, Number(opts.page || 1));
  const pageSize = Math.max(1, Math.min(Number(opts.pageSize || 20), 50));
  const referer = "https://space.bilibili.com/" + mid + "/lists";
  const u = new URL("https://api.bilibili.com/x/polymer/web-space/seasons_series_list");
  u.searchParams.set("mid", String(mid));
  u.searchParams.set("page_num", String(page));
  u.searchParams.set("page_size", String(pageSize));
  const j = await getJson(u.href, referer, true);
  if (j.code !== 0) throw new Error("collections API " + j.code + ": " + j.message);
  const d = j.data || {};
  const lists = d.items_lists || d;
  const seasons = (lists.seasons_list || lists.seasons || []).map((x) => ({
    kind: "season",
    id: num(x.meta?.season_id ?? x.season_id ?? x.id),
    mid,
    title: (x.meta && x.meta.name) || x.name || x.title || "",
    description: (x.meta && x.meta.description) || x.description || "",
    total: num(x.meta?.total ?? x.total),
    cover: (x.meta && x.meta.cover) || x.cover,
  }));
  const series = (lists.series_list || lists.series || []).map((x) => ({
    kind: "series",
    id: num(x.meta?.series_id ?? x.series_id ?? x.id),
    mid,
    title: (x.meta && x.meta.name) || x.name || x.title || "",
    description: (x.meta && x.meta.description) || x.description || "",
    total: num(x.meta?.total ?? x.total),
    cover: (x.meta && x.meta.cover) || x.cover,
  }));
  return { mid, page, pageSize, items: [...seasons, ...series].filter((x) => x.id) };
}

function parseCollectionRef(input, opts) {
  if (input && typeof input === "object") {
    const kind = String(input.kind || "").toLowerCase();
    const id = Number(input.id || input.seasonId || input.seriesId);
    const mid = Number(input.mid || opts.mid || 0);
    if (!["season", "series"].includes(kind) || !id) throw new Error("collectionRef requires kind season|series and id");
    return { kind, id, mid };
  }
  const s = String(input || "").trim();
  const m = s.match(/^(season|series)[:/]?(\d+)(?:[@/:](\d+))?$/i);
  if (!m) throw new Error("collectionRef must be {kind,id,mid?} or season:ID / series:ID");
  return { kind: m[1].toLowerCase(), id: Number(m[2]), mid: Number(m[3] || opts.mid || 0) };
}

async function collectionVideos(collectionRef, opts) {
  requireCookie();
  const ref = parseCollectionRef(collectionRef, opts);
  const page = Math.max(1, Number(opts.page || 1));
  const pageSize = Math.max(1, Math.min(Number(opts.pageSize || 30), 100));
  let mid = ref.mid;
  if (!mid && opts.mid) mid = Number(opts.mid);
  if (!mid) throw new Error("collectionVideos requires collection owner mid in collectionRef.mid or opts.mid");
  const referer = "https://space.bilibili.com/" + mid + "/lists";
  let j;
  let meta = {};
  let arr = [];
  if (ref.kind === "season") {
    const u = new URL("https://api.bilibili.com/x/polymer/web-space/seasons_archives_list");
    u.searchParams.set("mid", String(mid));
    u.searchParams.set("season_id", String(ref.id));
    u.searchParams.set("sort_reverse", String(!!opts.reverse));
    u.searchParams.set("page_num", String(page));
    u.searchParams.set("page_size", String(pageSize));
    j = await getJson(u.href, referer, true);
    if (j.code !== 0) throw new Error("season API " + j.code + ": " + j.message);
    const d = j.data || {};
    meta = d.meta || {};
    arr = d.archives || [];
  } else {
    const u = new URL("https://api.bilibili.com/x/series/archives");
    u.searchParams.set("mid", String(mid));
    u.searchParams.set("series_id", String(ref.id));
    u.searchParams.set("only_normal", "true");
    u.searchParams.set("sort", opts.reverse ? "asc" : "desc");
    u.searchParams.set("pn", String(page));
    u.searchParams.set("ps", String(pageSize));
    j = await getJson(u.href, referer, true);
    if (j.code !== 0) throw new Error("series API " + j.code + ": " + j.message);
    const d = j.data || {};
    meta = d.meta || {};
    arr = d.archives || [];
  }
  return {
    collection: { kind: ref.kind, id: ref.id, mid, title: meta.name || meta.title || "", description: meta.description || "", total: num(meta.total ?? j.data?.page?.total) },
    page,
    pageSize,
    items: arr.map((x) => candidate(x, { kind: "collection", collectionKind: ref.kind, collectionId: ref.id, mid })),
  };
}

async function relatedVideos(video, opts) {
  const { p, d, referer } = await baseMeta(video, opts);
  const j = await getJson("https://api.bilibili.com/x/web-interface/archive/related?bvid=" + encodeURIComponent(p.bvid), referer, true);
  if (j.code !== 0) throw new Error("related API " + j.code + ": " + j.message);
  const limit = Math.max(1, Math.min(Number(opts.limit || 40), 40));
  return { bvid: d.bvid, items: (j.data || []).slice(0, limit).map((x) => candidate(x, { kind: "related", fromBvid: d.bvid })) };
}

function normalizeReply(r) {
  const m = r.member || {};
  const content = r.content || {};
  return compact({
    rpid: num(r.rpid),
    root: num(r.root),
    parent: num(r.parent),
    author: compact({ mid: num(m.mid), name: m.uname, avatar: m.avatar }),
    text: content.message || "",
    likes: num(r.like),
    replyCount: num(r.rcount),
    createdAt: num(r.ctime),
    upLiked: !!(r.up_action && r.up_action.like),
    upReplied: !!(r.up_action && r.up_action.reply),
    location: r.reply_control && r.reply_control.location,
  });
}

async function comments(video, opts) {
  const { p, d, referer } = await baseMeta(video, opts);
  const mode = opts.sort === "new" ? 2 : 3;
  const cursor = opts.pageToken ? Number(opts.pageToken) : 0;
  const params = { oid: d.aid, type: 1, mode, ps: Math.max(1, Math.min(Number(opts.limit || 20), 20)) };
  if (cursor) params.next = cursor;
  const url = await wbiUrl("/x/v2/reply/wbi/main", params, referer);
  const j = await getJson(url, referer, true);
  if (j.code !== 0) throw new Error("comments API " + j.code + ": " + j.message);
  const x = j.data || {};
  const cur = x.cursor || {};
  const replies = (x.replies || []).map(normalizeReply);
  const top = [];
  for (const k of ["upper", "admin"]) {
    const v = x.top && x.top[k];
    if (v) top.push(normalizeReply(v));
  }
  return { bvid: d.bvid, aid: d.aid, total: num(cur.all_count ?? cur.count), sort: opts.sort === "new" ? "new" : "hot", pinned: top, items: replies, nextPageToken: cur.is_end ? null : String(cur.next ?? "") };
}

async function commentThread(video, rpid, opts) {
  const id = Number(rpid || 0);
  if (!id) throw new Error("commentThread requires rpid");
  const { d, referer } = await baseMeta(video, opts);
  const page = Math.max(1, Number(opts.page || 1));
  const pageSize = Math.max(1, Math.min(Number(opts.pageSize || 20), 49));
  const u = new URL("https://api.bilibili.com/x/v2/reply/reply");
  u.searchParams.set("oid", String(d.aid));
  u.searchParams.set("type", "1");
  u.searchParams.set("root", String(id));
  u.searchParams.set("pn", String(page));
  u.searchParams.set("ps", String(pageSize));
  const j = await getJson(u.href, referer, true);
  if (j.code !== 0) throw new Error("comment thread API " + j.code + ": " + j.message);
  const x = j.data || {};
  return { bvid: d.bvid, aid: d.aid, rpid: id, page, pageSize, root: x.root ? normalizeReply(x.root) : undefined, total: num(x.page && x.page.count), items: (x.replies || []).map(normalizeReply) };
}

export async function createBilibiliCapability({ host, secrets, cacheDir, workerUrl }) {
  loadedSecrets = Object.freeze({ ...(secrets || {}) });
  const rawCacheDir = String(cacheDir || "").trim();
  if (!rawCacheDir) throw new Error("bilibili-observer cacheDir missing");
  if (!workerUrl) throw new Error("bilibili-observer workerUrl missing");
  const runtimeCacheDir = path.resolve(rawCacheDir);
  FRAME_DIR = path.join(runtimeCacheDir, "frames");
  let queue = Promise.resolve();
  const serial = (fn) => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };
  const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const ASR_PROFILE = { on: "wsl-ubuntu" };
  const ASR_WORKER = windowsPathToWslPath(fileURLToPath(workerUrl));
  const ASR_CACHE_DIR = windowsPathToWslPath(runtimeCacheDir);
  const ASR_PY = "/home/psi-cmd/miniconda3/envs/whisper_server/bin/python";
  const ASR_PYTHONPATH = "/home/psi-cmd/.cache/asr-bench/faster-whisper-py";
  const ASR_LD =
    "/home/psi-cmd/miniconda3/envs/whisper_server/lib:/home/psi-cmd/miniconda3/envs/whisper_server/lib/python3.12/site-packages/torch/lib";
  const estimateAsrSeconds = (duration) => Math.max(3, Math.ceil(2 + (Number(duration) || 0) / 70 + (Number(duration) || 0) / 300));
  const publicTranscriptState = (state, opts = {}) => {
    if (!state || typeof state !== "object") return state;
    const { jobId, pid, startedAt, finishedAt, text, ...publicState } = state;
    if (typeof text === "string") {
      const clipped = clipTimestampedText(text, opts);
      publicState.transcript = clipped.transcript;
      if (clipped.range.ranged) {
        publicState.range = {
          startSeconds: clipped.range.startSeconds,
          ...(Number.isFinite(clipped.range.endSeconds) ? { endSeconds: clipped.range.endSeconds } : {}),
        };
      }
    }
    return publicState;
  };

  const transcriptStatusInternal = async (jobId) => {
    if (!/^[A-Za-z0-9._-]+$/.test(String(jobId || ""))) throw new Error("invalid transcript job id");
    const jobPath = path.join(runtimeCacheDir, "asr-jobs", jobId + ".json");
    try {
      const r = await host.read(jobPath);
      return JSON.parse(r.text);
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/ENOENT|not found|does not exist/i.test(msg)) return { status: "not_found", jobId };
      throw e;
    }
  };

  const startWhisperFallback = async (base, opts = {}) => {
    const sessionCookie = requireCookie();
    const jobId = ("asr-v1-" + base.bvid + "-" + base.cid).replace(/[^A-Za-z0-9._-]/g, "-");
    const existing = await transcriptStatusInternal(jobId);
    if (existing.status === "ok" || existing.status === "processing") return existing;
    const estimate = estimateAsrSeconds(base.duration);
    const maxSyncSeconds = Math.max(1, Number(opts.maxSyncSeconds == null ? 15 : opts.maxSyncSeconds));
    const env =
      "/usr/bin/env BILI_COOKIE=" +
      shq(sessionCookie) +
      " HOST_ELEVATED_CACHE_DIR=" +
      shq(ASR_CACHE_DIR) +
      " PYTHONPATH=" +
      shq(ASR_PYTHONPATH) +
      " LD_LIBRARY_PATH=" +
      shq(ASR_LD);
    const args =
      shq(ASR_PY) +
      " " +
      shq(ASR_WORKER) +
      " --job " +
      shq(jobId) +
      " --bvid " +
      shq(base.bvid) +
      " --cid " +
      shq(base.cid) +
      " --part " +
      shq(base.part || 1) +
      " --duration " +
      shq(base.duration || 0) +
      " --estimate " +
      shq(estimate) +
      " --title " +
      shq(base.title || "");
    if (estimate > maxSyncSeconds) {
      const r = await host.run(ASR_PROFILE, "/usr/bin/setsid -f " + env + " " + args + " >/dev/null 2>&1");
      if (r.status !== 0) throw new Error((r.stderr || r.stdout || "failed to start Whisper fallback").trim());
      return {
        status: "processing",
        reason: "no_original_subtitle",
        originalSubtitle: false,
        fallback: "faster-whisper-large-v3-turbo",
        jobId,
        estimatedSeconds: estimate,
        pollAfterSeconds: Math.max(2, Math.min(5, Math.round(estimate / 10))),
        bvid: base.bvid,
        title: base.title,
        part: base.part,
        cid: base.cid,
        duration: base.duration,
        message: "no original subtitle; Whisper transcription in progress; estimated " + estimate + "s",
      };
    }
    const r = await host.run(ASR_PROFILE, env + " " + args);
    if (r.status !== 0) {
      const state = await transcriptStatusInternal(jobId);
      if (state.status === "error") return state;
      throw new Error((r.stderr || r.stdout || "Whisper fallback failed").trim());
    }
    return await transcriptStatusInternal(jobId);
  };

  return {
    metadata: (video, opts = {}) => serial(() => metadata(video, opts)),
    transcript: (video, opts = {}) =>
      serial(async () => {
        normalizeTranscriptRange(opts);
        const value = await originalTranscript(video, opts);
        if (value.status !== "unavailable") return value;
        const fallback = opts.fallback == null ? "auto" : String(opts.fallback);
        if (fallback === "none" || fallback === "original") return value;
        if (fallback !== "auto" && fallback !== "whisper") throw new Error("fallback must be auto, whisper, or none");
        return publicTranscriptState(await startWhisperFallback(value, opts), opts);
      }),
    frames: (video, times, opts = {}) =>
      serial(async () => {
        const value = await grabFrames(video, times, opts);
        const paths = [];
        try {
          for (const f of value.frames || []) {
            if (!f.path) throw new Error("frame grab returned no image path");
            paths.push(f.path);
            f.image = await host.observe.image(f.path);
            delete f.path;
          }
          return value;
        } finally {
          if (paths.length) await cleanupPaths(paths);
        }
      }),
    audio: (video, opts = {}) =>
      serial(async () => {
        const value = await grabAudio(video, opts);
        const wav = value.wav;
        delete value.wav;
        value.audio = await host.observe.audio(wav);
        return value;
      }),
    searchVideos: (query, opts = {}) => serial(() => searchVideos(query, opts)),
    userVideos: (user, opts = {}) => serial(() => userVideos(user, opts)),
    userCollections: (user, opts = {}) => serial(() => userCollections(user, opts)),
    collectionVideos: (collectionRef, opts = {}) => serial(() => collectionVideos(collectionRef, opts)),
    relatedVideos: (video, opts = {}) => serial(() => relatedVideos(video, opts)),
    comments: (video, opts = {}) => serial(() => comments(video, opts)),
    commentThread: (video, rpid, opts = {}) => serial(() => commentThread(video, rpid, opts)),
    snapshot: () =>
      serial(async () => {
        const cookie = readSessionCookie();
        return {
          mode: "direct-api-sidx-content-graph",
          bilibiliPageRequired: false,
          loggedIn: !!cookie,
          sessionCookieCount: cookie ? 1 : 0,
          credentialSource: loadedSecrets.BILIBILI_COOKIE ? "secrets.env:BILIBILI_COOKIE" : "secrets.env:BILIBILI_SESSDATA",
          helperReady: true,
          whisperFallback: "faster-whisper-large-v3-turbo-fp16-vad",
        };
      }),
    closeTab: () => Promise.resolve({ closed: false, reason: "bilibili_page_not_used" }),
  };
};
