import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

const idPattern = /^[a-f0-9]{32}$/;
// A token issued with ttl null never expires; it stores this time instead.
export const CLIENT_TOKEN_NEVER_EXPIRES_AT = 253402300799;
const digest = token => createHash("sha256").update(token).digest();

// CLI and gateway run in separate processes. Each grant owns one file, so
// revoking it never rewrites another grant or the live OAuth store.
export class ClientTokens {
  constructor(storeFile, resource) {
    this.dir = path.resolve(storeFile + ".tokens");
    this.resource = resource.href;
  }

  file(id) {
    if (!idPattern.test(id)) throw new Error("Expected the token ID from host:token list.");
    return path.join(this.dir, id + ".json");
  }

  async issue({ name, scope, ttl }) {
    const id = randomBytes(16).toString("hex");
    const token = `host_${id}.${randomBytes(32).toString("base64url")}`;
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = ttl == null ? CLIENT_TOKEN_NEVER_EXPIRES_AT : issuedAt + ttl;
    const grant = { name, scope, resource: this.resource, issuedAt, expiresAt, digest: digest(token).toString("hex") };
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(this.file(id), JSON.stringify(grant) + "\n", { flag: "wx", mode: 0o600 });
    return token;
  }

  async list() {
    const files = await fs.readdir(this.dir).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return Promise.all(files.filter(file => file.endsWith(".json")).map(async file => {
      const id = file.slice(0, -5);
      const { name, scope, resource, issuedAt, expiresAt } = JSON.parse(await fs.readFile(this.file(id), "utf8"));
      return { id, name, scope, resource, issuedAt, expiresAt };
    }));
  }

  async revoke(id) {
    await fs.rm(this.file(id), { force: true });
  }

  async verify(token) {
    const match = /^host_([a-f0-9]{32})\.[A-Za-z0-9_-]{43}$/.exec(token);
    if (!match) throw new InvalidTokenError("Invalid client token.");
    const id = match[1];
    let grant;
    try {
      grant = JSON.parse(await fs.readFile(this.file(id), "utf8"));
    } catch {
      throw new InvalidTokenError("Invalid client token.");
    }
    if (grant?.resource !== this.resource || typeof grant.scope !== "string" || !grant.scope ||
        !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now() / 1000 ||
        typeof grant.digest !== "string" || !/^[a-f0-9]{64}$/.test(grant.digest) ||
        !timingSafeEqual(digest(token), Buffer.from(grant.digest, "hex"))) {
      throw new InvalidTokenError("Invalid or expired client token.");
    }
    return { token, clientId: "host_" + id, scopes: [grant.scope], resource: grant.resource, expiresAt: grant.expiresAt };
  }
}
