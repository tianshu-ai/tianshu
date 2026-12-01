// Mail account model and storage.
//
// One account = one mailbox the user owns. Multiple are normal (work /
// personal / a shared inbox), which is why the name doubles as the
// selector in the tools and the panel.
//
// Storage sits in the tenant DB's `user_preferences` under
// `mail.accounts`, keyed by `user_id`: a mailbox belongs to a person,
// not to the tenant, and one user's credentials must never be visible
// to another. Same shape as the datasource plugin uses for its
// user-level connections, including the `"***"` mask protocol — see
// `maskAccounts` / `mergeAccounts`.

import type { MailDb } from "./db.js";

export interface MailAccount {
  /** User-chosen name, unique per user. Doubles as the tool selector. */
  name: string;
  email: string;
  /**
   * Client authorization code (163/126 enterprise, QQ, …), NOT the
   * login password. Verified against a 163 enterprise mailbox: the
   * login password authenticates POP3 but IMAP/SMTP answer
   * `535 5.7.0 ERR.LOGIN.REQCODE`, while the authorization code passes
   * all three. Providers that do not distinguish simply use the
   * password here.
   */
  authCode: string;
  imapHost: string;
  imapPort?: number;
  /** Absent = read-only account; mail_send reports it plainly rather
   *  than half-working. */
  smtpHost?: string;
  smtpPort?: number;
  displayName?: string;
  createdAt?: number;
}

const PREF_KEY = "mail.accounts";

/** Field that must never reach the browser. */
const SECRET_FIELD = "authCode" as const;

export function readAccounts(db: MailDb, userId: string): MailAccount[] {
  if (!userId) return [];
  try {
    const row = db
      .prepare<[string, string], { value: string | null }>(
        "SELECT value FROM user_preferences WHERE user_id = ? AND key = ?",
      )
      .get(userId, PREF_KEY);
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (a): a is MailAccount =>
        !!a && typeof a === "object" && typeof (a as MailAccount).name === "string",
    );
  } catch {
    return [];
  }
}

export function writeAccounts(
  db: MailDb,
  userId: string,
  accounts: MailAccount[],
): void {
  if (!userId) throw new Error("no user");
  db.prepare(
    "INSERT OR REPLACE INTO user_preferences (user_id, key, value) VALUES (?, ?, ?)",
  ).run(userId, PREF_KEY, JSON.stringify(accounts));
}

export function findAccount(
  db: MailDb,
  userId: string,
  name: string,
): MailAccount | undefined {
  const want = name.trim().toLowerCase();
  return readAccounts(db, userId).find((a) => a.name.toLowerCase() === want);
}

/** Replace one account by name, preserving `createdAt`. */
export function upsertAccount(
  db: MailDb,
  userId: string,
  account: MailAccount,
): MailAccount {
  const all = readAccounts(db, userId);
  const idx = all.findIndex(
    (a) => a.name.toLowerCase() === account.name.toLowerCase(),
  );
  const next: MailAccount = {
    ...account,
    createdAt: idx >= 0 ? (all[idx]!.createdAt ?? Date.now()) : Date.now(),
  };
  if (idx >= 0) all[idx] = next;
  else all.push(next);
  writeAccounts(db, userId, all);
  return next;
}

export function deleteAccount(
  db: MailDb,
  userId: string,
  name: string,
): boolean {
  const all = readAccounts(db, userId);
  const next = all.filter((a) => a.name.toLowerCase() !== name.toLowerCase());
  if (next.length === all.length) return false;
  writeAccounts(db, userId, next);
  return true;
}

/** Strip the authorization code for read paths. */
export function maskAccounts(accounts: MailAccount[]): Array<MailAccount> {
  return accounts.map((a) => ({
    ...a,
    [SECRET_FIELD]: a[SECRET_FIELD] ? "***" : "",
  }));
}

/**
 * Restore masked secrets from the stored copy before writing.
 *
 * Without this, editing any field other than the code — even renaming
 * the account — would persist the mask itself, and every later
 * authentication would fail with an error that reads like a wrong
 * password.
 */
export function mergeAccounts(
  incoming: MailAccount,
  stored: MailAccount | undefined,
): MailAccount {
  const out: MailAccount = { ...incoming };
  if (out[SECRET_FIELD] === "***") {
    const prev = stored?.[SECRET_FIELD];
    if (typeof prev === "string" && prev.length > 0) {
      out[SECRET_FIELD] = prev;
    } else {
      delete (out as Partial<MailAccount>)[SECRET_FIELD];
    }
  }
  return out;
}

/** Validate the fields the transport cannot work without. */
export function validateAccount(input: unknown): {
  account?: MailAccount;
  error?: string;
} {
  if (!input || typeof input !== "object") {
    return { error: "account object required" };
  }
  const a = input as Partial<MailAccount>;
  const name = typeof a.name === "string" ? a.name.trim() : "";
  const email = typeof a.email === "string" ? a.email.trim() : "";
  const imapHost = typeof a.imapHost === "string" ? a.imapHost.trim() : "";
  if (!name) return { error: "name is required" };
  if (!email) return { error: "email is required" };
  if (!imapHost) return { error: "imapHost is required" };

  return {
    account: {
      name,
      email,
      authCode: typeof a.authCode === "string" ? a.authCode : "",
      imapHost,
      imapPort: Number(a.imapPort) || 993,
      ...(typeof a.smtpHost === "string" && a.smtpHost.trim()
        ? { smtpHost: a.smtpHost.trim(), smtpPort: Number(a.smtpPort) || 465 }
        : {}),
      ...(typeof a.displayName === "string" && a.displayName.trim()
        ? { displayName: a.displayName.trim() }
        : {}),
    },
  };
}