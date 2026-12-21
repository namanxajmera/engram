const EMBEDDING_MODEL = "text-embedding-3-small";
const API = "https://api.openai.com/v1";

async function post<T>(apiKey: string, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`OpenAI ${path} failed with ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return res.json() as Promise<T>;
}

/** Embeds up to 2048 texts in one call. Output order matches input order. */
export async function embed(apiKey: string, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const res = await post<{ data: { index: number; embedding: number[] }[] }>(apiKey, "/embeddings", {
    model: EMBEDDING_MODEL,
    input: texts,
  });
  return res.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
}

/** Reverse HyDE: questions this fact answers. Searched alongside the content itself. */
export async function generateQuestions(
  apiKey: string,
  model: string,
  content: string,
  memoryType: string,
): Promise<string[]> {
  const res = await post<{ choices: { message: { content: string | null } }[] }>(apiKey, "/chat/completions", {
    model,
    messages: [
      {
        role: "system",
        content:
          "Generate 3-5 short questions that this fact could answer. Return only the questions, one per line. No numbering or bullets.",
      },
      { role: "user", content: `[${memoryType}] ${content}` },
    ],
    max_completion_tokens: 200,
    // Reasoning models spend completion tokens on reasoning first. With effort "none" the whole
    // 200-token budget goes to the questions. Reasoning models reject a custom temperature.
    reasoning_effort: "none",
  });
  const questions = (res.choices[0]?.message.content ?? "")
    .split("\n")
    .map((q) => q.trim())
    .filter(Boolean);
  // An empty answer must fail, so the queue retries and logs it instead of storing no questions.
  if (questions.length === 0) throw new Error(`${model} returned no questions`);
  return questions;
}
