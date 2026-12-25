import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveChannel, HIDDEN_RELEASE_MS, type LiveChannel } from './liveChannel';

type Status = 'SUBSCRIBED' | 'CHANNEL_ERROR';
interface FakeChannel {
  topic: string;
  opts: unknown;
  event?: string;
  signal: () => void;
  status: (s: Status) => void;
  on(type: string, filter: { event: string }, cb: () => void): FakeChannel;
  subscribe(cb: (s: Status) => void): FakeChannel;
}

function setup() {
  const made: FakeChannel[] = [];
  const client = {
    channel: vi.fn((topic: string, opts: unknown) => {
      const ch: FakeChannel = {
        topic, opts, signal: () => {}, status: () => {},
        on(type, filter, cb) { this.event = `${type}:${filter.event}`; this.signal = cb; return this; },
        subscribe(cb) { this.status = cb; return this; },
      };
      made.push(ch);
      return ch;
    }),
    removeChannel: vi.fn(async (_ch: unknown) => 'ok'),
  };
  let listener = () => {};
  const doc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener: vi.fn((_type: string, fn: () => void) => { listener = fn; }),
  };
  const show = (state: DocumentVisibilityState) => { doc.visibilityState = state; listener(); };
  const onSignal = vi.fn();
  const live: LiveChannel = createLiveChannel({ client: async () => client as never, doc: doc as never, onSignal });
  return { live, client, made, doc, show, onSignal };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe('live channel', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** Started for u1 and accepted by the server. */
  async function connected() {
    const t = setup();
    t.live.start('u1');
    await tick();
    t.made[0].status('SUBSCRIBED');
    return t;
  }

  it('joins the private channel for the account', async () => {
    const { made } = await connected();
    expect(made).toHaveLength(1);
    expect(made[0].topic).toBe('sync:u1');
    expect(made[0].opts).toEqual({ config: { private: true } });
    expect(made[0].event).toBe('broadcast:changed');
  });

  it('asks for a pull on connect and on each signal', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const { made, onSignal, live } = await connected();
    expect(live.isLive()).toBe(true);
    made[0].signal();
    random.mockReturnValue(1);
    made[0].status('SUBSCRIBED');
    made[0].signal();
    expect(onSignal.mock.calls).toEqual([[0], [200], [1000], [1000]]);
  });

  it('releases the connection after 5 minutes hidden', async () => {
    const { live, client, made, show } = await connected();
    show('hidden');
    await tick(HIDDEN_RELEASE_MS - 1);
    show('hidden'); // a repeated event must not restart the clock
    await tick(1);
    expect(client.removeChannel).toHaveBeenCalledTimes(1);
    expect(client.removeChannel).toHaveBeenCalledWith(made[0]);
    expect(live.isLive()).toBe(false);
  });

  it('keeps it when hidden for less than 5 minutes', async () => {
    const { live, client, made, show } = await connected();
    show('hidden');
    await tick(HIDDEN_RELEASE_MS - 1);
    show('visible');
    await tick(HIDDEN_RELEASE_MS);
    expect(client.removeChannel).not.toHaveBeenCalled();
    expect(made).toHaveLength(1);
    expect(live.isLive()).toBe(true);
  });

  it('reconnects once when shown again, and pulls', async () => {
    const { live, made, doc, show, onSignal } = await connected();
    show('hidden');
    await tick(HIDDEN_RELEASE_MS);
    onSignal.mockClear();
    show('visible');
    show('visible');
    await tick();
    expect(made).toHaveLength(2);
    made[1].status('SUBSCRIBED');
    expect(live.isLive()).toBe(true);
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(doc.addEventListener).toHaveBeenCalledTimes(1);
  });

  it('releases a connection started while hidden', async () => {
    const { live, client, doc } = setup();
    doc.visibilityState = 'hidden';
    live.start('u1');
    await tick(HIDDEN_RELEASE_MS);
    expect(client.removeChannel).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect after stop() while hidden', async () => {
    const { live, client, made, show } = await connected();
    show('hidden');
    live.stop();
    await tick(HIDDEN_RELEASE_MS);
    show('visible');
    await tick();
    expect(client.removeChannel).toHaveBeenCalledTimes(1);
    expect(made).toHaveLength(1);
    expect(live.isLive()).toBe(false);
  });

  it('switching account leaves only the new channel', async () => {
    const { live, made } = setup();
    live.start('u1');
    live.start('u2'); // before the client resolves
    await tick();
    expect(made.map((c) => c.topic)).toEqual(['sync:u2']);
  });

  it('ignores a channel it has left', async () => {
    const { live, made, onSignal } = await connected();
    live.start('u2');
    await tick();
    onSignal.mockClear();
    made[0].signal();
    made[0].status('SUBSCRIBED');
    expect(onSignal).not.toHaveBeenCalled();
    expect(live.isLive()).toBe(false);
  });

  // The client hands back the old channel for a topic until it has finished leaving.
  it('waits for the old channel to be gone before joining again', async () => {
    const { live, client, made } = await connected();
    let left = (_status: string) => {};
    client.removeChannel.mockImplementationOnce(() => new Promise<string>((resolve) => { left = resolve; }));
    live.start('u1');
    await tick();
    expect(made).toHaveLength(1);
    left('ok');
    await tick();
    expect(made).toHaveLength(2);
  });

  it('stays not live when the server refuses the channel', async () => {
    const { live, client, made, show } = setup();
    live.start('u1');
    await tick();
    made[0].status('CHANNEL_ERROR');
    expect(live.isLive()).toBe(false);
    // The client keeps retrying a refused join by itself, so give up after a few.
    made[0].status('CHANNEL_ERROR');
    made[0].status('CHANNEL_ERROR');
    expect(client.removeChannel).toHaveBeenCalledTimes(1);
    expect(live.isLive()).toBe(false);
    show('visible'); // coming back tries once more
    await tick();
    expect(made).toHaveLength(2);
  });

  it('a dropped connection that rejoins is not mistaken for a refusal', async () => {
    const { live, client, made } = await connected();
    for (let i = 0; i < 5; i++) {
      made[0].status('CHANNEL_ERROR');
      expect(live.isLive()).toBe(false);
      made[0].status('SUBSCRIBED');
    }
    expect(client.removeChannel).not.toHaveBeenCalled();
    expect(live.isLive()).toBe(true);
  });

  it('stays quiet when there is no client', async () => {
    const live = createLiveChannel({
      client: () => Promise.reject(new Error('not configured')),
      doc: { visibilityState: 'visible', addEventListener: () => {} },
      onSignal: () => {},
    });
    live.start('u1');
    await tick();
    expect(live.isLive()).toBe(false);
  });
});
