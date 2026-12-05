import { useEffect, useRef } from "react";

/**
 * Run a callback on every animation frame while the component is mounted.
 * This is how the screen follows the audio clock without pushing 60 updates a second
 * through React state.
 */
export function useFrame(callback: () => void): void {
  const latest = useRef(callback);
  latest.current = callback;
  useEffect(() => {
    let id = 0;
    const loop = () => {
      latest.current();
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, []);
}

/** Global keyboard shortcuts. Keys typed into form fields are left alone. */
export function useShortcuts(handler: (event: KeyboardEvent) => boolean | void): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
        if (tag === "INPUT") {
          // Sliders and switches do not take text: only their own keys (arrows, space) stay with them.
          const type = (target as HTMLInputElement).type;
          const typing = type !== "range" && type !== "checkbox" && type !== "radio";
          if (typing || event.key.startsWith("Arrow") || event.key === " " || event.key === "Home" || event.key === "End") return;
        }
        // Space and Enter on a button belong to that button.
        if ((event.key === " " || event.key === "Enter") && (tag === "BUTTON" || tag === "A")) return;
        if (target.closest("dialog")) return;
      }
      if (latest.current(event) === true) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
