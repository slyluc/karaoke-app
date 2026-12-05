import { Icon } from "../Icon";
import { useApp, useController } from "../context";

/** The queue in the library's side column: who is up, in which order, and a way to start. */
export function QueuePanel({ onStarted }: { onStarted?: () => void }) {
  const controller = useController();
  const queue = useApp((s) => s.queue);
  const onStage = useApp((s) => s.playback.trackId !== null);
  const hostId = useApp((s) => s.hostClientId);

  return (
    <section className="panel" aria-labelledby="queue-heading" data-testid="queue-panel">
      <header className="panel__header">
        <h2 id="queue-heading">Up next</h2>
        {queue.length > 0 ? (
          <button type="button" className="btn btn--small btn--quiet" onClick={() => controller.queue.clear()} data-testid="queue-clear">
            Clear
          </button>
        ) : null}
      </header>

      {queue.length === 0 ? (
        <p className="panel__empty" data-testid="queue-empty">
          Nothing queued. Press “Queue” on a song, or let people add songs from their phones.
        </p>
      ) : (
        <>
          <ol className="queue-list" data-testid="queue-list">
            {queue.map((item, index) => (
              <li key={item.queueId} className="queue-item" data-testid="queue-item" data-queue-id={item.queueId} data-track-id={item.trackId}>
                <span className="queue-item__number tabular">{index + 1}</span>
                <span className="queue-item__text">
                  <span className="queue-item__title">{item.title}</span>
                  <span className="queue-item__by">
                    {item.artist ? `${item.artist} · ` : ""}
                    {item.requestedById === hostId ? "added on this screen" : `added by ${item.requestedBy}`}
                  </span>
                </span>
                <span className="queue-item__actions">
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => controller.queue.move(item.queueId, index - 1)}
                    disabled={index === 0}
                    aria-label={`Move ${item.title} up`}
                    data-testid="queue-up"
                  >
                    <Icon name="up" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => controller.queue.move(item.queueId, index + 1)}
                    disabled={index === queue.length - 1}
                    aria-label={`Move ${item.title} down`}
                    data-testid="queue-down"
                  >
                    <Icon name="down" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn--danger"
                    onClick={() => controller.queue.remove(item.queueId)}
                    aria-label={`Take ${item.title} off the queue`}
                    data-testid="queue-remove"
                  >
                    <Icon name="close" />
                  </button>
                </span>
              </li>
            ))}
          </ol>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              if (controller.queue.next()) onStarted?.();
            }}
            data-testid="queue-next"
          >
            <Icon name={onStage ? "next" : "play"} /> {onStage ? "Next song" : "Start singing"}
          </button>
        </>
      )}
    </section>
  );
}
