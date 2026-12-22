// Shared handler for notification row clicks.
//
// Used by the sidebar bell and (if it ever moves back) the chat header.
// Opens the owning plugin's panel and hands the row's refId to it, so the
// panel can scroll to and highlight the item.

import { usePluginStore } from "../stores/plugin-store";

/** Tab → the plugin panel that shows that content. */
const PANEL_FOR_TAB: Record<string, string> = {
  projects: "projecthub.main",
  tasks: "workboard.main",
};

export function navigateFromNotification(
  tab: string,
  n: { refId: string | null; source: string | null },
): void {
  const panel = PANEL_FOR_TAB[tab];
  if (panel) {
    usePluginStore.getState().setOpenPanel(panel);
  }
  if (n.refId) {
    window.dispatchEvent(
      new CustomEvent("tianshu:navigate-ref", {
        detail: { tab, refId: n.refId, source: n.source },
      }),
    );
  }
}
