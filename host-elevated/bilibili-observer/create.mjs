export default async ({ host, secrets, cacheDir, background }) => {
  const mod = await import("./runtime.mjs?instance=" + Date.now() + "-" + Math.random());
  return mod.createBilibiliCapability({ host, secrets, cacheDir, background, workerUrl: new URL("./whisper_worker.py", import.meta.url) });
}
