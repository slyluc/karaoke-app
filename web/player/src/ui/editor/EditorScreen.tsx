import { useEffect, useState } from "react";
import { Dialog } from "../Dialog";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";
import { EditorSide } from "./EditorSide";
import { LineList } from "./LineList";
import { useEditorKeys } from "./useEditorKeys";

/**
 * The lyric editor: a whole-screen workspace for the PC, with keyboard and mouse. The
 * lines are on the left; on the right is what the karaoke screen would show for them,
 * the transport, and the tools that fix timing.
 */
export function EditorScreen() {
  const controller = useController();
  const editor = controller.editor;
  const view = useApp((s) => s.editor);
  const [leaving, setLeaving] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [leaveBusy, setLeaveBusy] = useState(false);

  // A reload or a closed tab would throw unsaved work away: make the browser ask first.
  const dirty = view?.dirty ?? false;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const requestClose = () => {
    if (!editor.close()) setLeaving(true);
  };
  useEditorKeys({ onClose: requestClose, blocked: leaving || pasting });

  if (!view) return null;
  const locked = view.phase !== "ready" || view.saving || view.realign !== null;
  const empty = view.phase === "ready" && view.doc.lines.length === 0;

  return (
    <div
      className="editor"
      data-testid="editor"
      data-phase={view.phase}
      data-dirty={view.dirty}
      data-revision={view.baseRevision}
      data-track-id={view.trackId}
      onClick={(event) => {
        // A button pressed with the mouse gives the keyboard back, so Space is play / pause (or a tap)
        // again and does not press that button a second time. Buttons reached by keyboard keep the focus.
        if (event.detail === 0) return;
        const button = (event.target as HTMLElement).closest("button");
        if (button && document.activeElement === button) button.blur();
      }}
    >
      <header className="editor__top">
        <button type="button" className="btn btn--small" onClick={requestClose} data-testid="editor-close">
          <Icon name="back" /> Done
        </button>
        <div className="editor__heading">
          <span className="editor__label">Edit lyrics</span>
          <h1 className="editor__title" data-testid="editor-title">
            {view.title || "…"}
            {view.artist ? <span className="editor__artist"> · {view.artist}</span> : null}
          </h1>
        </div>
        <span className="editor__state" data-testid="editor-state" data-dirty={view.dirty}>
          {view.phase !== "ready" ? "" : view.saving ? "Saving…" : view.dirty ? "Changes not saved yet" : "Everything is saved"}
        </span>
        <div className="editor__actions">
          <button type="button" className="icon-btn" onClick={() => editor.undo()} disabled={locked || !view.canUndo} aria-label="Undo" title="Undo (Ctrl+Z)" data-testid="editor-undo">
            <Icon name="undo" />
          </button>
          <button type="button" className="icon-btn" onClick={() => editor.redo()} disabled={locked || !view.canRedo} aria-label="Redo" title="Redo (Ctrl+Y)" data-testid="editor-redo">
            <Icon name="redo" />
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void editor.save()}
            disabled={locked || !view.dirty || view.conflict !== null}
            title="Save (Ctrl+S)"
            data-testid="editor-save"
          >
            <Icon name="check" /> Save
          </button>
        </div>
      </header>

      {view.conflict ? (
        <div className="banner banner--warn editor__banner" role="alert" data-testid="editor-conflict">
          <Icon name="alert" />
          <span>
            <strong>These lyrics were changed somewhere else while you were editing.</strong> Keep your version (it replaces the other one), or take the other
            version (Undo brings yours back).
          </span>
          <button type="button" className="btn btn--small btn--primary" onClick={() => void editor.resolveConflict("mine")} data-testid="editor-keep-mine">
            Keep my version
          </button>
          <button type="button" className="btn btn--small" onClick={() => void editor.resolveConflict("theirs")} data-testid="editor-take-theirs">
            Take the other version
          </button>
        </div>
      ) : null}

      {view.error ? (
        <div className="banner banner--error editor__banner" role="alert" data-testid="editor-error">
          <Icon name="alert" />
          <span>{view.error}</span>
        </div>
      ) : null}

      {view.phase === "loading" ? (
        <div className="editor__wait" role="status" data-testid="editor-loading">
          Getting the lyrics…
        </div>
      ) : null}

      {view.phase === "failed" ? (
        <div className="editor__wait" role="alert" data-testid="editor-failed">
          <p>The lyrics couldn't be opened. {view.loadError}</p>
          <div className="editor__wait-actions">
            <button type="button" className="btn btn--primary" onClick={() => void editor.retryOpen()}>
              Try again
            </button>
            <button type="button" className="btn" onClick={() => editor.close({ force: true })}>
              Back
            </button>
          </div>
        </div>
      ) : null}

      {view.phase === "ready" ? (
        <div className="editor__body">
          <div className="editor__main">
            {empty ? (
              <div className="ed-empty" data-testid="editor-empty">
                <h2>This song has no lyrics yet</h2>
                <p>Paste or type them here, one sung line per line. Then let the app time them, or tap along yourself.</p>
                <PasteLyrics />
              </div>
            ) : (
              <LineList />
            )}
            {view.realign ? (
              <div className="editor__busy" role="status" data-testid="editor-realign" data-job-id={view.realign.jobId ?? ""}>
                <div className="editor__busy-card">
                  <h2>Timing the lyrics</h2>
                  <p data-testid="editor-realign-label">{view.realign.label}…</p>
                  <div
                    className={`progress${view.realign.progress <= 0 ? " progress--waiting" : ""}`}
                    role="progressbar"
                    aria-label="Progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(view.realign.progress * 100)}
                    style={{ "--progress": view.realign.progress } as React.CSSProperties}
                  >
                    <div className="progress__fill" />
                  </div>
                  <p className="field__hint">The app is listening to the singing. Nothing changes until it has finished.</p>
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => void editor.cancelRealign()}
                    disabled={view.realign.jobId === null || view.realign.cancelling}
                    data-testid="editor-realign-cancel"
                  >
                    {view.realign.cancelling ? "Stopping…" : "Stop"}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
          <EditorSide onPaste={() => setPasting(true)} />
        </div>
      ) : null}

      <Dialog open={pasting} onClose={() => setPasting(false)} title="Paste new lyrics" size="wide" testId="paste-dialog">
        <p>
          One sung line per line. With the same number of lines as now, every line keeps its place in the song and only the words change. Otherwise the
          lines start over and need timing again.
        </p>
        <PasteLyrics onDone={() => setPasting(false)} />
      </Dialog>

      <Dialog
        open={leaving}
        onClose={() => setLeaving(false)}
        title="Save your changes?"
        size="narrow"
        testId="editor-leave-dialog"
        dismissable={!leaveBusy}
        footer={
          <>
            <button type="button" className="btn btn--quiet" onClick={() => setLeaving(false)} disabled={leaveBusy} data-testid="editor-leave-stay">
              Keep editing
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => {
                setLeaving(false);
                editor.close({ force: true });
              }}
              disabled={leaveBusy}
              data-testid="editor-leave-discard"
            >
              Don't save
            </button>
            <button
              type="button"
              className="btn btn--primary"
              autoFocus
              disabled={leaveBusy}
              onClick={async () => {
                setLeaveBusy(true);
                const saved = await editor.save();
                setLeaveBusy(false);
                setLeaving(false);
                // When saving did not work the editor stays open and says why.
                if (saved) editor.close();
              }}
              data-testid="editor-leave-save"
            >
              Save and close
            </button>
          </>
        }
      >
        <p>
          You changed the lyrics of <strong>{view.title}</strong>. If you leave without saving, those changes are gone.
        </p>
      </Dialog>
    </div>
  );
}

/** A box for pasted lyrics, and the two things that can be done with them. */
function PasteLyrics({ onDone }: { onDone?: () => void }) {
  const controller = useController();
  const editor = controller.editor;
  const [text, setText] = useState("");
  const count = text.split(/\r?\n/).filter((row) => row.trim() !== "").length;
  return (
    <div className="ed-paste">
      <label className="field">
        <span className="field__label">The lyrics, one sung line per line</span>
        <textarea
          className="textarea ed-paste__text"
          value={text}
          onChange={(event) => setText(event.currentTarget.value)}
          spellCheck={false}
          autoFocus
          placeholder={"Twinkle twinkle little star\nHow I wonder what you are"}
          data-testid="paste-text"
        />
      </label>
      <div className="ed-paste__actions">
        <span className="field__hint tabular" data-testid="paste-count">
          {count} {count === 1 ? "line" : "lines"}
        </span>
        <button
          type="button"
          className="btn"
          disabled={count === 0}
          onClick={() => {
            editor.replaceAllText(text);
            onDone?.();
          }}
          title="Puts the lines in, spread across the song. Then tap along to time them."
          data-testid="paste-use"
        >
          Use these lines, I'll tap along
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={count === 0}
          onClick={() => {
            void editor.realign(text);
            onDone?.();
          }}
          data-testid="paste-auto"
        >
          <Icon name="wand" /> Time them automatically
        </button>
      </div>
    </div>
  );
}
