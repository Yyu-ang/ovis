import type { NotificationTarget } from "./notificationTarget.ts";

/** Acknowledge only the existing select() path, where Ovis actually consumes the chosen machine/pane. */
export function confirmDesktopNavigation(target: NotificationTarget): void {
  if (!target.nonce || typeof window === "undefined") return;
  const bridge = (window as Window & { ovisIslandNavigation?: { confirm(nonce: string, machine: string, pane: string): void } }).ovisIslandNavigation;
  bridge?.confirm(target.nonce, target.machine_id, target.pane_id);
}
