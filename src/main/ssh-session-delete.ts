import { SSH_SESSION_CONVERSATION_HELPERS } from "./session-conversation";

/** Native SSH fallback, mirroring sessions.ts deletion without requiring a dashboard. */
export const SSH_SESSION_DELETE_SCRIPT = String.raw`
import json
import os
import re
import sqlite3
import sys
import time
from pathlib import Path

${SSH_SESSION_CONVERSATION_HELPERS}

payload = json.load(sys.stdin)
profile = payload.get("profile") or "default"
if not isinstance(profile, str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._-]*", profile):
    raise ValueError("Invalid PersonalAI profile name")
ids = list(dict.fromkeys(item.strip() for item in payload.get("sessionIds", []) if isinstance(item, str) and item.strip()))
root = Path(os.path.expanduser("~/.hermes"))
if profile != "default":
    root = root / "profiles" / profile
db = root / "state.db"
result = {"requested": len(ids), "deleted": 0}
if not ids or not db.exists():
    print(json.dumps(result))
    sys.exit(0)

# rw refuses to create a database if it disappears after the existence check.
conn = sqlite3.connect(db.resolve().as_uri() + "?mode=rw", uri=True, timeout=5)
try:
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("BEGIN IMMEDIATE")
    tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    columns = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
    def retire_runtime_ledger(session_id):
        has_admissions = "session_admissions" in tables
        has_workers = "worker_executions" in tables
        if not has_admissions and not has_workers:
            return
        if conn.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone() is None:
            return
        live = None
        if has_admissions:
            live = conn.execute(
                "SELECT 1 FROM session_admissions WHERE target_session_id = ? AND status IN ('queued', 'started', 'unknown') LIMIT 1",
                (session_id,),
            ).fetchone()
        if live is None and has_workers:
            live = conn.execute(
                "SELECT 1 FROM worker_executions WHERE session_id = ? AND status IN ('registered', 'running', 'unknown') LIMIT 1",
                (session_id,),
            ).fetchone()
        if live is not None:
            raise RuntimeError("This conversation has an active gateway run. Wait for it to finish before deleting it.")
        if has_workers:
            if "worker_receipts" in tables:
                conn.execute(
                    "DELETE FROM worker_receipts WHERE execution_id IN (SELECT execution_id FROM worker_executions WHERE session_id = ?)",
                    (session_id,),
                )
            conn.execute("DELETE FROM worker_executions WHERE session_id = ?", (session_id,))
        if has_admissions:
            conn.execute("DELETE FROM session_admissions WHERE target_session_id = ?", (session_id,))
        if "state_meta" in tables:
            conn.execute(
                "INSERT INTO state_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                ("gateway.retired_session.v1." + session_id, json.dumps({"retired_at": time.time()})),
            )
            conn.execute("DELETE FROM state_meta WHERE key = ?", ("gateway.api.settings.v1." + session_id,))
            conn.execute("DELETE FROM state_meta WHERE key = ?", ("gateway.viewer_close.v1:" + session_id,))
            if "gateway_routing" in tables:
                conn.execute(
                    "DELETE FROM gateway_routing WHERE json_valid(entry_json) AND json_extract(entry_json, '$.session_id') = ?",
                    (session_id,),
                )
    for session_id in ids:
        # These optional desktop tables are absent from plain agent installs.
        for table in ("desktop_message_attachments", "desktop_session_continuations",
                      "desktop_session_local_errors", "desktop_session_context_folders",
                      "desktop_session_model_overrides"):
            if table in tables:
                conn.execute('DELETE FROM "' + table + '" WHERE session_id = ?', (session_id,))
        # Retire the newer gateway runtime ledger before the session row so its
        # ON DELETE RESTRICT keys and deletion guard trigger do not abort.
        retire_runtime_ledger(session_id)
        # Never cascade to unselected child sessions.
        if "parent_session_id" in columns:
            preserve_hidden_session_children(conn, columns, session_id)
            conn.execute("UPDATE sessions SET parent_session_id = NULL WHERE parent_session_id = ?", (session_id,))
        conn.execute("DELETE FROM messages WHERE session_id = ?", (session_id,))
        result["deleted"] += conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,)).rowcount
    conn.commit()
except Exception:
    conn.rollback()
    raise
finally:
    conn.close()
print(json.dumps(result))
`;
