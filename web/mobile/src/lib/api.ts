/**
 * REST calls to the karaoke server. Always same-origin relative URLs; the room token goes
 * in the `X-Karaoke-Token` header.
 */
import type { ApiError, CreateJobResponse, ErrorCode, JobList, JobRequest, Settings, Track, TrackList } from "@contracts";

export class ApiFailure extends Error {
  /** HTTP status, or 0 when the request never got an answer. */
  readonly status: number;
  /** A contract error code, or "NETWORK" when the server could not be reached. */
  readonly code: ErrorCode | "NETWORK";
  readonly retryable: boolean;

  constructor(message: string, status: number, code: ErrorCode | "NETWORK", retryable: boolean) {
    super(message);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const NETWORK_MESSAGE = "Could not reach the karaoke computer. Check that this phone is still on the same Wi-Fi.";

function statusMessage(status: number): string {
  if (status === 401) return "This join link no longer works. Scan the QR code on the karaoke screen again.";
  if (status === 403) return "That can only be done from the karaoke computer itself.";
  if (status === 404) return "That is no longer there. It may have been removed.";
  if (status === 409) return "That could not be done right now. Try again in a moment.";
  if (status >= 500) return "The karaoke computer had a problem. Try again in a moment.";
  return "That did not work. Try again.";
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class Api {
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(token: string, fetchImpl?: FetchLike) {
    this.token = token;
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = { "X-Karaoke-Token": this.token, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetchImpl(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
      });
    } catch {
      throw new ApiFailure(NETWORK_MESSAGE, 0, "NETWORK", true);
    }
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const info = (parsed as ApiError | null)?.error;
      if (info && typeof info.code === "string") {
        throw new ApiFailure(info.message || statusMessage(response.status), response.status, info.code, info.retryable === true);
      }
      throw new ApiFailure(statusMessage(response.status), response.status, response.status === 401 ? "UNAUTHORIZED" : "INTERNAL", response.status >= 500);
    }
    return { status: response.status, data: parsed as T };
  }

  async listTracks(): Promise<TrackList> {
    return (await this.request<TrackList>("GET", "/api/tracks")).data;
  }

  /** One track with its lyrics. */
  async getTrack(trackId: string): Promise<Track> {
    return (await this.request<Track>("GET", `/api/tracks/${encodeURIComponent(trackId)}`)).data;
  }

  async listJobs(): Promise<JobList> {
    return (await this.request<JobList>("GET", "/api/jobs")).data;
  }

  async getSettings(): Promise<Settings> {
    return (await this.request<Settings>("GET", "/api/settings")).data;
  }

  async createJob(request: JobRequest): Promise<CreateJobResponse> {
    return (await this.request<CreateJobResponse>("POST", "/api/jobs", request)).data;
  }

  async retryJob(jobId: string): Promise<CreateJobResponse> {
    return (await this.request<CreateJobResponse>("POST", `/api/jobs/${encodeURIComponent(jobId)}/retry`)).data;
  }

  /**
   * Can the server be reached, and does it accept our token?
   * "ok" | "unauthorized" (the link is stale) | "unreachable" (network, Wi-Fi, certificate).
   */
  async probe(): Promise<"ok" | "unauthorized" | "unreachable"> {
    try {
      await this.request<unknown>("GET", "/api/health");
      return "ok";
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 401) return "unauthorized";
      if (error instanceof ApiFailure && error.status === 0) return "unreachable";
      // Any other answer still proves the server is there.
      return error instanceof ApiFailure && error.status >= 500 ? "unreachable" : "ok";
    }
  }
}
