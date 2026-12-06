import { useEffect, useRef } from "react";
import { NUDGE_FINE_SEC, NUDGE_STEP_SEC } from "../../editor/doc";
import { OFFSET_STEP_MS } from "../../lyrics/view";
import { useController } from "../context";

interface EditorKeysOptions {
  /** Called for "leave the editor" (the screen asks about unsaved changes). */
  onClose: () => void;
  /** True while a dialog of the editor has the keyboard. */
  blocked: boolean;
}

/** True when the key press belongs to a field the person is typing into. */
function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || !element.tagName) return false;
  if (element.tagName === "TEXTAREA" || element.isContentEditable) return true;
  if (element.tagName !== "INPUT") return false;
  const type = (element as HTMLInputElement).type;
  return type !== "range" && type !== "checkbox" && type !== "radio" && type !== "button";
}

/**
 * The lyric editor's keyboard. While tap-along runs it owns the keyboard (Space or Enter
 * taps, Backspace steps back, Escape stops). Otherwise the keys act on the selected line.
 * Text fields keep their own keys; only save, undo and redo reach through them.
 */
export function useEditorKeys({ onClose, blocked }: EditorKeysOptions): void {
  const controller = useController();
  const latest = useRef({ onClose, blocked });
  latest.current = { onClose, blocked };

  useEffect(() => {
    const editor = controller.editor;

    const onKeyDown = (event: KeyboardEvent) => {
      const view = editor.view;
      if (!view || event.defaultPrevented || latest.current.blocked) return;
      // Any open dialog (leave, paste, the mixer's own) keeps its keys.
      if ((event.target as HTMLElement | null)?.closest?.("dialog")) return;
      const key = event.key;
      const lower = key.length === 1 ? key.toLowerCase() : key;
      const command = event.ctrlKey || event.metaKey;
      const typing = isTyping(event.target);
      const done = () => event.preventDefault();

      if (command && !event.altKey) {
        if (lower === "s") {
          done();
          void editor.save();
        } else if (lower === "z" || lower === "y") {
          // A field with unfinished typing undoes its own typing first.
          const field = typing ? (event.target as HTMLInputElement) : null;
          if (field && field.dataset.lineText !== undefined && field.value !== field.dataset.lineText) return;
          done();
          if (lower === "y" || event.shiftKey) editor.redo();
          else editor.undo();
        } else if (!typing && !view.tap && (key === "ArrowLeft" || key === "ArrowRight")) {
          done();
          editor.selectWordRelative(key === "ArrowLeft" ? -1 : 1);
        }
        return;
      }
      if (typing || event.altKey) return;

      if (view.tap) {
        if (key === " " || key === "Enter") {
          done();
          if (!event.repeat) editor.tapDown();
        } else if (key === "Backspace") {
          done();
          editor.tapBack();
        } else if (key === "Escape") {
          done();
          editor.stopTap();
        } else if (lower === "p") {
          done();
          editor.togglePlay();
        }
        return;
      }

      const onButton = (event.target as HTMLElement | null)?.tagName === "BUTTON" || (event.target as HTMLElement | null)?.tagName === "A";
      const onSlider = (event.target as HTMLElement | null)?.tagName === "INPUT";
      const selected = view.selectedLineId;
      switch (lower) {
        case " ":
          if (onButton) return; // Space on a button presses that button
          done();
          editor.togglePlay();
          return;
        case "Enter":
          if (onButton || !selected) return;
          done();
          editor.playFromLine(selected);
          return;
        case "ArrowUp":
        case "ArrowDown":
          if (onSlider) return;
          done();
          editor.selectRelative(key === "ArrowUp" ? -1 : 1);
          return;
        case "ArrowLeft":
        case "ArrowRight": {
          if (onSlider) return;
          done();
          const step = event.shiftKey ? NUDGE_FINE_SEC : NUDGE_STEP_SEC;
          editor.nudge(key === "ArrowLeft" ? -step : step);
          return;
        }
        case "[":
          done();
          editor.nudgeOffset(-OFFSET_STEP_MS);
          return;
        case "]":
          done();
          editor.nudgeOffset(OFFSET_STEP_MS);
          return;
        case "l":
          if (!selected) return;
          done();
          editor.toggleLoop(selected);
          return;
        case "e":
        case "F2":
          if (!selected) return;
          done();
          editor.focusLine(selected);
          return;
        case "t":
          done();
          editor.startTap("line");
          return;
        case "w":
          done();
          editor.startTap("word");
          return;
        case "u":
          done();
          editor.selectNextToReview(event.shiftKey ? -1 : 1);
          return;
        case "Delete":
          if (!selected) return;
          done();
          editor.deleteLine(selected);
          return;
        case "Escape":
          done();
          if (view.selectedWord !== null && selected) editor.select(selected);
          else if (view.loopLineId) editor.stopLoop();
          else latest.current.onClose();
          return;
        default:
          return;
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== " " && event.key !== "Enter") return;
      if (!editor.view?.tap) return;
      // A focused button would be "clicked" by the release of Space: tap-along keeps the key for itself.
      event.preventDefault();
      editor.tapUp();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [controller]);
}
