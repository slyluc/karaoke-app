/**
 * REST client. Always same-origin relative URLs: in development Vite proxies them to
 * the mock hub, in production the real server hosts this page.
 */
import type {
  ApiError,
  CreateJobResponse,
  ErrorCode,
  ErrorInfo,
  Job,
  JobList,
  JobRequest,
  LyricsUpdate,
  RealignRequest,
  SessionInfo,
  Settings,
  Track,
  TrackList,
  UploadResponse,
} from "@contracts";

/** A failed request, always carrying the contract's error shape. */
export class ApiFailure extends Error {
  readonly status: number;
  readonly info: ErrorInfo;

  constructor(status: number, info: ErrorInfo) {
    super(info.message);
    this.name = "ApiFailure";
    this.status = status;
    this.info = info;
  }

  get code(): ErrorCode {
    return this.info.code;
  }
}

/** Marks failures that never reached the server (offline, server stopped). */
export const NETWORK_STATUS = 0;

function networkFailure(): ApiFailure {
  return new ApiFailure(NETWORK_STATUS, {
    code: "INTERNAL",
    message: "The karaoke server can't be reached. Check that it is still running.",
    stage: null,
    retryable: true,
    details: { network: true },
  });
}

function fallbackInfo(status: number): ErrorInfo {
  const code: ErrorCode =
    status === 404 ? "NOT_FOUND" : status === 409 ? "CONFLICT" : status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "INTERNAL";
  return { code, message: `The server answered with an error (${status}).`, stage: null, retryable: status >= 500, details: {} };
}

/** Room token from the page URL. A host on the server's own machine does not need one. */
export function pageToken(search: string = globalThis.location?.search ?? ""): string | null {
  return new URLSearchParams(search).get("t");
}

function authHeaders(): Record<string, string> {
  const token = pageToken();
  return token ? { "X-Karaoke-Token": token } : {};
}

async function parseFailure(response: Response): Promise<ApiFailure> {
  try {
    const body = (await response.json()) as Partial<ApiError>;
    if (body && body.error && typeof body.error.code === "string" && typeof body.error.message === "string") {
      return new ApiFailure(response.status, {
        code: body.error.code,
        message: body.error.message,
        stage: body.error.stage ?? null,
        retryable: body.error.retryable ?? false,
        details: body.error.details ?? {},
      });
    }
  } catch {
    /* not JSON: fall through */
  }
  return new ApiFailure(response.status, fallbackInfo(response.status));
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: { ...authHeaders(), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw networkFailure();
  }
  if (!response.ok) throw await parseFailure(response);
  return (await response.json()) as T;
}

/** URL of a file inside a track directory (stems, thumbnail, pitch). */
export function mediaUrl(trackId: string, path: string): string {
  const clean = path.split("/").map(encodeURIComponent).join("/");
  return `/media/${encodeURIComponent(trackId)}/${clean}`;
}

/** Fetch a media file as bytes. */
export async function fetchMedia(
  trackId: string,
  path: string,
  signal?: AbortSignal,
  variant: "original" | "mp3" | "mp3-mono" = "original",
): Promise<ArrayBuffer> {
  // Browsers that cannot decode FLAC (smart TVs) ask the server for a converted copy.
  const query = variant === "mp3" ? "?format=mp3" : variant === "mp3-mono" ? "?format=mp3&channels=1" : "";
  let response: Response;
  try {
    response = await fetch(mediaUrl(trackId, path) + query, { headers: authHeaders(), signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw networkFailure();
  }
  if (!response.ok) throw await parseFailure(response);
  return response.arrayBuffer();
}

/** Upload with progress (fetch cannot report upload progress, XMLHttpRequest can). */
function upload(file: File, onProgress?: (fraction: number) => void): Promise<UploadResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/uploads");
    for (const [name, value] of Object.entries(authHeaders())) xhr.setRequestHeader(name, value);
    xhr.responseType = "json";
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) onProgress(event.total > 0 ? event.loaded / event.total : 0);
    };
    xhr.onerror = () => reject(networkFailure());
    xhr.onload = () => {
      const body = xhr.response as (Partial<ApiError> & Partial<UploadResponse>) | null;
      if (xhr.status >= 200 && xhr.status < 300 && body && typeof body.uploadId === "string") {
        resolve(body as UploadResponse);
      } else if (body && body.error) {
        const info = body.error as Partial<ErrorInfo> & Pick<ErrorInfo, "code" | "message">;
        reject(
          new ApiFailure(xhr.status, {
            code: info.code,
            message: info.message,
            stage: info.stage ?? null,
            retryable: info.retryable ?? false,
            details: info.details ?? {},
          }),
        );
      } else {
        reject(new ApiFailure(xhr.status, fallbackInfo(xhr.status)));
      }
    };
    const form = new FormData();
    form.append("file", file, file.name);
    xhr.send(form);
  });
}

export const api = {
  listTracks: (signal?: AbortSignal) => request<TrackList>("GET", "/api/tracks", undefined, signal),
  getTrack: (id: string, signal?: AbortSignal) => request<Track>("GET", `/api/tracks/${encodeURIComponent(id)}`, undefined, signal),
  deleteTrack: (id: string) => request<Record<string, never>>("DELETE", `/api/tracks/${encodeURIComponent(id)}`),
  putLyrics: (id: string, update: LyricsUpdate) => request<Track>("PUT", `/api/tracks/${encodeURIComponent(id)}/lyrics`, update),
  realign: (id: string, body: RealignRequest) => request<CreateJobResponse>("POST", `/api/tracks/${encodeURIComponent(id)}/realign`, body),
  listJobs: () => request<JobList>("GET", "/api/jobs"),
  getJob: (id: string) => request<Job>("GET", `/api/jobs/${encodeURIComponent(id)}`),
  createJob: (body: JobRequest) => request<CreateJobResponse>("POST", "/api/jobs", body),
  cancelJob: (id: string) => request<Job>("DELETE", `/api/jobs/${encodeURIComponent(id)}`),
  retryJob: (id: string) => request<CreateJobResponse>("POST", `/api/jobs/${encodeURIComponent(id)}/retry`),
  upload,
  session: () => request<SessionInfo>("GET", "/api/session"),
  settings: () => request<Settings>("GET", "/api/settings"),
};

export type Api = typeof api;
