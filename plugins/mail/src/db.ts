// Per-tenant database access for the mail plugin.
//
// `user_preferences` is where per-user account storage lives, so the
// plugin needs the same minimal better-sqlite3 surface the host exposes
// to other plugins. Declared structurally rather than depending on
// better-sqlite3's types, so the plugin compiles against the SDK alone.

export interface MailDb {
  prepare<P extends unknown[] = unknown[], R = unknown>(
    sql: string,
  ): {
    run(...params: P): unknown;
    get(...params: P): R | undefined;
    all(...params: P): R[];
  };
}