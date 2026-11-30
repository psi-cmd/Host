import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Host reloads the entire elevated module graph; retain only live jobs on the process.
const active = process[Symbol.for("host.bilibili-observer.asr-jobs.v3")] ??= new Map();
const adapterUrl = new URL("./whisper.local.mjs", import.meta.url);
const adapterPath = fileURLToPath(adapterUrl);

function stamp(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const pad = (n, width = 2) => String(n).padStart(width, "0");
  return (h ? pad(h) + ":" : "") + pad(m) + ":" + pad(s) + "." + pad(ms % 1000, 3);
}

export function createAsrJobs({ cacheDir, download, loadAdapter, log }) {
  const root = path.join(cacheDir, "asr-jobs");
  function read(file) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  function write(file, state) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  }
  return function start(base, { language = "auto", retry = false } = {}) {
    const jobId = ["asr-v3", base.bvid, base.cid, language].join("-");
    const file = path.join(root, jobId + ".json");
    const running = active.get(file);
    if (running) return { ...running.state };
    let existing = read(file);
    if (existing?.status === "processing") {
      existing = { ...existing, status: "error", reason: "whisper_failed", error: "Host stopped before the job completed" };
      write(file, existing);
    }
    if (existing?.status === "ok" || (existing?.status === "error" && !retry)) return existing;
    // Existing successful v2 transcriptions are still valid, but old network failures are not reused.
    if (!existing) {
      const old = read(path.join(root, ["asr-v2", base.bvid, base.cid, language].join("-") + ".json"));
      if (old?.status === "ok") return old;
    }
    if (!loadAdapter && !fs.existsSync(adapterPath)) {
      return { ...base, status: "unavailable", reason: "whisper_adapter_missing", adapterPath, requestedLanguage: language };
    }
    const initial = { ...base, jobId, status: "processing", stage: "starting", source: "whisper",
      reason: "whisper_requested", originalSubtitle: false, requestedLanguage: language, startedAt: Date.now() / 1000 };
    const entry = { state: initial };
    write(file, initial);
    active.set(file, entry);
    const audio = path.join(root, jobId + ".m4a");
    function update(fields) {
      entry.state = { ...entry.state, ...fields };
      write(file, entry.state);
    }
    // No apply-scoped APIs here: the persistent Host process owns the entire pipeline.
    void (async () => {
      let stage = "loading_adapter";
      const started = Date.now();
      try {
        update({ stage });
        const adapter = loadAdapter ? await loadAdapter() : await import(adapterUrl.href + "?instance=" + Date.now());
        if (typeof adapter.transcribe !== "function") throw new Error("whisper.local.mjs must export transcribe(audioPath, options)");
        stage = "resolving_audio";
        update({ stage });
        const downloadStarted = Date.now();
        await download(base, audio, (progress) => {
          stage = "downloading";
          update({ stage, ...progress });
        });
        const downloadSeconds = (Date.now() - downloadStarted) / 1000;
        stage = "loading_model";
        update({ stage });
        const inferStarted = Date.now();
        const rows = [];
        let count = 0, lastUpdate = 0, processedSeconds = 0;
        const info = await adapter.transcribe(audio, {
          language,
          onStage(next) { stage = String(next); update({ stage }); },
          onSegment(segment) {
            const text = String(segment.text ?? "").trim();
            if (text) { rows.push(stamp(segment.start) + " " + text); count++; }
            processedSeconds = Math.max(processedSeconds, Number(segment.end) || 0);
            if (Date.now() - lastUpdate >= 1000) {
              update({ stage, processedSeconds, segmentCount: count });
              lastUpdate = Date.now();
            }
          },
        });
        update({ status: "ok", stage: "complete", reason: undefined, text: rows.join("\n"),
          language: info?.language ?? (language === "auto" ? null : language),
          languageProbability: info?.languageProbability, segmentCount: count, processedSeconds,
          metrics: { downloadSeconds, transcribeSeconds: (Date.now() - inferStarted) / 1000, totalSeconds: (Date.now() - started) / 1000 },
          finishedAt: Date.now() / 1000 });
      } catch (error) {
        const detail = [error?.message, error?.cause?.code, error?.cause?.message].filter(Boolean).join(": ");
        update({ status: "error", stage, reason: "whisper_failed", error: detail || String(error), finishedAt: Date.now() / 1000 });
      } finally {
        try { fs.rmSync(audio, { force: true }); }
        finally { active.delete(file); }
      }
    })().catch(error => { active.delete(file); console.error("Bilibili ASR job persistence failed:", error.message); });
    log?.("Whisper job started; repeat the same request for download and transcription progress.");
    return { ...initial };
  };
}
