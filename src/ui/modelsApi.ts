/**
 * Authenticated HTTP client for /cc-router/models.
 *
 * Used by the dashboard so local and remote client mode can inspect discovered
 * provider models and change router defaults through the same management API.
 */

const REQUEST_TIMEOUT_MS = 5_000;

export interface ModelEntry {
  id: string;
  object?: string;
  owned_by?: string;
}

export interface ModelRoutingView {
  anthropicDefaultModel?: string;
  openAIDefaultModel?: string;
  anthropicAliases?: Record<string, string>;
  openAIAliases?: Record<string, string>;
}

export interface ModelsStatus {
  routing: ModelRoutingView;
  models: ModelEntry[];
}

export interface ModelDefaultsPatch {
  claudeModel?: string;
  openAIModel?: string;
}

export interface ModelsApi {
  list(): Promise<ModelsStatus>;
  setDefaults(patch: ModelDefaultsPatch): Promise<ModelsStatus>;
}

export function createModelsApi(baseUrl: string, authToken?: string): ModelsApi {
  const endpoint = baseUrl.replace(/\/+$/, "") + "/cc-router/models";
  const authHeaders: Record<string, string> = authToken
    ? { authorization: `Bearer ${authToken}` }
    : {};

  async function send(method: "GET" | "PATCH", body?: unknown): Promise<ModelsStatus> {
    const res = await fetch(endpoint, {
      method,
      headers: {
        ...authHeaders,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      let detail = "";
      try {
        const data = await res.json() as { error?: string };
        if (data?.error) detail = `: ${data.error}`;
      } catch { /* best effort */ }
      throw new Error(`HTTP ${res.status}${detail}`);
    }

    // Shape-check the body like accountsApi does: a model entry without a
    // string id used to reach the Ink render and crash the whole dashboard.
    const data: unknown = await res.json();
    const payload = isRecord(data) ? data : {};
    return {
      routing: publicRouting(payload.routing),
      models: Array.isArray(payload.models) ? payload.models.flatMap(publicModelEntry) : [],
    };
  }

  return {
    list() {
      return send("GET");
    },
    setDefaults(patch) {
      return send("PATCH", patch);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function publicModelEntry(value: unknown): ModelEntry[] {
  if (!isRecord(value) || typeof value.id !== "string" || value.id === "") return [];
  return [{
    id: value.id,
    ...(typeof value.object === "string" ? { object: value.object } : {}),
    ...(typeof value.owned_by === "string" ? { owned_by: value.owned_by } : {}),
  }];
}

function publicRouting(value: unknown): ModelRoutingView {
  if (!isRecord(value)) return {};
  const aliases = (raw: unknown): Record<string, string> | undefined => isRecord(raw)
    ? Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : undefined;
  const anthropicAliases = aliases(value.anthropicAliases);
  const openAIAliases = aliases(value.openAIAliases);
  return {
    ...(typeof value.anthropicDefaultModel === "string" ? { anthropicDefaultModel: value.anthropicDefaultModel } : {}),
    ...(typeof value.openAIDefaultModel === "string" ? { openAIDefaultModel: value.openAIDefaultModel } : {}),
    ...(anthropicAliases ? { anthropicAliases } : {}),
    ...(openAIAliases ? { openAIAliases } : {}),
  };
}
