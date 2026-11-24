/**
 * In-process pub/sub for newly published signals.
 *
 * The SSE endpoint subscribes here. Listeners are isolated: a broken HTTP client
 * must never prevent the agent from persisting or delivering a signal.
 */

import type { SignalEvent } from "./rules/types.ts";

export type SignalListener = (event: SignalEvent) => void;

export class SignalBus {
  private readonly listeners = new Set<SignalListener>();

  subscribe(listener: SignalListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: SignalEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A subscriber failure is local to that subscriber.
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}
