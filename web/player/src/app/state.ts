/**
 * Everything the React tree renders from. Written by the controller only.
 * High-rate values (song position, level meters) are deliberately not here.
 */
import type { HubStatus, LyricsStatus, MixerState, PlaybackStatus, QueueItem, RoomState, SessionInfo, Track, TrackSummary } from "@contracts";
import { defaultMixer } from "../audio/mixerState";
import type { EditorDoc } from "../editor/doc";
import type { JobView } from "../library/jobs";
import { initialScoring, type ScoringView } from "./scoreFeature";

export type NoticeKind = "info" | "success" | "warn" | "error";

export interface Notice {
  id: number;
  kind: NoticeKind;
  text: string;
  /** Optional button inside the notice. */
  actionLabel?: string;
  action?: () => void;
  /** Sticky notices stay until dismissed. */
  sticky: boolean;
  /** Notices with the same key replace each other. */
  key?: string;
}

/** What is on the stage. The live position is read from the engine, not from here. */
export interface PlaybackView {
  trackId: string | null;
  status: PlaybackStatus;
  /** The full track document once it has been fetched. */
  track: Track | null;
  durationSec: number;
  /** 0..1 while the stems download and decode. */
  loadProgress: number;
  /** Display name of whoever queued this song, when it came from the queue. */
  requestedBy: string | null;
  /** Lyric offset in use right now (may be a nudge that is still being saved). */
  offsetMs: number;
  offsetSaving: boolean;
}

/** One phone's microphone connection as the host sees it. Levels are read from the mic feature per frame. */
export interface MicView {
  clientId: string;
  connId: number;
  connection: RTCPeerConnectionState;
  /** True once the phone's audio is attached to the mixer. */
  hasAudio: boolean;
  /** Receive-side buffering delay from getStats(), in milliseconds. */
  latencyMs: number | null;
  packetsPerSec: number | null;
}

/** The song announced between two songs, about to start by itself. */
export interface UpNextView {
  queueId: string;
  title: string;
  artist: string | null;
  /** Who queued it, or null when it was queued on this screen. */
  requestedBy: string | null;
  /** Local clock time (ms) at which it starts. */
  startsAtMs: number;
}

/** What the feedback guard has done since it was last reset. */
export interface GuardView {
  /** Frequencies (Hz) of the notch filters in place. */
  notches: number[];
  /** Turn-down of the voices in dB (0 = none). */
  duckDb: number;
  howls: number;
  lastHowlHz: number | null;
}

/** Tap-along: "line" marks the start of each line, "word" the start of each word. */
export type TapMode = "line" | "word";

/** The lyric editor. Null in `AppState` while it is closed. */
export interface EditorView {
  trackId: string;
  title: string;
  artist: string | null;
  language: string | null;
  durationSec: number;
  /** "loading" until the track has been fetched; "failed" when it could not be. */
  phase: "loading" | "ready" | "failed";
  loadError: string | null;
  /** `lyrics.status` as the server last reported it. */
  serverStatus: LyricsStatus;
  /** `lyrics.revision` the working copy is based on. */
  baseRevision: number;
  /** The working copy. Always satisfies the track rules. */
  doc: EditorDoc;
  /** True when the working copy differs from what the server has. */
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  selectedLineId: string | null;
  /** Index of the selected word inside the selected line, or null when the whole line is selected. */
  selectedWord: number | null;
  saving: boolean;
  /** The last thing that went wrong (saving, timing automatically), in plain words. */
  error: string | null;
  /** Set when the lyrics changed on the server while this copy has edits of its own. */
  conflict: { revision: number } | null;
  /** Set while "time it automatically" runs. `jobId` is null until the server has answered. */
  realign: { jobId: string | null; label: string; progress: number; cancelling: boolean } | null;
  /** Set while tap-along runs. `lineIndex` equals the number of lines once the last one was tapped. */
  tap: { mode: TapMode; lineIndex: number; wordIndex: number; taps: number } | null;
  /** The line that plays round and round, if any. */
  loopLineId: string | null;
  /** True when the editor itself put the song on the karaoke screen (so it takes it off again when it closes). */
  ownsStage: boolean;
  /** Asks the screen to put the keyboard into a line's text field. `nonce` makes each request distinct. */
  focus: { lineId: string; caret: number | null; nonce: number } | null;
}

export interface AudioView {
  /** True once the Start button resumed the AudioContext. */
  started: boolean;
  contextState: "suspended" | "running" | "closed" | "interrupted";
  sampleRate: number;
}

export interface AppState {
  // --- connection
  hubStatus: HubStatus;
  /** Set when the hub closed this page for good (another karaoke screen took over). */
  hubFatal: string | null;
  hostClientId: string | null;
  // --- library
  tracks: TrackSummary[] | null;
  tracksError: string | null;
  jobs: JobView[];
  /** Track ids that were just added, so the library can point at them. */
  freshTrackIds: string[];
  // --- stage
  audio: AudioView;
  playback: PlaybackView;
  mixer: MixerState;
  /** Microphone connections, keyed by phone clientId. */
  mics: Record<string, MicView>;
  guard: GuardView;
  // --- room
  queue: QueueItem[];
  upNext: UpNextView | null;
  room: RoomState | null;
  session: SessionInfo | null;
  sessionError: string | null;
  // --- lyric editor
  editor: EditorView | null;
  // --- scoring
  scoring: ScoringView;
  // --- messages
  notices: Notice[];
}

export function idlePlayback(): PlaybackView {
  return { trackId: null, status: "idle", track: null, durationSec: 0, loadProgress: 0, requestedBy: null, offsetMs: 0, offsetSaving: false };
}

export function initialState(): AppState {
  return {
    hubStatus: "idle",
    hubFatal: null,
    hostClientId: null,
    tracks: null,
    tracksError: null,
    jobs: [],
    freshTrackIds: [],
    audio: { started: false, contextState: "suspended", sampleRate: 0 },
    playback: idlePlayback(),
    mixer: defaultMixer(),
    mics: {},
    guard: { notches: [], duckDb: 0, howls: 0, lastHowlHz: null },
    queue: [],
    upNext: null,
    room: null,
    session: null,
    sessionError: null,
    editor: null,
    scoring: initialScoring(),
    notices: [],
  };
}
