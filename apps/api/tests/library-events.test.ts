import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  closeLibraryEvents,
  libraryEventMetrics,
  libraryEvents,
  notifyLibrary,
} from '../src/routes/library/events';

const request = (id = randomUUID(), signal?: AbortSignal) =>
  new Request('http://localhost/events', {
    headers: { 'x-folinel-sync-client': id },
    ...(signal ? { signal } : {}),
  });
const text = (value?: Uint8Array) => new TextDecoder().decode(value);
function subscribe(
  owner = 'owner',
  id = randomUUID(),
  verify = vi.fn(async () => true),
  signal?: AbortSignal,
) {
  const response = libraryEvents(owner, request(id, signal), verify);
  if (!response.body) throw new Error('没有 SSE');
  return { reader: response.body.getReader(), verify, id };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  closeLibraryEvents();
  vi.useRealTimers();
});

it('同一批心跳限制并发，排队取消后不再复核，其他连接逐一验证', async () => {
  const gate = Promise.withResolvers<boolean>();
  const verify = vi.fn(() => gate.promise);
  const clients = Array.from({ length: 80 }, (_, i) =>
    subscribe(`owner-${i}`, randomUUID(), verify),
  );
  await Promise.all(clients.map(({ reader }) => reader.read()));
  await vi.advanceTimersByTimeAsync(25000);
  expect(verify).toHaveBeenCalledTimes(4);
  await clients.at(-1)?.reader.cancel();
  gate.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(verify).toHaveBeenCalledTimes(79);
  expect(libraryEventMetrics().sseActive).toBe(79);
});

it('只发送 update 和心跳；每 25 秒复核，失效即结束', async () => {
  const client = subscribe();
  expect(libraryEventMetrics()).toMatchObject({
    sseActive: 1,
    sseMaxGlobal: 512,
  });
  expect(text((await client.reader.read()).value)).toBe(
    'event: update\ndata: 1\n\n',
  );
  await vi.advanceTimersByTimeAsync(25_000);
  expect(client.verify).toHaveBeenCalledTimes(1);
  expect(text((await client.reader.read()).value)).toBe(': keepalive\n\n');
  client.verify.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(await client.reader.read()).toMatchObject({ done: true });
  expect(libraryEventMetrics()).toMatchObject({ sseActive: 0 });
  expect(vi.getTimerCount()).toBe(0);
});

it('复核失败、慢连接、取消、abort 和停服幂等回收', async () => {
  const failed = subscribe('failed');
  await failed.reader.read();
  failed.verify.mockRejectedValue(new Error('private'));
  await vi.advanceTimersByTimeAsync(25_000);
  expect(await failed.reader.read()).toMatchObject({ done: true });
  const slow = subscribe('slow');
  await vi.advanceTimersByTimeAsync(25_000);
  expect(text((await slow.reader.read()).value)).toContain('event: update');
  expect(await slow.reader.read()).toMatchObject({ done: true });
  const controller = new AbortController();
  const cancelled = subscribe(
    'owner',
    randomUUID(),
    vi.fn(async () => true),
    controller.signal,
  );
  await cancelled.reader.cancel();
  controller.abort();
  closeLibraryEvents();
  closeLibraryEvents();
  expect(vi.getTimerCount()).toBe(0);
});

it('复核未完成也由一小时租约关闭，晚到结果不会重复释放', async () => {
  let complete!: (value: boolean) => void;
  const verify = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        complete = resolve;
      }),
  );
  const client = subscribe('owner', randomUUID(), verify);
  await client.reader.read();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(await client.reader.read()).toMatchObject({ done: true });
  complete(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('唯一发送标识不回送，重复或缺失标识广播，不跨账号', async () => {
  const id = randomUUID();
  const a = subscribe('owner', id),
    b = subscribe('owner'),
    other = subscribe('other');
  for (const client of [a, b, other]) await client.reader.read();
  notifyLibrary('owner', request(id));
  expect(text((await b.reader.read()).value)).toContain('event: update');
  const duplicate = subscribe('owner', id);
  await duplicate.reader.read();
  notifyLibrary('owner', request(id));
  for (const client of [a, b, duplicate])
    expect(text((await client.reader.read()).value)).toContain('event: update');
  notifyLibrary('owner', new Request('http://localhost/exchange'));
  for (const client of [a, b, duplicate])
    expect(text((await client.reader.read()).value)).toContain('event: update');
  await other.reader.cancel();
  closeLibraryEvents();
  expect(await a.reader.read()).toMatchObject({ done: true });
});

it('每账号 16、全局 512；取消或已 abort 后马上可重建，不泄漏计数', async () => {
  const clients = Array.from({ length: 16 }, () => subscribe());
  expect(() => subscribe()).toThrow();
  await clients[0]?.reader.cancel();
  const replacement = subscribe();
  await replacement.reader.cancel();
  closeLibraryEvents();
  const controller = new AbortController();
  controller.abort();
  const aborted = subscribe(
    'owner',
    randomUUID(),
    vi.fn(async () => true),
    controller.signal,
  );
  expect(await aborted.reader.read()).toMatchObject({ done: true });
  const global = Array.from({ length: 512 }, (_, index) =>
    subscribe(`account-${index}`),
  );
  expect(() => subscribe('another')).toThrow();
  await global[0]?.reader.cancel();
  const recovered = subscribe('another');
  await recovered.reader.cancel();
  closeLibraryEvents();
  expect(vi.getTimerCount()).toBe(0);
});
