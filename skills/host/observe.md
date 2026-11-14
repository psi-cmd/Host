# Host observations

`host.observe.image(input)` accepts PNG/JPEG/WebP bytes, path, data URL, or screenshot result; `host.observe.audio(input)` similarly accepts WAV/MP3/FLAC/Ogg. Each returns a small JSON stub while the actual media is emitted as a sibling MCP content block. Do not return raw media buffers or base64.

When Host starts with `HOST_MEDIA_MODE=handle` or `--media-handles`, observations instead return an opaque `id` in their JSON stub and `host_apply` omits the sibling media block. In that mode the top-level MCP catalog also exposes `media({ ids })`; call that direct Host tool with one or more returned ids to receive the original image/audio content blocks in the same order. The `media` tool is absent in normal inline mode.
