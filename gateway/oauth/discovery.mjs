import { normalizeScopeList } from "../config.mjs";

export function quoteAuthHeaderValue(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/**
 * Scopes advertised for this request's OAuth discovery.
 * Prefer `?scope=`; if the client dropped it, recover from RFC 8707 `?resource=`
 * when that URL itself carries `scope`.
 */
export function scopesFromOAuthQuery(query = {}, options) {
  const fromScope = normalizeScopeList(query?.scope ?? [], options);
  if (fromScope.length > 0) return fromScope;

  const resource = query?.resource;
  const resourceValues = Array.isArray(resource) ? resource : resource ? [resource] : [];
  for (const value of resourceValues) {
    try {
      const fromResource = normalizeScopeList(new URL(String(value)).searchParams.getAll("scope"), options);
      if (fromResource.length > 0) return fromResource;
    } catch {
      // ignore malformed resource identifiers
    }
  }
  return [];
}

/**
 * RFC 6750 / MCP Authorization WWW-Authenticate challenge.
 * `scope` is what OpenAI uses to populate the connector permission list.
 */
export function formatBearerChallenge({
  resourceMetadataUrl,
  scopes = [],
  error,
  errorDescription,
} = {}) {
  const params = [];
  if (error) params.push(`error="${quoteAuthHeaderValue(error)}"`);
  if (errorDescription) params.push(`error_description="${quoteAuthHeaderValue(errorDescription)}"`);
  if (scopes.length > 0) params.push(`scope="${quoteAuthHeaderValue(scopes.join(" "))}"`);
  if (resourceMetadataUrl) {
    params.push(`resource_metadata="${quoteAuthHeaderValue(resourceMetadataUrl)}"`);
  }
  return params.length ? `Bearer ${params.join(", ")}` : "Bearer";
}
