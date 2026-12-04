import { OnshapeError } from './errors';

const CDP_PORT = Number(process.env.ONSHAPE_AUTOMATION_CDP_PORT ?? '9222');
const DEVTOOLS_LIST = `http://127.0.0.1:${CDP_PORT}/json/list`;

export interface TabInfo {
  id: string; title: string; url: string; webSocketDebuggerUrl: string;
}
export interface V14Options { method?: string; body?: unknown; timeoutMs?: number }
export interface V14Result { status: number; body: string }
export type Shim = {
  resolveTabId(): Promise<{ id: string; title: string }>;
  evaluate<T = unknown>(expression: string, timeoutMs?: number): Promise<T | undefined>;
  v14<T = unknown>(path: string, opts?: V14Options): Promise<V14Result>;
};

async function listTabs(): Promise<TabInfo[]> {
  let res: Response;
  try {
    res = await fetch(DEVTOOLS_LIST, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new OnshapeError('network', `Cannot reach chromium DevTools on 127.0.0.1:${CDP_PORT} — start the Onshape chromium instance with --remote-debugging-port=${CDP_PORT}`, e,
      'Start the Onshape chromium instance and open a logged-in cad.onshape.com tab.');
  }
  if (!res.ok) throw new OnshapeError('network', `DevTools /json/list returned HTTP ${res.status}`);
  const raw = await res.json() as Array<{ id: string; type: string; title?: string; url?: string; webSocketDebuggerUrl?: string }>;
  return raw.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    .map((t) => ({ id: t.id, title: t.title ?? '', url: t.url ?? '', webSocketDebuggerUrl: t.webSocketDebuggerUrl as string }));
}

async function resolveTab(): Promise<TabInfo> {
  const explicit = process.env.ONSHAPE_AUTOMATION_TAB;
  const tabs = await listTabs();
  if (explicit) {
    const tab = tabs.find((t) => t.id === explicit);
    if (!tab) throw new OnshapeError('network', `ONSHAPE_AUTOMATION_TAB="${explicit}" did not match any page tab in dd-chrome`, undefined,
      'Set ONSHAPE_AUTOMATION_TAB to a tab id from /json/list, or unset it to auto-detect.');
    return tab;
  }
  const page = tabs.find((t) => t.url.includes('cad.onshape.com'));
  if (!page) throw new OnshapeError('network', 'onshape browser tab not found — open a logged-in tab in the dd-chrome browser and retry');
  return page;
}

export async function resolveTabId(): Promise<{ id: string; title: string }> {
  const tab = await resolveTab();
  return { id: tab.id, title: tab.title };
}

async function cdpEvaluate<T>(wsUrl: string, expression: string, timeoutMs: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const timer = setTimeout(() => finish(() => reject(new OnshapeError('timeout', `CDP evaluation timed out after ${timeoutMs}ms`))), timeoutMs);
    function finish(fn: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      fn();
    }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
      let msg: any;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.id !== 1) return;
      finish(() => msg.error
        ? reject(new OnshapeError('network', `CDP error: ${msg.error.message ?? JSON.stringify(msg.error)}`))
        : resolve((msg.result?.result?.value as T | undefined) ?? undefined));
    };
    ws.onerror = () => finish(() => reject(new OnshapeError('network', 'CDP WebSocket connection failed')));
  });
}

/** Run `expression` in the resolved Onshape page and return its value. */
export async function evaluate<T = unknown>(expression: string, timeoutMs = 30_000): Promise<T | undefined> {
  const tab = await resolveTab();
  return cdpEvaluate<T>(tab.webSocketDebuggerUrl, expression, timeoutMs);
}

/** Same-origin v14 fetch executed inside the logged-in tab. */
export async function v14<T = unknown>(path: string, opts: V14Options = {}): Promise<V14Result> {
  const method = opts.method ?? 'GET';
  const expression = `(async () => {
    try {
      const res = await fetch(${JSON.stringify(path)}, {
        method: ${JSON.stringify(method)}, credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        body: ${opts.body !== undefined ? `JSON.stringify(${JSON.stringify(opts.body)})` : 'undefined'},
      });
      return { status: res.status, body: await res.text() };
    } catch (e) {
      return { status: 0, body: String((e && e.message) || e) };
    }
  })()`;
  const result = await evaluate<{ status: number; body: string }>(expression, opts.timeoutMs ?? 30_000);
  const status = result?.status ?? 0;
  const body = result?.body ?? '';
  if (status === 0) throw new OnshapeError('api', `v14 ${method} ${path} failed: ${body || 'in-page fetch did not complete'}`, undefined, 'Check that the dd-chrome tab is logged in to cad.onshape.com.');
  if (status < 200 || status >= 300) throw new OnshapeError('api', `v14 ${method} ${path} returned HTTP ${status}: ${body.slice(0, 300)}`, undefined, 'Check that the dd-chrome tab is logged in to cad.onshape.com.');
  return { status, body };
}

export interface ScreenshotResult { base64: string; width: number; height: number }

/** Send one CDP command to the resolved Onshape tab. */
async function cdpCommand<T = unknown>(wsUrl: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    let id = 1;
    const timer = setTimeout(() => finish(() => reject(new OnshapeError('timeout', `CDP ${method} timed out after ${timeoutMs}ms`))), timeoutMs);
    function finish(fn: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      fn();
    }
    ws.onopen = () => { ws.send(JSON.stringify({ id: id++, method, params })); };
    ws.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
      let msg: any;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.id !== 1) return;
      finish(() => msg.error
        ? reject(new OnshapeError('network', `CDP ${method} error: ${msg.error.message ?? JSON.stringify(msg.error)}`))
        : resolve(msg.result as T));
    };
    ws.onerror = () => finish(() => reject(new OnshapeError('network', 'CDP WebSocket connection failed')));
  });
}

/** Take a PNG screenshot of the viewport via Page.captureScreenshot. Returns base64 + dimensions. */
export async function captureScreenshot(): Promise<ScreenshotResult> {
  const tab = await resolveTab();
  const result = await cdpCommand<{ data?: string }>(tab.webSocketDebuggerUrl, 'Page.captureScreenshot', { format: 'png' }, 30_000);
  const data = result?.data;
  if (!data) throw new OnshapeError('network', 'Page.captureScreenshot returned no image data');
  // Parse PNG IHDR (bytes 16..24) — the CDP response carries no dimensions.
  const buf = Buffer.from(data, 'base64');
  const width = buf.length >= 24 ? buf.readUInt32BE(16) : 0;
  const height = buf.length >= 24 ? buf.readUInt32BE(20) : 0;
  return { base64: data, width, height };
}

/** Click at viewport (x, y) coordinates using raw CDP Input.dispatchMouseEvent. */
export async function clickAt(x: number, y: number, button: 'left' | 'right' = 'left'): Promise<void> {
  const tab = await resolveTab();
  const opts = { x, y, button, clickCount: 1, modifiers: 0 };
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed' }, 15_000);
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased' }, 15_000);
}

/** Drag a rectangle: mouse press at (x1,y1), stepped moves to (x2,y2), release. */
export async function dragMouse(x1: number, y1: number, x2: number, y2: number, steps = 8): Promise<void> {
  const tab = await resolveTab();
  const opts = { button: 'left' as const, clickCount: 1, modifiers: 0 };
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, x: x1, y: y1, type: 'mousePressed' }, 15_000);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', {
      ...opts, x: Math.round(x1 + (x2 - x1) * t), y: Math.round(y1 + (y2 - y1) * t), type: 'mouseMoved',
    }, 15_000);
  }
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, x: x2, y: y2, type: 'mouseReleased' }, 15_000);
}

/** Send a real CDP key down/up (real Input events — reliable for app shortcut handlers). */
export async function pressKey(code: string, key: string, shiftKey = false): Promise<void> {
  const tab = await resolveTab();
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', {
    type: 'keyDown', key, code, shiftKey, windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0,
  }, 15_000);
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, shiftKey, windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0,
  }, 15_000);
}
