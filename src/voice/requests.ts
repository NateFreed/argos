// note_request: change requests the owner makes by voice ("I wish it could ..."), saved for the
// coordinator and builder agents as "From voice: ...". Read them with GET /api/voice/requests.
// The table belongs to the voice module and is created here, apart from db.ts's migrations.

import { Database } from "bun:sqlite";

export type VoiceRequest = { id: number; text: string; agent: string; created: string };

export function voiceRequests(db: Database = new Database(":memory:")) {
  db.run(`CREATE TABLE IF NOT EXISTS voice_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    agent TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL
  )`);
  const insert = db.prepare("INSERT INTO voice_requests (text, agent, created) VALUES (?, ?, ?) RETURNING id");
  const recent = db.prepare("SELECT id, text, agent, created FROM voice_requests ORDER BY id DESC LIMIT ?");
  return {
    add(text: string, agent: string, now = new Date()): VoiceRequest {
      const row = { text: `From voice: ${text}`, agent, created: now.toISOString() };
      const { id } = insert.get(row.text, row.agent, row.created) as { id: number };
      return { id, ...row };
    },
    list(limit = 50): VoiceRequest[] {
      return recent.all(Math.max(1, Math.min(200, limit))) as VoiceRequest[];
    },
  };
}
export type VoiceRequests = ReturnType<typeof voiceRequests>;
