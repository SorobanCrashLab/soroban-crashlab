/**
 * Minimal in-process pub/sub backing GraphQL subscriptions (#2254).
 *
 * Each subscriber gets its own queue so a slow consumer cannot block
 * publishers, and `close()` ends the async iterator cleanly. This is the
 * single-process transport; wiring Redis/NATS later only needs a different
 * `PubSub` implementation.
 */

export type Unsubscribe = () => void;

export interface PubSub {
  publish<T>(topic: string, payload: T): void;
  subscribe<T>(topic: string): AsyncIterableIterator<T>;
}

interface Subscriber<T> {
  queue: T[];
  waiting?: (result: IteratorResult<T>) => void;
  closed: boolean;
}

class TopicChannel {
  private readonly subscribers = new Set<Subscriber<unknown>>();

  publish(payload: unknown): void {
    for (const subscriber of this.subscribers) {
      if (subscriber.closed) continue;
      if (subscriber.waiting) {
        const resolve = subscriber.waiting;
        subscriber.waiting = undefined;
        resolve({ value: payload, done: false });
      } else {
        // Bound the per-subscriber buffer so a stalled client cannot leak.
        if (subscriber.queue.length >= 100) subscriber.queue.shift();
        subscriber.queue.push(payload);
      }
    }
  }

  add<T>(subscriber: Subscriber<T>): void {
    this.subscribers.add(subscriber as Subscriber<unknown>);
  }

  remove<T>(subscriber: Subscriber<T>): void {
    this.subscribers.delete(subscriber as Subscriber<unknown>);
  }

  get size(): number {
    return this.subscribers.size;
  }
}

export function createPubSub(): PubSub {
  const channels = new Map<string, TopicChannel>();
  const channelFor = (topic: string) => {
    let channel = channels.get(topic);
    if (!channel) {
      channel = new TopicChannel();
      channels.set(topic, channel);
    }
    return channel;
  };

  return {
    publish(topic, payload) {
      channels.get(topic)?.publish(payload);
    },
    subscribe<T>(topic: string): AsyncIterableIterator<T> {
      const channel = channelFor(topic);
      const subscriber: Subscriber<T> = { queue: [], closed: false };
      channel.add(subscriber);

      const iterator: AsyncIterableIterator<T> = {
        next() {
          if (subscriber.queue.length > 0) {
            return Promise.resolve({ value: subscriber.queue.shift() as T, done: false });
          }
          if (subscriber.closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<T>>((resolve) => {
            subscriber.waiting = resolve;
          });
        },
        return() {
          subscriber.closed = true;
          channel.remove(subscriber);
          if (subscriber.waiting) {
            const resolve = subscriber.waiting;
            subscriber.waiting = undefined;
            resolve({ value: undefined, done: true });
          }
          return Promise.resolve({ value: undefined, done: true });
        },
        [Symbol.asyncIterator]() {
          return iterator;
        },
      };
      return iterator;
    },
  };
}
