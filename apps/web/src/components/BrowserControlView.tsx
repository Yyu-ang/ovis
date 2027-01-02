/**
 * The page a control drives, in the browser panel's place (lib/useBrowserControl.ts): the
 * DOM mirror of the page (components/RrwebView.tsx) -- the built-in browser's isolated page
 * and an authorized existing tab alike -- with who holds the page and what was last done to
 * it. Clicking, scrolling or typing on it makes the page the person's at once: the agent's
 * actions are refused until the person hands it back or leaves it alone.
 */
import type { ControlAction, ControlState, PersonInput } from "../../../../packages/protocol/browser-control.ts";
import { useT, type Translate } from "../lib/i18n.ts";
import { cn } from "./ui/cn.ts";
import { RrwebView } from "./RrwebView.tsx";
import type { WebZoom } from "./WebZoom.tsx";

export interface BrowserControlViewProps {
  /** the panel whose page is mirrored */
  id: string;
  /** an authorized existing tab: it keeps its own size, the replay adapts */
  external?: boolean;
  /** page zoom (issue #117): null adapts the page to the panel, filling it */
  zoom?: WebZoom;
  state: ControlState;
  onInput: (input: PersonInput) => void;
  onHandBack?: () => void;
}

function said(t: Translate, action: ControlAction): string {
  const target = action.target ?? "";
  switch (action.kind) {
    case "navigate": return t("Opened {address}", { address: target });
    case "read": return t("Read the page");
    case "click": return target === "" ? t("Clicked the page") : t("Clicked “{name}”", { name: target });
    case "type": return target === "" ? t("Typed {count} characters", { count: action.chars ?? 0 }) : t("Typed {count} characters into “{name}”", { count: action.chars ?? 0, name: target });
    case "press": return t("Pressed {key}", { key: target });
    case "scroll": return t("Scrolled the page");
    case "screenshot": return t("Took a screenshot");
    case "take-over": return t("You took over the page");
    case "hand-back": return t("You handed the page back");
  }
}

export function BrowserControlView({ id, state, onInput, onHandBack, external, zoom = null }: BrowserControlViewProps) {
  const t = useT();
  const { control } = state;
  if (control === null) return null;
  const person = control.holder === "person";
  const done = control.last_action === null ? null : said(t, control.last_action);
  return (
    <div className="browser-control flex min-h-0 w-full flex-auto flex-col self-stretch" data-holder={control.holder}>
      {/* A panel is as narrow as a split or a phone leaves it. The row breaks between its parts, and squeezes none of
          them beside another: what was last done goes under the sentence once less than a short phrase's width is left
          beside it, the button goes under them rather than out of the panel, and the sentence itself breaks only once
          it has a line to itself. */}
      {onHandBack && <div className={cn(
        "browser-control-status flex flex-none flex-wrap items-center gap-x-[var(--space-2)] gap-y-[var(--space-1)] border-b border-border-hairline px-[var(--space-3)] py-[var(--space-2)] text-sm",
        person ? "bg-elevated" : "bg-status-working-tint",
      )} role="status">
        <span className={cn(
          "browser-control-holder min-w-0 font-medium",
          person
            ? "text-text-strong"
            : "text-status-working before:content-[''] before:inline-block before:w-[var(--dot-size-sm)] before:h-[var(--dot-size-sm)] before:rounded-pill before:bg-status-working before:me-[var(--space-1-5)] before:align-middle",
        )}>
          {person ? t("You have this page. The agent waits.") : t("An agent is using this page")}
        </span>
        {done !== null && <span className="browser-control-action min-w-0 flex-[1_1_8rem] truncate text-text-dim" title={done}>{done}</span>}
        {person && <button type="button" className="btn browser-control-back ms-auto min-w-0 max-w-full" onClick={() => onHandBack()}><span className="min-w-0 truncate">{t("Let the agent continue")}</span></button>}
      </div>}
      <RrwebView id={id} active onInput={onInput} zoom={zoom} reportViewport={!external} />
    </div>
  );
}
