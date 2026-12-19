// One reader per DASH representation. Race the initial read, then reuse the winner.
export function createDashRangeReader(representation, { headers, fetchFn = fetch } = {}) {
  const urls = [...new Set([
    representation.baseUrl, representation.base_url,
    ...(representation.backupUrl || []), ...(representation.backup_url || []),
  ].filter(Boolean))];
  if (!urls.length) throw new Error("DASH media URL missing");

  const lifetime = new AbortController();
  let preferred;
  let size;

  async function attempt(url, start, end, signal) {
    try {
      const r = await fetchFn(url, {
        headers: { ...headers, range: "bytes=" + start + "-" + end },
        signal: AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(15000)]),
      });
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(r.headers.get("content-range") || "");
      if (r.status !== 206 || !match || Number(match[1]) !== start ||
          Number(match[2]) !== end || Number(match[3]) <= end ||
          (size !== undefined && size !== Number(match[3]))) {
        await r.body?.cancel().catch(() => {});
        throw new Error("invalid media Range response (HTTP " + r.status + ", Content-Range: " +
          (r.headers.get("content-range") || "missing") + ")");
      }
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (bytes.length !== end - start + 1) throw new Error("incomplete media Range body");
      return { url, bytes, size: Number(match[3]) };
    } catch (cause) {
      const details = [cause?.code, cause?.message, cause?.cause?.code, cause?.cause?.message]
        .filter(Boolean).join(": ");
      throw new Error(new URL(url).hostname + ": " + details, { cause });
    }
  }

  async function race(candidates, start, end) {
    const controllers = candidates.map(() => new AbortController());
    let winner = -1;
    try {
      return await Promise.any(candidates.map((url, i) =>
        attempt(url, start, end, controllers[i].signal).then(result => ({ ...result, i }))
      )).then(result => {
        winner = result.i;
        return result;
      });
    } finally {
      controllers.forEach((controller, i) => {
        if (i !== winner) controller.abort();
      });
    }
  }

  async function read(start, end) {
    lifetime.signal.throwIfAborted();
    const previous = preferred;
    let result;
    const failures = [];
    if (previous) {
      try {
        result = await attempt(previous, start, end, lifetime.signal);
      } catch (error) {
        failures.push(error);
      }
    }
    if (!result) {
      lifetime.signal.throwIfAborted();
      const remaining = urls.filter(url => url !== previous);
      if (remaining.length) {
        try {
          result = await race(remaining, start, end);
        } catch (error) {
          failures.push(...(error.errors || [error]));
        }
      }
    }
    if (!result) {
      throw new AggregateError(failures,
        "All DASH CDNs failed for bytes=" + start + "-" + end + ": " +
        failures.map(error => error.message).join("; "));
    }
    if (size !== undefined && size !== result.size) {
      throw new Error("DASH representation size changed across requests");
    }
    preferred = result.url;
    size = result.size;
    return result.bytes;
  }

  return {
    read,
    async getSize() {
      if (size === undefined) await read(0, 0);
      return size;
    },
    dispose() { lifetime.abort(); },
  };
}

function u32(bytes, offset) {
  return ((bytes[offset] * 0x1000000) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3]) >>> 0;
}

function u64(bytes, offset) {
  return Number(BigInt(u32(bytes, offset)) * 4294967296n + BigInt(u32(bytes, offset + 4)));
}

export function parseSidx(bytes, absoluteStart) {
  let offset = 0;
  let box;
  while (offset + 8 <= bytes.length) {
    const size = u32(bytes, offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (type === "sidx") {
      box = { offset, size };
      break;
    }
    if (!size) break;
    offset += size;
  }
  if (!box) throw new Error("DASH index did not contain sidx");
  offset = box.offset + 8;
  const version = bytes[offset];
  offset += 8;
  const timescale = u32(bytes, offset);
  offset += 4;
  const width = version === 0 ? 4 : 8;
  const readTime = version === 0 ? u32 : u64;
  const earliest = readTime(bytes, offset);
  const firstOffset = readTime(bytes, offset + width);
  offset += 2 * width + 2;
  const count = (bytes[offset] << 8) | bytes[offset + 1];
  offset += 2;
  let byte = absoluteStart + box.offset + box.size + firstOffset;
  let time = earliest / timescale;
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const reference = u32(bytes, offset);
    const size = reference & 0x7fffffff;
    const duration = u32(bytes, offset + 4) / timescale;
    if (!(reference >>> 31)) entries.push({ i: index, start: byte, end: byte + size - 1, t0: time, t1: time + duration });
    byte += size;
    time += duration;
    offset += 12;
  }
  return entries;
}
