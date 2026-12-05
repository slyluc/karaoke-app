/**
 * Phones as remote controls. A phone never changes anything itself: it sends
 * `playback.command` or `mixer.command`, and the host applies it through exactly the same
 * methods as the buttons and faders on this screen, then publishes the resulting state.
 * The state is published even when a command changed nothing, so a remote that guessed
 * wrong snaps back to the truth.
 */
import type { MixerCommand, PlaybackCommand } from "@contracts";
import type { Core } from "./core";
import type { MixerFeature } from "./mixerFeature";
import type { PlaybackFeature } from "./playbackFeature";
import type { QueueFeature } from "./queueFeature";

export class RemoteFeature {
  private offs: Array<() => void> = [];

  constructor(
    private readonly core: Core,
    private readonly playback: PlaybackFeature,
    private readonly mixer: MixerFeature,
    private readonly queue: QueueFeature,
  ) {}

  start(): void {
    const { hub } = this.core;
    this.offs.push(
      hub.on("playback.command", (command) => this.onPlaybackCommand(command)),
      hub.on("mixer.command", (command) => this.onMixerCommand(command)),
    );
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
  }

  /** Apply one transport command. Public so tests and keyboard shortcuts can use the same path. */
  onPlaybackCommand(command: PlaybackCommand): void {
    switch (command.action) {
      case "play":
        this.playback.play();
        break;
      case "pause":
        this.playback.pause();
        break;
      case "seek":
        if (typeof command.positionSec === "number") this.playback.seek(command.positionSec);
        break;
      case "restart":
        this.playback.restart();
        break;
      case "next":
        this.queue.next();
        break;
      case "stop":
        this.queue.cancelUpNext();
        this.playback.stop();
        break;
    }
    this.playback.publish();
  }

  onMixerCommand(command: MixerCommand): void {
    this.mixer.set(command.path, command.value);
    this.mixer.publish();
  }
}
