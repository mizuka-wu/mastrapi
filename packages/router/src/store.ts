import type { DatabaseSync } from "node:sqlite";

export interface RouterMessage {
  role: "user" | "assistant";
  content: string;
  ts: string;
}

/** Router chat history lives in the same sqlite file as the engine (auditable, archived later by agent-git). */
export class RouterStore {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS router_message(
      session_id TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      role       TEXT NOT NULL,
      content    TEXT NOT NULL,
      ts         TEXT NOT NULL,
      PRIMARY KEY(session_id, seq)
    )`);
  }

  append(sessionId: string, role: RouterMessage["role"], content: string): void {
    const next = (this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM router_message WHERE session_id = ?")
      .get(sessionId) as { n: number }).n;
    this.db
      .prepare("INSERT INTO router_message(session_id, seq, role, content, ts) VALUES(?,?,?,?,?)")
      .run(sessionId, next, role, content, new Date().toISOString());
  }

  /** Last `limit` messages, chronological. */
  history(sessionId: string, limit = 30): RouterMessage[] {
    const rows = this.db
      .prepare("SELECT role, content, ts FROM router_message WHERE session_id = ? ORDER BY seq DESC LIMIT ?")
      .all(sessionId, limit) as unknown as RouterMessage[];
    return rows.reverse();
  }
}
