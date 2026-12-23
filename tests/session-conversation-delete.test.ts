// @vitest-environment node
import Database from "better-sqlite3";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";

// Keep native production SQLite coverage in Linux CI; local macOS uses the
// same real-SQL engine adapter as the archive regressions.
vi.mock("better-sqlite3", async (importOriginal) =>
  process.platform === "linux"
    ? importOriginal()
    : {
        default: class {
          private db: DatabaseSync;
          constructor(path: string, options?: { readonly?: boolean }) {
            this.db = new DatabaseSync(path, { readOnly: options?.readonly });
          }
          exec(sql: string): void {
            this.db.exec(sql);
          }
          prepare(sql: string): ReturnType<DatabaseSync["prepare"]> {
            return this.db.prepare(sql);
          }
          transaction<Args extends unknown[], Result>(
            fn: (...args: Args) => Result,
          ): (...args: Args) => Result {
            return (...args: Args) => {
              this.db.exec("BEGIN IMMEDIATE");
              try {
                const result = fn(...args);
                this.db.exec("COMMIT");
                return result;
              } catch (error) {
                this.db.exec("ROLLBACK");
                throw error;
              }
            };
          }
          close(): void {
            this.db.close();
          }
        },
      },
);

const { testHome } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require("path");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require("os");
  return {
    testHome: fs.mkdtempSync(
      path.join(os.tmpdir(), "hermes-conversation-delete-"),
    ),
  };
});
vi.mock("../src/main/installer", () => ({ HERMES_HOME: testHome }));
vi.mock("../src/main/attachment-staging", () => ({
  clearStagedAttachments: vi.fn(),
}));
vi.mock("../src/main/locale", () => ({ getAppLocale: () => "en" }));
vi.mock("../src/shared/i18n", () => ({ t: (key: string) => key }));
vi.mock("../src/main/utils", () => ({
  profileHome: (profile?: unknown) =>
    profile && profile !== "default"
      ? join(testHome, "profiles", String(profile))
      : testHome,
  activeStateDbPath: (profile?: unknown) =>
    join(
      profile && profile !== "default"
        ? join(testHome, "profiles", String(profile))
        : testHome,
      "state.db",
    ),
  getActiveProfileNameSync: () => "default",
  safeWriteFile: (path: string, data: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, data);
  },
}));

import { closeDbConnection } from "../src/main/db";
import {
  deleteSession,
  deleteSessions,
  listSessions,
} from "../src/main/sessions";
import {
  listCachedSessions,
  syncSessionCache,
} from "../src/main/session-cache";
import { SSH_SESSION_DELETE_SCRIPT } from "../src/main/ssh-session-delete";
import { SSH_SESSION_LIST_SCRIPT } from "../src/main/session-conversation";

const databases: Database.Database[] = [];
function seed(profile: string): Database.Database {
  const home =
    profile === "default" ? testHome : join(testHome, "profiles", profile);
  mkdirSync(join(home, "desktop"), { recursive: true });
  const db = new Database(join(home, "state.db"));
  databases.push(db);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT REFERENCES sessions(id), model_config TEXT,
      source TEXT DEFAULT 'desktop', archived INTEGER DEFAULT 0, started_at INTEGER DEFAULT 100,
      ended_at INTEGER, message_count INTEGER DEFAULT 1, model TEXT DEFAULT 'test', title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id), role TEXT, content TEXT, timestamp INTEGER);
    INSERT INTO sessions (id, parent_session_id, model_config) VALUES
      ('parent',NULL,NULL),('native-child','parent','{"_delegate_from":"parent"}'),
      ('legacy-child','parent',NULL),('branch','parent','{"_branched_from":"parent"}'),
      ('reset','parent','{"_reset_from":"parent"}'),('other',NULL,NULL);
    INSERT INTO messages(session_id,role,content,timestamp) SELECT id,'user','history ' || id,100 FROM sessions;
  `);
  return db;
}
function remote(script: string, payload: unknown): unknown {
  const prefix =
    "import os\n_test_root=" +
    JSON.stringify(testHome) +
    "\n_real_expand=os.path.expanduser\nos.path.expanduser=lambda p: _test_root + p[len('~/.hermes'):] if p.startswith('~/.hermes') else _real_expand(p)\n";
  return JSON.parse(
    execFileSync("python3", ["-c", prefix + script], {
      input: JSON.stringify(payload),
      encoding: "utf8",
    }),
  );
}
function seedNativeVisibility(
  profile: string,
  hasHiddenColumn: boolean,
): Database.Database {
  const db = seed(profile);
  if (hasHiddenColumn)
    db.exec(
      "ALTER TABLE sessions ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0",
    );
  db.exec(`
    INSERT INTO sessions(id, source, started_at) VALUES ('room', 'bot_room', 500);
    INSERT INTO sessions(id, parent_session_id, model_config, started_at)
      VALUES ('hidden-branch', 'parent', '{"_branched_from":"parent"}', 400);
    UPDATE sessions SET started_at = 350 WHERE id = 'other';
    UPDATE sessions SET started_at = 300 WHERE id = 'branch';
    INSERT INTO messages(session_id, role, content, timestamp)
      VALUES ('room', 'assistant', 'room history', 500),
             ('hidden-branch', 'user', 'branch history', 400);
  `);
  if (hasHiddenColumn)
    db.exec(
      "UPDATE sessions SET hidden = 1 WHERE id IN ('room', 'hidden-branch')",
    );
  return db;
}
function assertRetained(db: Database.Database): void {
  expect(db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual(
    ["branch", "legacy-child", "native-child", "other", "reset"].map((id) => ({
      id,
    })),
  );
  expect(
    db
      .prepare(
        "SELECT parent_session_id FROM sessions WHERE id = 'legacy-child'",
      )
      .get(),
  ).toEqual({ parent_session_id: null });
  expect(
    db
      .prepare("SELECT model_config FROM sessions WHERE id = 'native-child'")
      .get(),
  ).toEqual({ model_config: '{"_delegate_from":"parent"}' });
  expect(
    db
      .prepare("SELECT model_config FROM sessions WHERE id = 'legacy-child'")
      .get(),
  ).toEqual({ model_config: null });
  expect(db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({
    n: 5,
  });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}
afterEach(() => {
  closeDbConnection();
  for (const db of databases.splice(0)) db.close();
  rmSync(testHome, { recursive: true, force: true });
});

function seedRuntimeLedger(profile: string): Database.Database {
  const home =
    profile === "default" ? testHome : join(testHome, "profiles", profile);
  mkdirSync(join(home, "desktop"), { recursive: true });
  const db = new Database(join(home, "state.db"));
  databases.push(db);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT REFERENCES sessions(id), model_config TEXT,
      source TEXT DEFAULT 'api_server', archived INTEGER DEFAULT 0, started_at INTEGER DEFAULT 100,
      ended_at INTEGER, message_count INTEGER DEFAULT 1, model TEXT DEFAULT 'test', title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id), role TEXT, content TEXT, timestamp INTEGER);
    CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE gateway_routing (scope TEXT NOT NULL DEFAULT '', session_key TEXT NOT NULL,
      entry_json TEXT NOT NULL, updated_at REAL NOT NULL, PRIMARY KEY (scope, session_key));
    CREATE TABLE session_admissions (
      admission_id TEXT PRIMARY KEY,
      target_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
      status TEXT NOT NULL);
    CREATE TABLE worker_executions (
      execution_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
      status TEXT NOT NULL);
    CREATE TABLE worker_receipts (
      execution_id TEXT NOT NULL REFERENCES worker_executions(execution_id) ON DELETE RESTRICT,
      sequence INTEGER NOT NULL,
      result_json TEXT,
      PRIMARY KEY (execution_id, sequence));
    CREATE TRIGGER sessions_runtime_ledger_delete_guard
    BEFORE DELETE ON sessions
    WHEN EXISTS (SELECT 1 FROM session_admissions WHERE target_session_id = old.id)
      OR EXISTS (SELECT 1 FROM worker_executions WHERE session_id = old.id)
    BEGIN
      SELECT RAISE(ABORT, 'Refused to delete a session that has gateway runtime history');
    END;
    INSERT INTO sessions (id) VALUES ('terminal'), ('worker'), ('busy'), ('plain');
    INSERT INTO messages(session_id, role, content, timestamp)
      VALUES ('terminal','user','history',100),('worker','user','history',100),
             ('busy','user','history',100),('plain','user','history',100);
    INSERT INTO session_admissions VALUES ('adm-terminal','terminal','terminal');
    INSERT INTO session_admissions VALUES ('adm-busy','busy','queued');
    INSERT INTO worker_executions VALUES ('exec-1','worker','terminal');
    INSERT INTO worker_receipts VALUES ('exec-1', 1, '{"ok":true}');
    INSERT INTO state_meta(key,value) VALUES
      ('gateway.api.settings.v1.terminal','{}'),
      ('gateway.api.settings.v1.worker','{}'),
      ('gateway.api.settings.v1.busy','{}'),
      ('gateway.viewer_close.v1:terminal','{}');
    INSERT INTO gateway_routing(scope, session_key, entry_json, updated_at)
      VALUES ('','key-1','{"session_id":"terminal"}',100),
             ('','key-2','{"session_id":"worker"}',100),
             ('','key-3','{"session_id":"other"}',100);
  `);
  return db;
}

// @lat: [[ssh-session-delete#Runtime ledger deletion]]
it("retires gateway runtime ledger rows before local and SSH session deletion", () => {
  const db = seedRuntimeLedger("runtime-local");
  const other = seedRuntimeLedger("runtime-ssh");

  expect(() => deleteSession("busy", "runtime-local")).toThrow(
    "active gateway run",
  );
  expect(db.prepare("SELECT id FROM sessions WHERE id = 'busy'").get()).toEqual(
    { id: "busy" },
  );
  expect(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM session_admissions WHERE target_session_id = 'busy'",
      )
      .get(),
  ).toEqual({ n: 1 });

  deleteSession("terminal", "runtime-local");
  expect(
    db.prepare("SELECT id FROM sessions WHERE id = 'terminal'").get(),
  ).toBeUndefined();
  expect(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM session_admissions WHERE target_session_id = 'terminal'",
      )
      .get(),
  ).toEqual({ n: 0 });
  const marker = db
    .prepare(
      "SELECT value FROM state_meta WHERE key = 'gateway.retired_session.v1.terminal'",
    )
    .get() as { value: string } | undefined;
  expect(JSON.parse(marker!.value)).toMatchObject({
    retired_at: expect.any(Number),
  });
  expect(
    db
      .prepare(
        "SELECT key FROM state_meta WHERE key IN ('gateway.api.settings.v1.terminal', 'gateway.viewer_close.v1:terminal')",
      )
      .all(),
  ).toEqual([]);
  expect(
    db
      .prepare("SELECT session_key FROM gateway_routing ORDER BY session_key")
      .all(),
  ).toEqual([{ session_key: "key-2" }, { session_key: "key-3" }]);

  expect(deleteSessions(["worker", "plain"], "runtime-local")).toEqual({
    requested: 2,
    deleted: 2,
  });
  expect(
    db.prepare("SELECT COUNT(*) AS n FROM worker_executions").get(),
  ).toEqual({ n: 0 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM worker_receipts").get()).toEqual(
    { n: 0 },
  );
  expect(db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([
    { id: "busy" },
  ]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

  expect(
    remote(SSH_SESSION_DELETE_SCRIPT, {
      profile: "runtime-ssh",
      sessionIds: ["terminal", "worker"],
    }),
  ).toEqual({ requested: 2, deleted: 2 });
  expect(other.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([
    { id: "busy" },
    { id: "plain" },
  ]);
  expect(
    other.prepare("SELECT COUNT(*) AS n FROM worker_receipts").get(),
  ).toEqual({ n: 0 });
  expect(
    other
      .prepare(
        "SELECT COUNT(*) AS n FROM session_admissions WHERE target_session_id = 'terminal'",
      )
      .get(),
  ).toEqual({ n: 0 });
  expect(
    other
      .prepare(
        "SELECT key FROM state_meta WHERE key = 'gateway.retired_session.v1.worker'",
      )
      .get(),
  ).toEqual({ key: "gateway.retired_session.v1.worker" });
  expect(other.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

  expect(() =>
    remote(SSH_SESSION_DELETE_SCRIPT, {
      profile: "runtime-ssh",
      sessionIds: ["busy"],
    }),
  ).toThrow(/active gateway run/);
  expect(
    other.prepare("SELECT id FROM sessions WHERE id = 'busy'").get(),
  ).toEqual({ id: "busy" });
});

describe("native hidden-session visibility", () => {
  // @lat: [[sidebar-navigation#Conversations, not child sessions#Native hidden visibility]]
  it.each([false, true])(
    "filters local lists and cache before pagination when hidden exists: %s",
    (hasHiddenColumn) => {
      const db = seedNativeVisibility("work", hasHiddenColumn);
      const other = seedNativeVisibility("default", false);
      const expected = hasHiddenColumn
        ? ["branch", "other", "parent", "reset"]
        : ["branch", "hidden-branch", "other", "parent", "reset", "room"];
      expect(
        listSessions(30, 0, "work")
          .map((row) => row.id)
          .sort(),
      ).toEqual(expected);
      expect(listSessions(1, 0, "work").map((row) => row.id)).toEqual([
        hasHiddenColumn ? "other" : "room",
      ]);
      expect(
        syncSessionCache("work")
          .map((row) => row.id)
          .sort(),
      ).toEqual(expected);
      expect(listCachedSessions(1, 0, "work").map((row) => row.id)).toEqual([
        hasHiddenColumn ? "other" : "room",
      ]);
      if (hasHiddenColumn) {
        db.exec("UPDATE sessions SET hidden = 0 WHERE id = 'room'");
        expect(syncSessionCache("work").map((row) => row.id)).toContain("room");
        db.exec("UPDATE sessions SET hidden = 1 WHERE id = 'room'");
        expect(syncSessionCache("work").map((row) => row.id)).not.toContain(
          "room",
        );
        expect(
          listCachedSessions(30, 0, "work").map((row) => row.id),
        ).not.toContain("room");
      }
      expect(listSessions(30, 0, "default").map((row) => row.id)).toContain(
        "room",
      );
      expect(
        db
          .prepare("SELECT content FROM messages WHERE session_id = 'room'")
          .all(),
      ).toEqual([{ content: "room history" }]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(other.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(
        {
          n: 8,
        },
      );
    },
  );

  // @lat: [[sidebar-navigation#Conversations, not child sessions#SSH native hidden visibility]]
  it.each([false, true])(
    "executes schema-aware SSH hidden filtering without changing history: %s",
    (hasHiddenColumn) => {
      const db = seedNativeVisibility("_work", hasHiddenColumn);
      seedNativeVisibility("default", false);
      const list = (profile: string, limit = 30): string[] =>
        (
          remote(SSH_SESSION_LIST_SCRIPT, { profile, limit }) as Array<{
            id: string;
          }>
        ).map((row) => row.id);
      expect(list("_work").sort()).toEqual(
        hasHiddenColumn
          ? ["branch", "other", "parent", "reset"]
          : ["branch", "hidden-branch", "other", "parent", "reset", "room"],
      );
      expect(list("_work", 1)).toEqual([hasHiddenColumn ? "other" : "room"]);
      expect(list("default")).toContain("room");
      expect(
        db
          .prepare("SELECT content FROM messages WHERE session_id = 'room'")
          .all(),
      ).toEqual([{ content: "room history" }]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    },
  );
});

describe("conversation visibility after actual deletion", () => {
  // @lat: [[sidebar-navigation#Conversations, not child sessions#Local deletion and cache reconciliation]]
  it.each(["single", "batch"])(
    "retains hidden child history after %s local deletion and cache sync",
    (mode) => {
      const db = seed("work");
      const other = seed("default");
      expect(
        syncSessionCache("work")
          .map((row) => row.id)
          .sort(),
      ).toEqual(["branch", "other", "parent", "reset"]);
      if (mode === "single") deleteSession("parent", "work");
      else
        expect(deleteSessions(["parent", "parent"], "work")).toEqual({
          requested: 1,
          deleted: 1,
        });
      expect(
        listSessions(30, 0, "work")
          .map((row) => row.id)
          .sort(),
      ).toEqual(["branch", "other", "reset"]);
      expect(
        syncSessionCache("work")
          .map((row) => row.id)
          .sort(),
      ).toEqual(["branch", "other", "reset"]);
      expect(
        listCachedSessions(50, 0, "work")
          .map((row) => row.id)
          .sort(),
      ).toEqual(["branch", "other", "reset"]);
      assertRetained(db);
      expect(other.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(
        { n: 6 },
      );
      deleteSession("legacy-child", "work");
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM desktop_session_conversation_exclusions WHERE session_id = 'legacy-child'",
          )
          .get(),
      ).toEqual({ n: 0 });
    },
  );

  // @lat: [[sidebar-navigation#Conversations, not child sessions#SSH deletion and listing]]
  it("executes native SSH deletion and listing with the same retained-child classification", () => {
    const db = seed("_work");
    const other = seed("default");
    expect(
      (
        remote(SSH_SESSION_LIST_SCRIPT, {
          profile: "_work",
          limit: 50,
        }) as Array<{ id: string }>
      )
        .map((row) => row.id)
        .sort(),
    ).toEqual(["branch", "other", "parent", "reset"]);
    expect(
      remote(SSH_SESSION_DELETE_SCRIPT, {
        profile: "_work",
        sessionIds: ["parent"],
      }),
    ).toEqual({ requested: 1, deleted: 1 });
    expect(
      (
        remote(SSH_SESSION_LIST_SCRIPT, {
          profile: "_work",
          limit: 50,
        }) as Array<{ id: string }>
      )
        .map((row) => row.id)
        .sort(),
    ).toEqual(["branch", "other", "reset"]);
    assertRetained(db);
    expect(other.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({
      n: 6,
    });
  });

  // @lat: [[sidebar-navigation#Conversations, not child sessions#Visibility rollback]]
  it("rolls back the local exclusion overlay with a failed parent deletion", () => {
    const db = seed("default");
    db.exec(
      "CREATE TRIGGER reject_parent BEFORE DELETE ON sessions WHEN OLD.id='parent' BEGIN SELECT RAISE(ABORT,'blocked'); END",
    );
    expect(() => deleteSession("parent", "default")).toThrow("blocked");
    expect(
      db
        .prepare(
          "SELECT parent_session_id FROM sessions WHERE id='legacy-child'",
        )
        .get(),
    ).toEqual({ parent_session_id: "parent" });
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='desktop_session_conversation_exclusions'",
        )
        .all(),
    ).toEqual([]);
    expect(
      (remote(SSH_SESSION_LIST_SCRIPT, { limit: 50 }) as Array<{ id: string }>)
        .map((row) => row.id)
        .sort(),
    ).toEqual(["branch", "other", "parent", "reset"]);
  });
});
