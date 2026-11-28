/**
 * LM Studio REST API client.
 * Uses the native REST endpoint POST /api/v1/chat with the `input` array
 * format (text + image data_url items), confirmed from LM Studio docs.
 *
 * Endpoint, model and optional token come from local-vision.json (see
 * ./config.ts), read per request so a settings fix needs no restart.
 */
import { loadConfig, type VisionConfig } from "./config";

export interface ChatInputItem {
  type: "text" | "image";
  content?: string;
  data_url?: string;
}

export interface ChatResult {
  content: string;
  stats: Record<string, unknown>;
}

async function post<T>(
  path: string,
  body: unknown,
  config: VisionConfig,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiToken) headers.Authorization = `Bearer ${config.apiToken}`;

  const res = await fetch(`${config.baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`LM Studio ${path} -> ${res.status}: ${text.slice(0, 500)}`);
  }
  return (await res.json()) as T;
}

/** Normalize user-supplied image input to a data URL. */
export function toDataUrl(
  image: string,
  mimeType = "image/png",
): string {
  if (image.startsWith("data:")) return image;
  // raw base64
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(image.slice(0, 256))) {
    throw new Error("image must be a base64 string or a data: URL");
  }
  return `data:${mimeType};base64,${image.replace(/\s/g, "")}`;
}

interface ChatApiResponse {
  output?: Array<{
    type: string;
    content?: string;
  }>;
  stats?: Record<string, unknown>;
}

export async function chat(
  input: ChatInputItem[],
  opts: {
    systemPrompt?: string;
    temperature?: number;
    maxOutputTokens?: number;
    model?: string;
    reasoning?: "off" | "low" | "medium" | "high" | "on";
  } = {},
): Promise<ChatResult> {
  const config = loadConfig();
  const body: Record<string, unknown> = {
    model: opts.model ?? config.model,
    input,
    temperature: opts.temperature ?? 0,
    store: false,
  };
  if (opts.systemPrompt) body.system_prompt = opts.systemPrompt;
  if (opts.maxOutputTokens) body.max_output_tokens = opts.maxOutputTokens;
  if (opts.reasoning) body.reasoning = opts.reasoning;

  const data = await post<ChatApiResponse>("/api/v1/chat", body, config);

  const message = (data.output ?? []).find((o) => o.type === "message");
  if (!message) {
    throw new Error(
      `LM Studio returned no message output: ${JSON.stringify(data.output).slice(0, 500)}`,
    );
  }
  return { content: message.content ?? "", stats: data.stats ?? {} };
}

interface ModelsApiResponse {
  data?: Array<{ id?: string }>;
  models?: Array<{ publisher?: string; key?: string }>;
}

export async function listModels(): Promise<string[]> {
  const config = loadConfig();
  const res = await fetch(`${config.baseUrl}/api/v1/models`, {
    headers: config.apiToken
      ? { Authorization: `Bearer ${config.apiToken}` }
      : {},
  });
  if (!res.ok) throw new Error(`LM Studio /api/v1/models -> ${res.status}`);
  const data = (await res.json()) as ModelsApiResponse;
  if (data.models) {
    return data.models
      .map((m) => (m.publisher ? `${m.publisher}/${m.key}` : m.key ?? ""))
      .filter(Boolean);
  }
  return (data.data ?? []).map((m) => m.id ?? "").filter(Boolean);
}
