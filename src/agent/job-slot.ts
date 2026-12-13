export type WorkKind = "poll" | "eval" | "capture";

/** Shared by the HTTP, Telegram and in-process entrypoints of the single writer. */
export class JobSlot {
  private owner: WorkKind | null = null;

  get kind(): WorkKind | null {
    return this.owner;
  }

  acquire(kind: WorkKind): (() => void) | null {
    if (this.owner !== null) return null;
    this.owner = kind;
    let released = false;
    return () => {
      if (!released) this.owner = null;
      released = true;
    };
  }
}
