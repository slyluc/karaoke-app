import { useId, useRef, useState, type FormEvent } from "react";
import { ApiFailure } from "../../api/rest";
import { checkSongUrl, type AddSongInput } from "../../app/libraryFeature";
import { describeError, LANGUAGE_OPTIONS, type FriendlyError } from "../../lib/messages";
import { Dialog } from "../Dialog";
import { Icon } from "../Icon";
import { useController } from "../context";

type SourceKind = "youtube" | "upload";

const ACCEPTED_FILES = "audio/*,video/mp4,video/webm,.mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,.wma,.mp4,.mkv,.webm";

interface FormProblem extends FriendlyError {
  detail?: string;
}

export function AddSongDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const controller = useController();
  const formId = useId();
  const fileInput = useRef<HTMLInputElement>(null);

  const [kind, setKind] = useState<SourceKind>("youtube");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [lyrics, setLyrics] = useState("");
  const [language, setLanguage] = useState("");
  const [useLrclib, setUseLrclib] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploadFraction, setUploadFraction] = useState<number | null>(null);
  const [problem, setProblem] = useState<FormProblem | null>(null);
  const [dragging, setDragging] = useState(false);

  const reset = () => {
    setUrl("");
    setFile(null);
    setTitle("");
    setArtist("");
    setLyrics("");
    setLanguage("");
    setUseLrclib(false);
    setProblem(null);
    setUploadFraction(null);
  };

  const close = () => {
    if (busy) return;
    setProblem(null);
    onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;

    let source: AddSongInput["source"];
    if (kind === "youtube") {
      const urlProblem = checkSongUrl(url);
      if (urlProblem) {
        setProblem({ title: urlProblem, advice: "" });
        return;
      }
      source = { kind: "youtube", url };
    } else {
      if (!file) {
        setProblem({ title: "Choose an audio file first.", advice: "" });
        return;
      }
      source = { kind: "upload", file };
    }

    setBusy(true);
    setProblem(null);
    setUploadFraction(kind === "upload" ? 0 : null);
    try {
      const result = await controller.library.addSong({ source, lyricsText: lyrics, language, title, artist, useLrclib }, (fraction) =>
        setUploadFraction(fraction),
      );
      if (result.kind === "existing") {
        controller.notify("info", "That song is already in your library.", { key: "song-added" });
      } else {
        controller.notify("success", "Song added. It will appear in the library when it is ready.", { key: "song-added" });
      }
      reset();
      onClose();
    } catch (error) {
      if (error instanceof ApiFailure) {
        const friendly = describeError(error.info);
        setProblem({ ...friendly, detail: error.info.message !== friendly.title ? error.info.message : undefined });
      } else {
        setProblem({ title: "Something went wrong.", advice: "Try again." });
      }
    } finally {
      setBusy(false);
      setUploadFraction(null);
    }
  };

  const busyLabel =
    uploadFraction !== null && uploadFraction < 1 ? `Sending the file… ${Math.round(uploadFraction * 100)}%` : "Starting…";

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Add a song"
      testId="add-song-dialog"
      dismissable={!busy}
      footer={
        <>
          <button type="button" className="btn btn--quiet" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn btn--primary" disabled={busy} data-testid="add-song-submit">
            {busy ? busyLabel : "Add song"}
          </button>
        </>
      }
    >
      <form id={formId} className="add-song" onSubmit={submit} noValidate>
        <div className="segmented" role="group" aria-label="Where the song comes from">
          <button type="button" aria-pressed={kind === "youtube"} onClick={() => setKind("youtube")} data-testid="source-youtube">
            <Icon name="link" /> YouTube link
          </button>
          <button type="button" aria-pressed={kind === "upload"} onClick={() => setKind("upload")} data-testid="source-upload">
            <Icon name="upload" /> Audio file
          </button>
        </div>

        {kind === "youtube" ? (
          <label className="field">
            <span className="field__label">Link</span>
            <input
              className="input"
              type="url"
              inputMode="url"
              autoFocus
              placeholder="https://www.youtube.com/watch?v=…"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              data-testid="song-url"
            />
            <span className="field__hint">One video at a time. Playlists and live streams can't be used.</span>
          </label>
        ) : (
          <div className="field">
            <span className="field__label">File</span>
            <button
              type="button"
              className={`dropzone${dragging ? " dropzone--over" : ""}${file ? " dropzone--filled" : ""}`}
              onClick={() => fileInput.current?.click()}
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                const dropped = event.dataTransfer.files[0];
                if (dropped) setFile(dropped);
              }}
            >
              <Icon name={file ? "music" : "upload"} />
              <span className="dropzone__title">{file ? file.name : "Choose a file, or drop it here"}</span>
              <span className="field__hint">
                {file ? `${(file.size / (1024 * 1024)).toFixed(1)} MB · click to pick another` : "MP3, WAV, FLAC, M4A and most other audio files"}
              </span>
            </button>
            <input
              ref={fileInput}
              className="visually-hidden"
              type="file"
              accept={ACCEPTED_FILES}
              tabIndex={-1}
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
              data-testid="song-file"
            />
          </div>
        )}

        <div className="add-song__pair">
          <label className="field">
            <span className="field__label">Title (optional)</span>
            <input className="input" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} data-testid="song-title" />
          </label>
          <label className="field">
            <span className="field__label">Artist (optional)</span>
            <input className="input" value={artist} onChange={(event) => setArtist(event.target.value)} maxLength={200} data-testid="song-artist" />
          </label>
        </div>

        <label className="field">
          <span className="field__label">Lyrics (optional)</span>
          <textarea
            className="textarea"
            value={lyrics}
            onChange={(event) => setLyrics(event.target.value)}
            placeholder={"Paste the words here, one sung line per line.\nLeave this empty and the app will listen for the words itself."}
            spellCheck={false}
            data-testid="song-lyrics"
          />
        </label>

        <label className="field">
          <span className="field__label">Language of the song</span>
          <select className="select" value={language} onChange={(event) => setLanguage(event.target.value)} data-testid="song-language">
            <option value="">Work it out automatically</option>
            {LANGUAGE_OPTIONS.map((option) => (
              <option key={option.code} value={option.code}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <label className="switch">
          <input type="checkbox" checked={useLrclib} onChange={(event) => setUseLrclib(event.target.checked)} data-testid="song-lrclib" />
          <span className="switch__track" aria-hidden="true" />
          <span className="switch__text">
            <span className="switch__title">Look the lyrics up online</span>
            <span className="field__hint">
              Asks lrclib.net for the words. Only the artist, title and length of the song are sent. Stays off unless you switch it on.
            </span>
          </span>
        </label>

        {problem ? (
          <div className="form-error" role="alert" data-testid="add-song-error">
            <Icon name="alert" />
            <div>
              <strong>{problem.title}</strong>
              {problem.detail ? <div>{problem.detail}</div> : null}
              {problem.advice ? <div>{problem.advice}</div> : null}
            </div>
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
