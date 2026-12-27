/**
 * Chrome sometimes drops the only frame of a page which paints at once. On first paint, or on load for
 * an empty document, take one picture unless a fresh frame arrives. A busy screencast can lose the final
 * frame too. Never let a late picture replace a newer frame, a different document or a closed page.
 */
export class FrameRecovery {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private painted = false;
  private closed = false;

  constructor(
    private readonly restMs: number,
    private readonly capture: () => Promise<string>,
    private readonly show: (data: string) => void,
  ) {}

  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.generation++;
  }

  private schedule(delay: number): void {
    this.cancel();
    if (this.closed) return;
    const generation = this.generation;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.capture().then(data => {
        if (this.generation === generation) this.show(data);
      }, () => undefined);
    }, delay);
  }

  navigate(restored: boolean): void {
    this.cancel();
    this.painted = false;
    if (restored) this.paint();
  }

  paint(): void {
    this.painted = true;
    this.schedule(this.restMs);
  }

  loaded(): void {
    if (!this.painted) this.paint();
  }

  frame(changed: boolean, crowded: boolean): void {
    if (crowded) this.schedule(this.restMs);
    else if (changed) this.cancel();
  }

  close(): void {
    this.closed = true;
    this.cancel();
  }
}
