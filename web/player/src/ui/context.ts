import { createContext, useContext } from "react";
import type { PlayerController } from "../app/controller";
import type { AppState } from "../app/state";
import { useStore } from "../lib/useStore";

export const ControllerContext = createContext<PlayerController | null>(null);

export function useController(): PlayerController {
  const controller = useContext(ControllerContext);
  if (!controller) throw new Error("ControllerContext is missing");
  return controller;
}

/** Read a slice of the app state; re-renders only when that slice changes. */
export function useApp<S>(selector: (state: AppState) => S): S {
  return useStore(useController().store, selector);
}
