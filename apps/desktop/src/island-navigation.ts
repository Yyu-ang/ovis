import { randomUUID } from "node:crypto";
import { openLinkQuery } from "./openLink.ts";

export type IslandFocusTarget = { machine: string; pane: string };
export type IslandNavigationOutcome = "selected" | "stale_target" | "unsupported" | "timeout" | "superseded";

interface Pending {
  nonce: string;
  target: IslandFocusTarget;
  settled: Promise<IslandNavigationOutcome>;
  finish(result: IslandNavigationOutcome): void;
  timer: ReturnType<typeof setTimeout>;
}

export function islandLink(target: IslandFocusTarget): { query: string; nonce: string } | null {
  const nonce = randomUUID();
  const query = openLinkQuery(`ovis://open?${new URLSearchParams({ machine: target.machine, pane: target.pane, view: "terminal", nonce })}`);
  return query ? { query, nonce } : null;
}

export class WindowNavigations {
  #pending: Pending | null = null;
  constructor(private readonly dispatch: (query: string) => boolean, private readonly timeoutMs = 8_000) {}

  open(target: IslandFocusTarget): Promise<IslandNavigationOutcome> {
    const prior = this.#pending;
    if (prior && prior.target.machine === target.machine && prior.target.pane === target.pane) return prior.settled;
    this.finish("superseded");
    const updated = islandLink(target);
    if (!updated) return Promise.resolve("unsupported");
    let complete!: (result: IslandNavigationOutcome) => void;
    const settled = new Promise<IslandNavigationOutcome>(resolve => { complete = resolve; });
    const ticket: Pending = {
      ...updated, target, settled,
      finish: (result) => {
        if (this.#pending !== ticket) return;
        this.#pending = null;
        clearTimeout(ticket.timer);
        complete(result);
      },
      timer: setTimeout(() => this.finish("timeout"), this.timeoutMs),
    };
    this.#pending = ticket;
    try {
      if (!this.dispatch(updated.query)) this.finish("stale_target");
    } catch { this.finish("stale_target"); }
    return settled;
  }
  acknowledge(nonce: string, target: IslandFocusTarget): boolean {
    if (this.#pending?.nonce !== nonce || this.#pending.target.machine !== target.machine || this.#pending.target.pane !== target.pane) return false;
    this.finish("selected");
    return true;
  }

  close(): void { this.finish("superseded"); }

  private finish(result: IslandNavigationOutcome): void { this.#pending?.finish(result); }
}
