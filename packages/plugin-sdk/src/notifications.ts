// Capability-side type for `host.notifications`.
//
// The host registers an implementation; plugins fetch it through
// `ctx.capabilities.get<NotificationsCapability>("host.notifications")`.
//
// Distinct from `host.sessionInbox`, which queues turns for the agent.
// This one writes rows for the human: the bell menu in the web/desktop/
// mobile clients.

export type NotificationKind =
  | "task_done"
  | "task_failed"
  | "ask_user"
  | "issue_changed";

export interface NotificationInput {
  /** Owner of the notification. */
  userId: string;
  kind: NotificationKind;
  title: string;
  body?: string | null;
  /** Where a tap should land: chat | tasks | projects | boards */
  targetTab?: string;
  /** Plugin id that raised it — the bell renders that plugin's icon. */
  source?: string;
  /** The thing that caused it (issue id, task id, interaction id). */
  refId?: string;
  sessionId?: string;
}

export interface NotificationsCapability {
  notify(input: NotificationInput): void;
}
