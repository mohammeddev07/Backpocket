import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';

// The push half of sync: the server broadcasts "changed" on the account's
// private topic and this device pulls. Purely an accelerator, so every failure
// here just leaves it not live and polling carries on.

/** Connections are limited, so a hidden app gives its one back. */
export const HIDDEN_RELEASE_MS = 5 * 60_000;
/** A refused join is retried by the client forever; stop after this many errors in a row. */
const MAX_ERRORS = 3;

type Client = Pick<SupabaseClient, 'channel' | 'removeChannel'>;

export interface LiveChannel { start(userId: string): void; stop(): void; isLive(): boolean }

export function createLiveChannel(deps: {
  client: () => Promise<Client>;
  doc: Pick<Document, 'visibilityState' | 'addEventListener'>;
  onSignal: (delayMs: number) => void;
}): LiveChannel {
  let userId: string | null = null;
  let joined: { client: Client; channel: RealtimeChannel } | null = null;
  let live = false;
  let joining = false;
  /** Bumped by every drop, so a join still waiting for the client gives up. */
  let generation = 0;
  // The client hands back the old channel for a topic until it has finished leaving.
  let removal: Promise<unknown> = Promise.resolve();
  let release: ReturnType<typeof setTimeout> | undefined;
  let hiddenAt: number | null = null;

  function drop(): void {
    generation++;
    joining = false;
    live = false;
    const old = joined;
    joined = null;
    if (old) removal = old.client.removeChannel(old.channel).catch(() => {});
  }

  async function join(): Promise<void> {
    const uid = userId;
    if (!uid || joined || joining) return;
    joining = true;
    const mine = generation;
    try {
      const client = await deps.client();
      await removal;
      if (mine !== generation) return;
      let errors = 0;
      const channel = client.channel(`sync:${uid}`, { config: { private: true } });
      joined = { client, channel };
      channel
        // A little spread, so a burst of edits (or many devices) doesn't pull in lockstep.
        .on('broadcast', { event: 'changed' }, () => {
          if (joined?.channel === channel) deps.onSignal(200 + Math.random() * 800);
        })
        .subscribe((status) => {
          if (joined?.channel !== channel) return;
          live = status === 'SUBSCRIBED';
          if (live) {
            errors = 0;
            // Signals missed while disconnected are caught up by a pull on (re)connect.
            deps.onSignal(Math.random() * 1000);
          } else if (status === 'CLOSED' || (status === 'CHANNEL_ERROR' && ++errors >= MAX_ERRORS)) {
            // The client never rejoins a closed channel. The next show or start does.
            drop();
          }
        });
    } catch { /* polling only */ } finally {
      if (mine === generation) joining = false;
    }
  }

  function stopClock(): void {
    clearTimeout(release);
    release = undefined;
    hiddenAt = null;
  }

  function watchVisibility(): void {
    if (!userId) return;
    if (deps.doc.visibilityState === 'hidden') {
      hiddenAt ??= Date.now();
      release ??= setTimeout(drop, HIDDEN_RELEASE_MS);
    } else {
      // A suspended tab runs no timers, so the release may be overdue and the socket dead.
      if (hiddenAt !== null && Date.now() - hiddenAt >= HIDDEN_RELEASE_MS) drop();
      stopClock();
      void join();
    }
  }
  deps.doc.addEventListener('visibilitychange', watchVisibility);

  function stop(): void {
    userId = null;
    stopClock();
    drop();
  }

  return {
    start(id) {
      stop();
      userId = id;
      void join();
      watchVisibility();
    },
    stop,
    isLive: () => live,
  };
}
