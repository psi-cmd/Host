export default async ({ host, secrets, cacheDir }) => {
  const mod = await import("./runtime.mjs?instance=" + Date.now() + "-" + Math.random());
  return mod.createBilibiliCapability({ host, secrets, cacheDir, workerUrl: new URL("./whisper_worker.py", import.meta.url) });
}
