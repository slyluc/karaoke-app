/* GENERATED from schemas/contracts.schema.json by `npm run gen:ts` - do not edit by hand. */

/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "ErrorCode".
 */
export type ErrorCode =
  | "INVALID_URL"
  | "VIDEO_UNAVAILABLE"
  | "DOWNLOAD_FAILED"
  | "TOO_LONG"
  | "UNSUPPORTED_MEDIA"
  | "GPU_UNAVAILABLE"
  | "GPU_OOM"
  | "MODEL_DOWNLOAD_FAILED"
  | "NO_VOCALS_DETECTED"
  | "ALIGNMENT_FAILED"
  | "DISK_FULL"
  | "CANCELLED"
  | "INTERNAL"
  | "BAD_REQUEST"
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNKNOWN_TYPE"
  | "ROOM_FULL"
  | "NO_HOST"
  | "HOST_REPLACED"
  | "CLIENT_REPLACED";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Stage".
 */
export type Stage = "ingest" | "separate" | "split_vocals" | "lyrics" | "pitch" | "finalize";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "JobStatus".
 */
export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Role".
 */
export type Role = "host" | "phone";
export type MicStatus = "off" | "connecting" | "live" | "score_only";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "LyricsStatus".
 */
export type LyricsStatus = "aligned" | "needs_review" | "none";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "LyricsSource".
 */
export type LyricsSource = "provided" | "lrclib" | "transcribed" | "none";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "MicStatus".
 */
export type MicStatus1 = "off" | "connecting" | "live" | "score_only";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PlaybackAction".
 */
export type PlaybackAction = "play" | "pause" | "seek" | "restart" | "next" | "stop";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PlaybackStatus".
 */
export type PlaybackStatus = "idle" | "loading" | "playing" | "paused" | "ended";
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "QueueAction".
 */
export type QueueAction = "add" | "remove" | "move" | "clear";

/**
 * Every contract type of the karaoke app, version 1.0.0. Wire form (camelCase).
 */
export interface KaraokeContracts {
  [k: string]: unknown;
}
/**
 * Body of every non-2xx REST response.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "ApiError".
 */
export interface ApiError {
  error: ErrorInfo;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "ErrorInfo".
 */
export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  stage: Stage | null;
  retryable: boolean;
  details: {
    [k: string]: unknown;
  };
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Audio".
 */
export interface Audio {
  sampleRate: 44100;
  channels: 2;
  /**
   * Integrated loudness of the original mix
   */
  loudnessLufs: number | null;
  stems: Stems;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Stems".
 */
export interface Stems {
  instrumental: Stem;
  lead: Stem;
  /**
   * null when the lead/backing split was skipped or failed
   */
  backing: Stem | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Stem".
 */
export interface Stem {
  /**
   * Path relative to the track directory, forward slashes
   */
  path: string;
  format: "flac";
  /**
   * Sample peak in dBFS
   */
  peakDb: number | null;
}
/**
 * ``202`` with ``job`` for new work; ``200`` with ``existing_track_id`` when the video is already in the library.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "CreateJobResponse".
 */
export interface CreateJobResponse {
  job: Job | null;
  existingTrackId: string | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Job".
 */
export interface Job {
  id: string;
  status: JobStatus;
  stage: Stage | null;
  /**
   * Overall progress of the whole job
   */
  progress: number;
  message: string | null;
  request: JobRequest;
  trackId: string | null;
  error: ErrorInfo | null;
  createdAt: string;
  updatedAt: string;
}
/**
 * Body of ``POST /api/jobs``.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "JobRequest".
 */
export interface JobRequest {
  source: YoutubeSource | UploadSource;
  /**
   * Pasted lyrics, one line per sung line
   */
  lyricsText: string | null;
  /**
   * ISO 639-1; null means auto-detect
   */
  language: string | null;
  /**
   * Overrides the detected title
   */
  title: string | null;
  /**
   * Overrides the detected artist
   */
  artist: string | null;
  options: JobOptions;
  /**
   * Lines with hand-set start times (v1.2.0). When given, they replace lyricsText and the words of each line are timed inside the window from its start to the next line's start
   */
  syncedLines: SyncedLine[] | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "YoutubeSource".
 */
export interface YoutubeSource {
  kind: "youtube";
  url: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "UploadSource".
 */
export interface UploadSource {
  kind: "upload";
  uploadId: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "JobOptions".
 */
export interface JobOptions {
  splitBacking: boolean;
  pitch: boolean;
  useLrclib: boolean;
}
/**
 * A lyric line whose start was set by hand (tap-along in the editor).
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "SyncedLine".
 */
export interface SyncedLine {
  text: string;
  /**
   * Seconds from the start of the stems where the line begins
   */
  start: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "DoctorCheck".
 */
export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string | null;
}
/**
 * JSON printed by ``python -m karaoke_pipeline doctor``.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "DoctorReport".
 */
export interface DoctorReport {
  ok: boolean;
  gpu: GpuInfo | null;
  checks: DoctorCheck[];
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "GpuInfo".
 */
export interface GpuInfo {
  name: string;
  vramTotalMb: number;
  vramFreeMb: number | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "EvDone".
 */
export interface EvDone {
  event: "done";
  trackId: string;
  manifest: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "EvError".
 */
export interface EvError {
  event: "error";
  stage: Stage | null;
  code: ErrorCode;
  message: string;
  retryable: boolean;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "EvProgress".
 */
export interface EvProgress {
  event: "progress";
  stage: Stage;
  /**
   * Progress within this stage
   */
  progress: number;
  message: string | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "EvStageDone".
 */
export interface EvStageDone {
  event: "stage_done";
  stage: Stage;
  seconds: number;
  /**
   * True when a previous run's output was reused
   */
  skipped: boolean;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "EvStageStart".
 */
export interface EvStageStart {
  event: "stage_start";
  stage: Stage;
  /**
   * 1-based position among the stages of this run
   */
  index: number;
  count: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "EvWarning".
 */
export interface EvWarning {
  event: "warning";
  stage: Stage;
  code: string;
  message: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Health".
 */
export interface Health {
  status: "ok" | "degraded";
  contractsVersion: string;
  serverVersion: string;
  gpu: GpuInfo | null;
  diskFreeGb: number;
  pipeline: PipelineHealth;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PipelineHealth".
 */
export interface PipelineHealth {
  ok: boolean;
  detail: string | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Hello".
 */
export interface Hello {
  clientId: string;
  role: Role;
  name: string;
  color: string | null;
  serverMs: number;
  contractsVersion: string;
  iceServers: IceServer[];
  room: RoomState;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "IceServer".
 */
export interface IceServer {
  urls: string[];
  username: string | null;
  credential: string | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "RoomState".
 */
export interface RoomState {
  hostConnected: boolean;
  /**
   * Increments every time a host joins. Phones re-offer their microphone when it changes.
   */
  hostEpoch: number;
  maxMics: number;
  phones: PhoneInfo[];
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PhoneInfo".
 */
export interface PhoneInfo {
  clientId: string;
  name: string;
  color: string;
  mic: MicStatus;
  muted: boolean;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "IceCandidate".
 */
export interface IceCandidate {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
  usernameFragment: string | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "JobCompleted".
 */
export interface JobCompleted {
  jobId: string;
  trackId: string;
  job: Job;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "JobFailed".
 */
export interface JobFailed {
  jobId: string;
  error: ErrorInfo;
  job: Job;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "JobList".
 */
export interface JobList {
  jobs: Job[];
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "JobProgress".
 */
export interface JobProgress {
  jobId: string;
  stage: Stage;
  index: number;
  count: number;
  /**
   * Progress within the current stage
   */
  progress: number;
  /**
   * Progress of the whole job
   */
  overall: number;
  message: string | null;
}
/**
 * Sent on status changes that are not completion or failure (queued, running, cancelled).
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "JobUpdated".
 */
export interface JobUpdated {
  job: Job;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Line".
 */
export interface Line {
  id: string;
  start: number;
  end: number;
  text: string;
  words: Word[];
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Word".
 */
export interface Word {
  text: string;
  /**
   * Seconds from the start of the stems
   */
  start: number;
  end: number;
  confidence: number | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Lyrics".
 */
export interface Lyrics {
  status: LyricsStatus;
  source: LyricsSource;
  /**
   * Incremented on every edit
   */
  revision: number;
  /**
   * User-set global shift applied at render time
   */
  offsetMs: number;
  lines: Line[];
}
/**
 * Body of ``PUT /api/tracks/{id}/lyrics``.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "LyricsUpdate".
 */
export interface LyricsUpdate {
  /**
   * Revision the edit was based on; mismatch gives 409 CONFLICT
   */
  baseRevision: number;
  offsetMs: number;
  lines: Line[];
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "MicChannel".
 */
export interface MicChannel {
  gain: number;
  muted: boolean;
  reverb: number;
}
/**
 * What ``track.getSettings()`` actually reports on the phone, not what was requested.
 *
 * ``null`` means the browser did not report that setting (Safari reports only echo cancellation).
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "MicConstraints".
 */
export interface MicConstraints {
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "MicLevel".
 */
export interface MicLevel {
  rms: number;
  peak: number;
  clipping: boolean;
  /**
   * Receive-side buffering delay measured by the host
   */
  latencyMs: number | null;
}
/**
 * No fields: mute every microphone now.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "MicPanic".
 */
export interface MicPanic {}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "MicStateMsg".
 */
export interface MicStateMsg {
  status: MicStatus1;
  muted: boolean;
  constraints: MicConstraints | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "MixerCommand".
 */
export interface MixerCommand {
  /**
   * For example "stems.backing" or "micMonitor"
   */
  path: string;
  value: number | boolean;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "MixerState".
 */
export interface MixerState {
  stems: StemGains;
  master: number;
  /**
   * false = voices are not played through the speakers
   */
  micMonitor: boolean;
  micMaster: number;
  /**
   * Keyed by phone clientId
   */
  mics: {
    [k: string]: MicChannel;
  };
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "StemGains".
 */
export interface StemGains {
  instrumental: number;
  lead: number;
  backing: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PipelineInfo".
 */
export interface PipelineInfo {
  /**
   * stage -> model actually used
   */
  models: {
    [k: string]: string;
  };
  /**
   * stage -> seconds taken
   */
  stageSec: {
    [k: string]: number;
  };
  warnings: string[];
}
/**
 * The ``--request`` file the server writes for one pipeline run.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PipelineRequest".
 */
export interface PipelineRequest {
  trackId: string;
  job: JobRequest;
  /**
   * Absolute path of the uploaded file
   */
  uploadPath: string | null;
  /**
   * Absolute path of the model cache directory
   */
  modelsDir: string;
  maxDurationSec: number;
  /**
   * Restrict the run to these stages (used by re-align)
   */
  onlyStages: Stage[] | null;
}
/**
 * Contents of the file a ``PitchRef`` points to.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PitchData".
 */
export interface PitchData {
  hopMs: number;
  /**
   * Fundamental frequency in Hz per hop; 0 means unvoiced
   */
  f0: number[];
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PitchFrames".
 */
export interface PitchFrames {
  /**
   * Server-synced time of the first frame
   */
  startServerMs: number;
  hopMs: number;
  /**
   * Hz per frame; 0 means unvoiced
   */
  f0: number[];
  /**
   * Level per frame, same length as f0
   */
  rms: number[];
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PitchRef".
 */
export interface PitchRef {
  path: string;
  hopMs: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PlaybackCommand".
 */
export interface PlaybackCommand {
  action: PlaybackAction;
  /**
   * Required for seek
   */
  positionSec: number | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "PlaybackState".
 */
export interface PlaybackState {
  trackId: string | null;
  status: PlaybackStatus;
  positionSec: number;
  /**
   * Server time at which position_sec was true
   */
  atServerMs: number;
  rate: number;
  lyricsRevision: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "QueueCommand".
 */
export interface QueueCommand {
  action: QueueAction;
  /**
   * Required for add
   */
  trackId: string | null;
  /**
   * Required for remove and move
   */
  queueId: string | null;
  /**
   * Required for move
   */
  toIndex: number | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "QueueItem".
 */
export interface QueueItem {
  queueId: string;
  trackId: string;
  title: string;
  artist: string | null;
  /**
   * Display name of whoever added it
   */
  requestedBy: string;
  requestedById: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "QueueState".
 */
export interface QueueState {
  items: QueueItem[];
}
/**
 * Body of ``POST /api/tracks/{id}/realign``.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "RealignRequest".
 */
export interface RealignRequest {
  lyricsText: string;
  language: string | null;
  /**
   * Hand-set line starts (v1.2.0): keep each line where it starts and time only its words
   */
  syncedLines: SyncedLine[] | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "RtcAnswer".
 */
export interface RtcAnswer {
  connId: number;
  sdp: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "RtcHangup".
 */
export interface RtcHangup {
  /**
   * null means every connection with this peer
   */
  connId: number | null;
  reason: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "RtcIce".
 */
export interface RtcIce {
  connId: number;
  /**
   * null marks the end of candidates
   */
  candidate: IceCandidate | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "RtcOffer".
 */
export interface RtcOffer {
  /**
   * Increments on every attempt by this phone
   */
  connId: number;
  sdp: string;
  iceRestart: boolean;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "ScoreFinal".
 */
export interface ScoreFinal {
  trackId: string;
  results: ScoreResult[];
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "ScoreResult".
 */
export interface ScoreResult {
  clientId: string;
  name: string;
  total: number;
  accuracyPct: number;
  rank: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "ScoreUpdate".
 */
export interface ScoreUpdate {
  trackId: string;
  clientId: string;
  lineId: string;
  linePct: number;
  points: number;
  total: number;
  streak: number;
}
/**
 * ``GET /api/session`` (loopback only): how phones join.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "SessionInfo".
 */
export interface SessionInfo {
  joinUrl: string;
  setupUrl: string;
  joinQrSvg: string;
  setupQrSvg: string;
  lanIp: string;
  port: number;
  setupPort: number;
  token: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Settings".
 */
export interface Settings {
  holdProcessingDuringPlayback: boolean;
  useLrclibByDefault: boolean;
  maxDurationSec: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "TimePing".
 */
export interface TimePing {
  /**
   * Client clock (ms) when the ping was sent
   */
  t0: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "TimePong".
 */
export interface TimePong {
  t0: number;
  serverMs: number;
}
/**
 * ``track.json`` and the body of ``GET /api/tracks/{id}``.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "Track".
 */
export interface Track {
  schemaVersion: 1;
  id: string;
  title: string;
  artist: string | null;
  durationSec: number;
  /**
   * ISO 639-1, for example en or da
   */
  language: string | null;
  createdAt: string;
  /**
   * Path relative to the track directory
   */
  thumbnail: string | null;
  source: TrackSource;
  audio: Audio;
  lyrics: Lyrics;
  pitch: PitchRef | null;
  pipeline: PipelineInfo;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "TrackSource".
 */
export interface TrackSource {
  kind: "youtube" | "upload";
  url: string | null;
  videoId: string | null;
  filename: string | null;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "TrackList".
 */
export interface TrackList {
  tracks: TrackSummary[];
}
/**
 * One row of ``GET /api/tracks``.
 *
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "TrackSummary".
 */
export interface TrackSummary {
  id: string;
  title: string;
  artist: string | null;
  durationSec: number;
  language: string | null;
  createdAt: string;
  thumbnail: string | null;
  lyricsStatus: LyricsStatus;
  hasBacking: boolean;
  hasPitch: boolean;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "TracksChanged".
 */
export interface TracksChanged {
  reason: "added" | "updated" | "deleted";
  trackId: string;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "UploadResponse".
 */
export interface UploadResponse {
  uploadId: string;
  filename: string;
  sizeBytes: number;
}
/**
 * This interface was referenced by `KaraokeContracts`'s JSON-Schema
 * via the `definition` "WsError".
 */
export interface WsError {
  code: ErrorCode;
  message: string;
  /**
   * The message type that caused the error
   */
  replyTo: string | null;
}
