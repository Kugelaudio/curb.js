import { createContext, useContext, useLayoutEffect } from "react";
import type { z } from "zod";
import { AppMessages, isMessageKey } from "./messages.js";
import { MAX_UI_STATE_BYTES, isUiView, type UiView } from "./wire.js";

export class InteractiveUi {
  readonly #actions: AppMessages;
  #view: UiView | null = null;
  #pending = 0;
  #publish: (() => void) | undefined;

  constructor(onAction: () => void) {
    this.#actions = new AppMessages({ onDelivered: onAction, asyncSchemas: true });
  }

  get view(): UiView | null {
    return this.#view;
  }

  get actionInFlight(): boolean {
    return this.#pending > 0;
  }

  readonly show = (view: UiView | null): void => {
    const json = JSON.stringify(view);
    if (json === undefined || new TextEncoder().encode(json).length > MAX_UI_STATE_BYTES) {
      throw new Error("Pass a JSON UI view of at most 12 KiB to show(), or null to clear it.");
    }
    const snapshot: unknown = JSON.parse(json);
    if (snapshot !== null && !isUiView(snapshot)) {
      throw new Error("Pass a UI view with a nonempty view name to show(), or null to clear it.");
    }
    this.#view = snapshot;
    this.#publish?.();
  };

  connect(publish: (() => void) | undefined): void {
    this.#publish = publish;
  }

  subscribe(name: string, schema: z.ZodType, handler: (payload: unknown) => unknown): () => void {
    return this.#actions.subscribe("client", name, {
      schema,
      onMessage: handler,
    });
  }

  async deliver(name: string, payload: unknown, id: string): Promise<void> {
    this.#pending++;
    try {
      await this.#actions.deliver("client", { key: name, payload, id });
    } finally {
      this.#pending--;
    }
  }
}

export const InteractiveUiContext = createContext<InteractiveUi | null>(null);

function useInteractiveUi(): InteractiveUi {
  const ui = useContext(InteractiveUiContext);
  if (ui === null) throw new Error("UI hooks must be used inside an agent runtime.");
  return ui;
}

/** Returns a stable function that replaces the embedded UI's current view. Call it in a tool or effect. */
export function useShowUi(): (view: UiView | null) => void {
  return useInteractiveUi().show;
}

/** Runs a validated browser action directly in the session, without starting a conversation turn. */
export function useUiAction<S extends z.ZodType>(
  name: string,
  schema: S,
  onAction: (payload: z.output<S>) => unknown,
): void {
  const ui = useInteractiveUi();
  if (!isMessageKey(name)) throw new Error("Pass a UI action name of 1 to 256 characters to useUiAction().");
  useLayoutEffect(() => ui.subscribe(name, schema, (payload) => onAction(payload as z.output<S>)), [ui, name, schema, onAction]);
}
