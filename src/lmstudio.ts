/**
 * LM Studio REST API client.
 * Uses the native REST endpoint POST /api/v1/chat with the `input` array
 * format (text + image data_url items), confirmed from LM Studio docs.
 */

const BASE_URL = process.env.LMSTUDIO_BASE_URL ?? "http://localhost:1234";
export const MODEL =
  process.env.LMSTUDIO_MODEL ?? "lmstudio-community/ornith-1.0-35b-mlx";
const TOKEN = process.env.LMSTUDIO_API_TOKEN;

export interface ChatInputItem {
  type: "text" | "image";
  content?: string;
  data_url?: string;
}

export interface ChatResult {
  content: string;
  stats: Record<string, unknown>;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;

  const res = await fetch(`${BASE_URL}${path}`, {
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
  const body: Record<string, unknown> = {
    model: opts.model ?? MODEL,
    input,
    temperature: opts.temperature ?? 0,
    store: false,
  };
  if (opts.systemPrompt) body.system_prompt = opts.systemPrompt;
  if (opts.maxOutputTokens) body.max_output_tokens = opts.maxOutputTokens;
  if (opts.reasoning) body.reasoning = opts.reasoning;

  const data = await post<ChatApiResponse>("/api/v1/chat", body);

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
  const res = await fetch(`${BASE_URL}/api/v1/models`, {
    headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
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
