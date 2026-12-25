import type { InboxReport } from "../../../../packages/protocol/inbox.ts";
import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { LOCAL_MACHINE } from "../../../../packages/protocol/machines.ts";
import type { OverviewMachineSource } from "./overview.ts";

/** The machine/report source the #64 overview aggregates over: shared by GET /api/overview and the classifier. */
export interface ClusterOverviewSource {
  readonly machines: () => Promise<readonly OverviewMachineSource[]> | readonly OverviewMachineSource[];
  readonly reports?: () => readonly InboxReport[];
}

interface MachineRow {
  readonly id: string;
  readonly name: string;
  readonly snapshot: SessionSnapshot | null;
}

export interface ClusterOverviewSourceDeps {
  readonly core: {
    readonly machines: { list(): readonly MachineRow[] } | null;
    readonly clientSnapshot: () => Promise<SessionSnapshot>;
  };
  readonly browserSnapshot: <S extends SessionSnapshot>(snapshot: S) => S;
  readonly hostname: string;
  readonly reports?: () => readonly InboxReport[];
}

/**
 * Every PC's roster (this PC + connected peers), with this PC read when no machine list exists.
 * One implementation so the route and the classification bridge always see the same data.
 */
export function clusterOverviewSource(deps: ClusterOverviewSourceDeps): ClusterOverviewSource {
  return {
    machines: async () => {
      const list = (deps.core.machines?.list() ?? []).map((machine) => ({ id: machine.id, name: machine.name, snapshot: machine.snapshot }));
      if (!list.some((machine) => machine.id === LOCAL_MACHINE)) {
        const snapshot = deps.core.machines === null ? deps.browserSnapshot(await deps.core.clientSnapshot()) : null;
        list.unshift({ id: LOCAL_MACHINE, name: deps.hostname, snapshot });
      }
      return list;
    },
    ...(deps.reports === undefined ? {} : { reports: deps.reports }),
  };
}
