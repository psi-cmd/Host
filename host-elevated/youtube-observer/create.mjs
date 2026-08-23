export default async ({ host, secrets, cacheDir }) => {
  const instance = Date.now() + "-" + Math.random();
  const { createYoutubeCapability } = await import("./runtime.mjs?instance=" + encodeURIComponent(instance));
  return createYoutubeCapability({ host, secrets, cacheDir });
}
