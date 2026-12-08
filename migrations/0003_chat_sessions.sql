-- Migration 0003: Chat Sessions for WhatsApp & Instagram Automated Ordering
-- Apply this in Cloudflare Dashboard -> Workers & Pages -> D1 -> nuttyment-orders -> Console

CREATE TABLE IF NOT EXISTS chat_sessions (
  session_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  customer_name TEXT,
  state TEXT NOT NULL DEFAULT 'START',
  session_data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_sender ON chat_sessions(channel, sender_id);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated ON chat_sessions(updated_at DESC);
