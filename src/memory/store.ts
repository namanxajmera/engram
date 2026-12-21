import { DurableObject } from "cloudflare:workers";

import { embed, generateQuestions } from "./openai";
import { escapeFts, fromBlob, rrf, toBlob, topBySimilarity } from "./ranking";

export const VALID_MEMORY_TYPES = new Set(["user", "feedback", "project", "reference", "general"]);
export const MAX_SOURCE_LENGTH = 50;
export const MAX_CONTENT_LENGTH = 10_000;
export const MAX_LIMIT = 100;
const MAX_HISTORY = 50;
const QUESTION_BATCH = 10;
const QUESTION_MAX_ATTEMPTS = 3;
const QUESTION_RETRY_MS = 60_000;

const COLS = "id, content, tags, memory_type, metadata, source, valid_at, invalid_at, created_at, updated_at";
const TAG_FILTER = " AND EXISTS (SELECT 1 FROM json_each(tags) WHERE json_each.value = ?)";

export type HistoryEntry = {
  content: string;
  source: string | null;
  valid_at: string | null;
  invalid_at: string;
  updated_at: string;
};

export type Memory = {
  id: number;
  content: string;
  memory_type: string;
  source: string | null;
  valid_at: string | null;
  invalid_at: string | null;
  created_at: string;
  updated_at: string;
  tags: string[];
  history?: HistoryEntry[];
};

type Row = Record<string, SqlStorageValue>;

/** Same shape as Python's datetime.now(UTC).isoformat(), so old and new rows sort together. */
function now(): string {
  return new Date().toISOString().replace("Z", "+00:00");
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toMemory(row: Row): Memory {
  const memory: Memory = {
    id: row.id as number,
    content: row.content as string,
    memory_type: row.memory_type as string,
    source: row.source as string | null,
    valid_at: row.valid_at as string | null,
    invalid_at: row.invalid_at as string | null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    tags: JSON.parse(row.tags as string),
  };
  const meta = JSON.parse((row.metadata as string) || "{}");
  if (meta?.history?.length) memory.history = meta.history;
  return memory;
}

/**
 * All memories live in one SQLite-backed Durable Object (one owner, one instance).
 * Vectors are compared in memory: a few thousand 1536-dim vectors take milliseconds.
 */
export class MemoryStore extends DurableObject<Env> {
  private sql: SqlStorage;
  private memoryVectors: Map<number, Float32Array> | null = null;
  private questionVectors: { key: number; vector: Float32Array }[] | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content_hash TEXT UNIQUE NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        memory_type TEXT NOT NULL DEFAULT 'general',
        metadata TEXT NOT NULL DEFAULT '{}',
        source TEXT DEFAULT 'unknown',
        valid_at TEXT,
        invalid_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        embedding BLOB
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        content, content='memories', content_rowid='id', tokenize='porter'
      );
      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memory_fts(rowid, content) VALUES (new.id, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, content) VALUES('delete', old.id, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF content ON memories BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, content) VALUES('delete', old.id, old.content);
        INSERT INTO memory_fts(rowid, content) VALUES (new.id, new.content);
      END;
      CREATE TABLE IF NOT EXISTS memory_questions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id INTEGER NOT NULL,
        question TEXT NOT NULL,
        embedding BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mq_mid ON memory_questions(memory_id);
      CREATE TABLE IF NOT EXISTS question_queue (
        memory_id INTEGER PRIMARY KEY,
        content_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL
      );
    `);
  }

  // ── Reads ────────────────────────────────────────────────────────────────

  get(id: number): Memory | null {
    const rows = this.sql.exec(`SELECT ${COLS} FROM memories WHERE id = ? AND deleted_at IS NULL`, id).toArray();
    return rows.length ? toMemory(rows[0]) : null;
  }

  list(opts: { memoryType?: string | null; tag?: string | null; offset?: number; limit?: number | null }): Memory[] {
    let query = `SELECT ${COLS} FROM memories WHERE deleted_at IS NULL`;
    const params: SqlStorageValue[] = [];
    if (opts.memoryType) {
      query += " AND memory_type = ?";
      params.push(opts.memoryType);
    }
    if (opts.tag) {
      query += TAG_FILTER;
      params.push(opts.tag);
    }
    query += " ORDER BY updated_at DESC";
    if (opts.limit !== null) {
      query += " LIMIT ? OFFSET ?";
      params.push(Math.min(opts.limit ?? 20, MAX_LIMIT), Math.max(opts.offset ?? 0, 0));
    }
    return this.sql.exec(query, ...params).toArray().map(toMemory);
  }

  profile(limit = 70): { user: string[]; feedback: string[] } {
    const rows = this.sql
      .exec(
        `SELECT content, memory_type FROM memories
         WHERE deleted_at IS NULL AND memory_type IN ('user', 'feedback')
         ORDER BY memory_type, updated_at DESC LIMIT ?`,
        Math.min(limit, MAX_LIMIT),
      )
      .toArray();
    const result = { user: [] as string[], feedback: [] as string[] };
    for (const r of rows) result[r.memory_type as "user" | "feedback"].push(r.content as string);
    return result;
  }

  tagCounts(): Record<string, number> {
    const rows = this.sql
      .exec(
        `SELECT j.value AS tag, COUNT(*) AS cnt FROM memories, json_each(memories.tags) AS j
         WHERE deleted_at IS NULL GROUP BY j.value`,
      )
      .toArray();
    return Object.fromEntries(rows.map((r) => [r.tag as string, r.cnt as number]));
  }

  stats(): { memories: number; withEmbedding: number; questions: number; queued: number } {
    const one = (q: string) => this.sql.exec(q).one().n as number;
    return {
      memories: one("SELECT COUNT(*) AS n FROM memories WHERE deleted_at IS NULL"),
      withEmbedding: one("SELECT COUNT(*) AS n FROM memories WHERE deleted_at IS NULL AND embedding IS NOT NULL"),
      questions: one("SELECT COUNT(*) AS n FROM memory_questions"),
      queued: one("SELECT COUNT(*) AS n FROM question_queue"),
    };
  }

  async findDuplicate(content: string): Promise<number | null> {
    const hash = await sha256(content);
    const rows = this.sql
      .exec("SELECT id FROM memories WHERE content_hash = ? AND deleted_at IS NULL", hash)
      .toArray();
    return rows.length ? (rows[0].id as number) : null;
  }

  // ── Writes ───────────────────────────────────────────────────────────────

  async add(input: {
    content: string;
    embedding: number[];
    tags: string[];
    memoryType: string;
    source: string;
    validAt: string;
  }): Promise<{ id: number; content_hash: string; status: "created" } | { status: "duplicate" }> {
    const hash = await sha256(input.content);
    if (this.sql.exec("SELECT 1 FROM memories WHERE content_hash = ?", hash).toArray().length) {
      return { status: "duplicate" };
    }
    const ts = now();
    const id = this.sql
      .exec(
        `INSERT INTO memories (content_hash, content, tags, memory_type, source, valid_at, created_at, updated_at, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        hash,
        input.content,
        JSON.stringify(input.tags),
        input.memoryType,
        input.source,
        input.validAt,
        ts,
        ts,
        toBlob(input.embedding),
      )
      .one().id as number;
    this.memoryVectors?.set(id, Float32Array.from(input.embedding));
    await this.enqueueQuestions(id, hash);
    return { id, content_hash: hash, status: "created" };
  }

  async update(input: {
    id: number;
    source: string;
    content?: string | null;
    embedding?: number[] | null;
    tags?: string[] | null;
    memoryType?: string | null;
    validAt?: string | null;
  }): Promise<Memory | null> {
    const existing = this.get(input.id);
    if (!existing) return null;
    const ts = now();
    const sets: string[] = [];
    const params: SqlStorageValue[] = [];
    let newHash: string | null = null;
    if (input.content != null) {
      newHash = await sha256(input.content);
      const history = (existing.history ?? []).slice(-MAX_HISTORY);
      history.push({
        content: existing.content,
        source: existing.source,
        valid_at: existing.valid_at,
        invalid_at: ts,
        updated_at: existing.updated_at,
      });
      sets.push("content = ?", "content_hash = ?", "metadata = ?");
      params.push(input.content, newHash, JSON.stringify({ history }));
    }
    const optional: [string, SqlStorageValue | undefined][] = [
      ["valid_at", input.validAt ?? undefined],
      ["tags", input.tags != null ? JSON.stringify(input.tags) : undefined],
      ["memory_type", input.memoryType ?? undefined],
    ];
    for (const [column, value] of optional) {
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(value);
    }
    sets.push("source = ?", "updated_at = ?");
    params.push(input.source, ts);
    if (input.embedding != null) {
      sets.push("embedding = ?");
      params.push(toBlob(input.embedding));
    }
    this.sql.exec(`UPDATE memories SET ${sets.join(", ")} WHERE id = ?`, ...params, input.id);
    if (input.embedding != null) this.memoryVectors?.set(input.id, Float32Array.from(input.embedding));
    if (newHash) await this.enqueueQuestions(input.id, newHash);
    return this.get(input.id);
  }

  remove(id: number): boolean {
    const cursor = this.sql.exec("UPDATE memories SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL", now(), id);
    this.memoryVectors?.delete(id);
    this.questionVectors = null;
    return cursor.rowsWritten > 0;
  }

  // ── Search ───────────────────────────────────────────────────────────────

  private loadMemoryVectors(): Map<number, Float32Array> {
    if (!this.memoryVectors) {
      this.memoryVectors = new Map();
      const rows = this.sql.exec(
        "SELECT id, embedding FROM memories WHERE deleted_at IS NULL AND embedding IS NOT NULL",
      );
      for (const r of rows) this.memoryVectors.set(r.id as number, fromBlob(r.embedding as ArrayBuffer));
    }
    return this.memoryVectors;
  }

  private loadQuestionVectors(): { key: number; vector: Float32Array }[] {
    if (!this.questionVectors) {
      this.questionVectors = this.sql
        .exec(
          `SELECT q.memory_id, q.embedding FROM memory_questions q
           JOIN memories m ON m.id = q.memory_id WHERE m.deleted_at IS NULL`,
        )
        .toArray()
        .map((r) => ({ key: r.memory_id as number, vector: fromBlob(r.embedding as ArrayBuffer) }));
    }
    return this.questionVectors;
  }

  /** Hybrid retrieval: content vectors + question vectors (Reverse HyDE) + BM25, fused with RRF. */
  retrieve(input: { embedding: number[]; query: string; tag?: string | null; limit: number }): {
    memory: Memory;
    score: number;
  }[] {
    const fetchLimit = Math.max(input.limit * 5, 20);
    const query = Float32Array.from(input.embedding);
    const vectors = [...this.loadMemoryVectors()].map(([key, vector]) => ({ key, vector }));
    const vec = topBySimilarity(query, vectors, fetchLimit);
    const hyde = topBySimilarity(query, this.loadQuestionVectors(), fetchLimit);
    const escaped = escapeFts(input.query);
    const bm25 = escaped
      ? this.sql
          .exec("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ? ORDER BY rank LIMIT ?", escaped, fetchLimit)
          .toArray()
          .map((r) => r.rowid as number)
      : [];

    const ranked = rrf([vec, hyde, bm25]).slice(0, fetchLimit);
    if (!ranked.length) return [];
    const params: SqlStorageValue[] = [JSON.stringify(ranked.map((r) => r.id))];
    let sql = `SELECT ${COLS} FROM memories WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`;
    if (input.tag) {
      sql += TAG_FILTER;
      params.push(input.tag);
    }
    const rows = new Map(this.sql.exec(sql, ...params).toArray().map((r) => [r.id as number, r]));
    return ranked.filter((r) => rows.has(r.id)).map((r) => ({ memory: toMemory(rows.get(r.id)!), score: r.score }));
  }

  // ── Import from the Railway export ──────────────────────────────────────

  /** Inserts memories with their original ids, so ids that agents already know stay valid. */
  async importBatch(items: { memory: Memory; embedding: number[] }[]): Promise<{ inserted: number; skipped: number }> {
    let inserted = 0;
    let skipped = 0;
    for (const { memory: m, embedding } of items) {
      const hash = await sha256(m.content);
      const exists = this.sql.exec("SELECT 1 FROM memories WHERE id = ? OR content_hash = ?", m.id, hash).toArray();
      if (exists.length) {
        skipped++;
        continue;
      }
      this.sql.exec(
        `INSERT INTO memories (id, content_hash, content, tags, memory_type, metadata, source, valid_at, invalid_at,
                               created_at, updated_at, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.id,
        hash,
        m.content,
        JSON.stringify(m.tags ?? []),
        m.memory_type,
        JSON.stringify(m.history?.length ? { history: m.history } : {}),
        m.source,
        m.valid_at,
        m.invalid_at,
        m.created_at,
        m.updated_at,
        toBlob(embedding),
      );
      await this.enqueueQuestions(m.id, hash);
      inserted++;
    }
    this.memoryVectors = null;
    return { inserted, skipped };
  }

  // ── Background question indexing ────────────────────────────────────────

  private async enqueueQuestions(memoryId: number, contentHash: string) {
    this.sql.exec(
      `INSERT INTO question_queue (memory_id, content_hash, attempts, next_at) VALUES (?, ?, 0, ?)
       ON CONFLICT(memory_id) DO UPDATE SET content_hash = excluded.content_hash, attempts = 0, next_at = excluded.next_at`,
      memoryId,
      contentHash,
      Date.now(),
    );
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const due = this.sql
      .exec(
        "SELECT memory_id, content_hash, attempts FROM question_queue WHERE next_at <= ? ORDER BY next_at LIMIT ?",
        Date.now(),
        QUESTION_BATCH,
      )
      .toArray();
    await Promise.all(
      due.map((job) => this.indexQuestions(job.memory_id as number, job.content_hash as string, job.attempts as number)),
    );
    const next = this.sql.exec("SELECT MIN(next_at) AS t FROM question_queue").one().t as number | null;
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  private async indexQuestions(memoryId: number, contentHash: string, attempts: number) {
    const row = this.sql
      .exec("SELECT content, memory_type, content_hash FROM memories WHERE id = ? AND deleted_at IS NULL", memoryId)
      .toArray()[0];
    if (!row || row.content_hash !== contentHash) {
      this.sql.exec("DELETE FROM question_queue WHERE memory_id = ? AND content_hash = ?", memoryId, contentHash);
      return;
    }
    try {
      const key = this.env.OPENAI_API_KEY;
      const questions = await generateQuestions(key, this.env.QUESTION_MODEL, row.content as string, row.memory_type as string);
      const embeddings = await embed(key, questions);
      // The memory may have changed while OpenAI was answering. Only store questions for the current text.
      const current = this.sql.exec("SELECT content_hash FROM memories WHERE id = ?", memoryId).toArray()[0];
      if (current?.content_hash !== contentHash) return;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM memory_questions WHERE memory_id = ?", memoryId);
        questions.forEach((q, i) =>
          this.sql.exec(
            "INSERT INTO memory_questions (memory_id, question, embedding) VALUES (?, ?, ?)",
            memoryId,
            q,
            toBlob(embeddings[i]),
          ),
        );
        this.sql.exec("DELETE FROM question_queue WHERE memory_id = ? AND content_hash = ?", memoryId, contentHash);
      });
      this.questionVectors = null;
      console.log(JSON.stringify({ event: "questions_indexed", memoryId, model: this.env.QUESTION_MODEL, count: questions.length }));
    } catch (error) {
      console.warn(
        JSON.stringify({ event: "questions_failed", memoryId, model: this.env.QUESTION_MODEL, attempt: attempts + 1, error: String(error).slice(0, 300) }),
      );
      if (attempts + 1 >= QUESTION_MAX_ATTEMPTS) {
        console.error(`Question indexing failed for memory ${memoryId} after ${attempts + 1} attempts`, error);
        this.sql.exec("DELETE FROM question_queue WHERE memory_id = ? AND content_hash = ?", memoryId, contentHash);
        return;
      }
      this.sql.exec(
        "UPDATE question_queue SET attempts = ?, next_at = ? WHERE memory_id = ? AND content_hash = ?",
        attempts + 1,
        Date.now() + QUESTION_RETRY_MS * (attempts + 1),
        memoryId,
        contentHash,
      );
    }
  }
}
