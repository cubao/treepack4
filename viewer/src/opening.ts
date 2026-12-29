import { PasscodeError } from "@cubao/treepack4";
import {
  acquire,
  address,
  label,
  type Archive,
  type LoadOptions,
  type ViewerOptions,
  type ViewerSource,
} from "./navigation.js";
import type { Role } from "./paths.js";

type AskPasscode = (
  name: string,
  retry: boolean,
  signal: AbortSignal,
) => Promise<string | undefined>;

/** Own only newly acquired readers until both root listings have succeeded.
 * The active pair remains available during loading and password prompts. */
export class Opening {
  private controller = new AbortController();
  private provisional = new Set<Archive>();
  constructor(
    private previous: (Archive | undefined)[],
    private opts: ViewerOptions,
    private retain: boolean,
    private ask: AskPasscode,
  ) {}

  async open(source: ViewerSource, settings: LoadOptions, role: Role) {
    const { signal } = this.controller;
    signal.throwIfAborted();
    const reuse =
      this.retain && !(this.opts.request && address(source)) && settings.passcode === undefined;
    for (const old of this.previous) {
      if (!old) continue;
      // Passing view.reader back to view.open must not close it on handover.
      if (old.tree === source || (reuse && old.source === source && old.live === !!settings.live))
        return old;
    }
    let passcode = settings.passcode;
    for (;;) {
      signal.throwIfAborted();
      try {
        const item = await acquire(source, { ...settings, passcode }, this.opts, role, signal);
        if (signal.aborted) {
          item.release();
          signal.throwIfAborted();
        }
        this.provisional.add(item);
        return item;
      } catch (e) {
        if (!(e instanceof PasscodeError) || signal.aborted) throw e;
        passcode = await this.ask(settings.name || label(source), !!passcode, signal);
        if (!passcode) throw new DOMException("Unlock cancelled", "AbortError");
      }
    }
  }
  commit(left: Archive, right?: Archive) {
    this.controller.signal.throwIfAborted();
    this.provisional.clear();
    for (const old of new Set(this.previous))
      if (old && old !== left && old !== right) old.release();
  }
  cancel() {
    this.controller.abort();
    for (const item of this.provisional) item.release();
    this.provisional.clear();
  }
}
