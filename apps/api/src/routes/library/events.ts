import { encode } from 'eventsource-encoder';
import { LibraryError } from './errors';

const encoder = new TextEncoder();
const update = encoder.encode(encode({ event: 'update', data: '1' }));
const heartbeat = encoder.encode(': keepalive\n\n');
interface Client {
  id: string | null;
  notify(): void;
  close(): void;
}
const groups = new Map<string, Set<Client>>();
let active = 0;

function clientId(request: Request) {
  const id = request.headers.get('x-folinel-sync-client');
  return id && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
    ? id
    : null;
}

export function notifyLibrary(owner: string, request: Request) {
  const group = groups.get(owner);
  if (!group) return;
  const sender = clientId(request);
  const matches = sender
    ? [...group].filter((client) => client.id === sender)
    : [];
  for (const client of group)
    if (matches.length !== 1 || client !== matches[0]) client.notify();
}

export function closeLibraryEvents() {
  for (const clients of groups.values())
    for (const client of clients) client.close();
}

export function libraryEvents(
  owner: string,
  request: Request,
  verify: () => Promise<boolean>,
) {
  const group = groups.get(owner) ?? new Set<Client>();
  if (group.size >= 16 || active >= 512) throw new LibraryError('SYNC_BUSY');
  const { signal } = request;
  let pending = false;
  let cancelled = false;
  let closed = false;
  let verifying = false;
  let client: Client;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (closed) return;
        closed = true;
        group.delete(client);
        if (!group.size) groups.delete(owner);
        active--;
        clearInterval(timer);
        clearTimeout(lease);
        signal.removeEventListener('abort', close);
        if (!cancelled) controller.close();
      };
      const timer = setInterval(() => {
        if (verifying || closed) return;
        verifying = true;
        void (async () => {
          if (!(await verify())) {
            close();
            return;
          }
          if (closed) return;
          // 每条流最多排队一帧，持续背压的客户端释放名额。
          if ((controller.desiredSize ?? 0) > 0) controller.enqueue(heartbeat);
          else close();
        })()
          .catch(close)
          .finally(() => {
            verifying = false;
          });
      }, 25_000).unref();
      const lease = setTimeout(close, 60 * 60_000).unref();
      client = {
        id: clientId(request),
        close,
        notify() {
          if (closed) return;
          if ((controller.desiredSize ?? 0) > 0) controller.enqueue(update);
          else pending = true;
        },
      };
      group.add(client);
      groups.set(owner, group);
      active++;
      signal.addEventListener('abort', close, { once: true });
      if (signal.aborted) close();
      else client.notify(); // 先订阅再补拉，覆盖首次加载与断线空窗。
    },
    pull(controller) {
      if (pending && !closed) {
        pending = false;
        controller.enqueue(update);
      }
    },
    cancel() {
      cancelled = true;
      client.close();
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
    },
  });
}
