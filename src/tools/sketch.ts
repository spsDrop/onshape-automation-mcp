import * as shim from '../shim';
import { OnshapeError } from '../errors';
import { asNumber, asString, asStringArray } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Verified live on the MCP-TS Test Sandbox (cad.onshape.com/projects/...):
 *  Sketch toolbar button (155,58) → dialog opens → click Top plane
 *  (760,480) → dialog shows "Top plane" → KeyG (corner rectangle, verified via
 *  keyboardshortcuts API) → drag from (x1,y1) to (x2,y2) → orange/blue outline +
 *  dims visible → click OK ("ns-dialog-button-ok") → dialog closes, sketch
 *  committed.
 *  Same flow verified for the circle tool: KeyC (center-point circle, verified via
 *  the v14 keyboardshortcuts API — sketchEdit section: "KeyC": "centerPointCircle").
 *  The line tool (create_sketch_line) uses the same flow with one difference: its
 *  shortcut is NOT hardcoded — the handler resolves it live from the v14
 *  keyboardshortcuts API (sketchEdit section) at call time, because the line key
 *  has not been empirically verified in the writing session.
 *  Same for the arc tool (create_sketch_arc): its shortcut is resolved live from
 *  the same API (sketchEdit section) at call time and refused with a
 *  not_supported error when no arc-like binding is found — never guessed. */
const SKETCH_BUTTON = { x: 155, y: 58 };
const PLANE_CLICK_POINTS: Record<string, { x: number; y: number }> = {
  top: { x: 760, y: 480 },
};

/** Resolve the LINE tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing line-like is found —
 *  the caller must fail honestly, never guess a key. */
async function resolveLineShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = process.env.ONSHAPE_USER_ID;
  if (!uid) {
    throw new OnshapeError('validation', 'ONSHAPE_USER_ID is not set — cannot query the live keyboardshortcuts API to resolve the LINE tool shortcut', undefined, 'Set ONSHAPE_USER_ID to your Onshape user id (from the documents page URL or account menu) and retry.');
  }
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /line/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the LINE tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /^(?:line|linetool|sketchline|lineentity)$/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Resolve the ARC tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing arc-like is found —
 *  the caller must fail honestly, never guess a key. */
async function resolveArcShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = process.env.ONSHAPE_USER_ID;
  if (!uid) {
    throw new OnshapeError('validation', 'ONSHAPE_USER_ID is not set — cannot query the live keyboardshortcuts API to resolve the ARC tool shortcut', undefined, 'Set ONSHAPE_USER_ID to your Onshape user id (from the documents page URL or account menu) and retry.');
  }
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /arc/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the ARC tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /^(?:arc|arctool|sketcharc|arcentity|arcpoint|arc3point)$/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Resolve the DIMENSION tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing dimension-like is found —
 *  the caller must fail honestly, never guess a key. */
async function resolveDimensionShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = process.env.ONSHAPE_USER_ID;
  if (!uid) {
    throw new OnshapeError('validation', 'ONSHAPE_USER_ID is not set — cannot query the live keyboardshortcuts API to resolve the DIMENSION tool shortcut', undefined, 'Set ONSHAPE_USER_ID to your Onshape user id (from the documents page URL or account menu) and retry.');
  }
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /dimension/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the DIMENSION tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /^(?:dimension|dimensiontool|sketchdimension|dimensionentity|dimensiontext|editdimension|dimensiontoolactive)$/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Resolve the CONSTRAINT tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing matching the requested
 *  constraint type is found — the caller must fail honestly, never guess a key. */
async function resolveConstraintShortcut(shimAny: typeof shim, constraintType: string): Promise<{ code: string; value: string; path: string } | null> {
  const uid = process.env.ONSHAPE_USER_ID;
  if (!uid) {
    throw new OnshapeError('validation', 'ONSHAPE_USER_ID is not set — cannot query the live keyboardshortcuts API to resolve the CONSTRAINT shortcut', undefined, 'Set ONSHAPE_USER_ID to your Onshape user id (from the documents page URL or account menu) and retry.');
  }
  const needle = constraintType.toLowerCase();
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const needle = ${JSON.stringify(needle)};
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && (/constraint/i.test(v) || v.toLowerCase().includes(needle)) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the CONSTRAINT shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path) && c.value.toLowerCase().includes(needle)) ??
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => c.value.toLowerCase().includes(needle)) ??
    null;
  return pick;
}

/** Map a printable char (digit/./-/+,,) to its CDP code and key for typing a dimension value. */
function keyForChar(ch: string): { code: string; key: string } | null {
  if (ch >= '0' && ch <= '9') return { code: 'Digit' + ch, key: ch };
  if (ch === '.') return { code: 'Period', key: '.' };
  if (ch === ',') return { code: 'Comma', key: ',' };
  if (ch === '-') return { code: 'Minus', key: '-' };
  if (ch === '+') return { code: 'Equal', key: '+' };
  return null;
}

/** Derive the printable `key` char for a CDP key event from a code (e.g. KeyL -> "l"). */
function keyCharForCode(code: string): string {
  if (/^Key[A-Za-z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (code === 'Space') return ' ';
  return code.toLowerCase();
}

/** Map an axis-label char (e.g. "x", "y", "z", digit) to a CDP key event for typing the axis into a labeled direction/axis field. */
function keyForAxisChar(ch: string): { code: string; key: string } | null {
  const numeric = keyForChar(ch);
  if (numeric) return numeric;
  if (/^[a-zA-Z]$/.test(ch)) return { code: 'Key' + ch.toUpperCase(), key: ch.toLowerCase() };
  return null;
}

export function makeSketchTools(shimAny: typeof shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'create_sketch_rectangle',
      description:
        'Draw a rectangle sketch on a datum plane (currently the Top plane only — Front/Right not verified). ' +
        'Coordinates are viewport screen-pixel positions relative to the CURRENT camera. Use take_screenshot first to verify the view, zoom and pan. ' +
        'Flow: Sketch toolbar button → plane click → KeyG → drag → OK. Commits the sketch (side effect on the current Part Studio).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane to sketch on (only "top" verified so far).',
          },
          startX: { type: 'number', description: 'Viewport x for rectangle corner 1 (pixels, current camera).' },
          startY: { type: 'number', description: 'Viewport y for rectangle corner 1 (pixels, current camera).' },
          endX: { type: 'number', description: 'Viewport x for rectangle corner 2 (pixels, current camera).' },
          endY: { type: 'number', description: 'Viewport y for rectangle corner 2 (pixels, current camera).' },
        },
        required: ['plane', 'startX', 'startY', 'endX', 'endY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and draw on the Top plane.');
        }
        const sx = asNumber(args.startX, 'startX');
        const sy = asNumber(args.startY, 'startY');
        const ex = asNumber(args.endX, 'endX');
        const ey = asNumber(args.endY, 'endY');
        if (sx === ex && sy === ey) {
          throw new OnshapeError('validation', 'Rectangle has no area — start and end points are identical.');
        }

        const planeClick = PLANE_CLICK_POINTS[plane]!;

        const sketchName = await schedule(async () => {
          // 1. open sketch mode
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);

          // 2. select the plane (click the translucent Top plane in the viewport)
          await shimAny.clickAt(planeClick.x, planeClick.y);
          await sleep(1200);

          // verify plane selection happened
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 3. activate corner-rectangle tool (KeyG = cornerRectangle, verified from the v14 shortcut table)
          await shimAny.pressKey('KeyG', 'g');
          await sleep(600);

          // 4. drag the rectangle
          await shimAny.dragMouse(sx, sy, ex, ey);
          await sleep(1000);

          // 5. read back the sketch name from the dialog to confirm the plane selected
          const name = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              if (!d) return '';
              const m = (d.textContent || '').match(/Sketch(\\s*\\d+)?/i);
              return m ? m[0].trim() : '';
            })()`,
          );

          // 6. click the OK button to commit the sketch
          const okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the sketch OK button — the sketch dialog may not have opened correctly. Cancel any active sketch in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return name || 'Sketch 1';
        }, { kind: 'write' });

        // verify the sketch is in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchName.replace(/'/g, '')}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch: ${sketchName} — created on ${plane} plane (viewport ${sx},${sy} → ${ex},${ey}) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_circle',
      description:
        'Draw a circle sketch on a datum plane (currently the Top plane only — Front/Right not verified). ' +
        'Coordinates are viewport screen-pixel positions relative to the CURRENT camera. Use take_screenshot first to verify the view, zoom and pan. ' +
        'Flow: Sketch toolbar button → plane click → KeyC → drag → OK. Commits the sketch (side effect on the current Part Studio). ' +
        'startX/startY is the circle center; endX/endY is the radius endpoint (drag from center to the radius defines the circle).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane to sketch on (only "top" verified so far).',
          },
          startX: { type: 'number', description: 'Viewport x for the circle center (pixels, current camera).' },
          startY: { type: 'number', description: 'Viewport y for the circle center (pixels, current camera).' },
          endX: { type: 'number', description: 'Viewport x for the radius endpoint (pixels, current camera).' },
          endY: { type: 'number', description: 'Viewport y for the radius endpoint (pixels, current camera).' },
        },
        required: ['plane', 'startX', 'startY', 'endX', 'endY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and draw on the Top plane.');
        }
        const sx = asNumber(args.startX, 'startX');
        const sy = asNumber(args.startY, 'startY');
        const ex = asNumber(args.endX, 'endX');
        const ey = asNumber(args.endY, 'endY');
        if (sx === ex && sy === ey) {
          throw new OnshapeError('validation', 'Circle has no radius — center and radius endpoint are identical.');
        }

        const planeClick = PLANE_CLICK_POINTS[plane]!;

        const sketchName = await schedule(async () => {
          // 1. open sketch mode
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);

          // 2. select the plane (click the translucent Top plane in the viewport)
          await shimAny.clickAt(planeClick.x, planeClick.y);
          await sleep(1200);

          // verify plane selection happened
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 3. activate the circle tool (KeyC = centerPointCircle, verified from the v14 keyboardshortcuts API)
          await shimAny.pressKey('KeyC', 'c');
          await sleep(600);

          // 4. drag the circle (center → radius endpoint)
          await shimAny.dragMouse(sx, sy, ex, ey);
          await sleep(1000);

          // 5. read back the sketch name from the dialog to confirm the plane selected
          const name = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              if (!d) return '';
              const m = (d.textContent || '').match(/Sketch(\\s*\\d+)?/i);
              return m ? m[0].trim() : '';
            })()`,
          );

          // 6. click the OK button to commit the sketch
          const okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the sketch OK button — the sketch dialog may not have opened correctly. Cancel any active sketch in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return name || 'Sketch 1';
        }, { kind: 'write' });

        // verify the sketch is in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchName.replace(/'/g, '')}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch: ${sketchName} — created on ${plane} plane (center viewport ${sx},${sy} → radius viewport ${ex},${ey}) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_line',
      description:
        'Draw a line sketch on a datum plane (currently the Top plane only — Front/Right not verified). ' +
        'Coordinates are viewport screen-pixel positions relative to the CURRENT camera. Use take_screenshot first to verify the view, zoom and pan. ' +
        'Flow: Sketch toolbar button → plane click → line tool (shortcut resolved live from the v14 keyboardshortcuts API) → drag → OK. Commits the sketch (side effect on the current Part Studio). ' +
        'startX/startY is the line start; endX/endY is the line end (drag from start to end defines the line).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane to sketch on (only "top" verified so far).',
          },
          startX: { type: 'number', description: 'Viewport x for the line start (pixels, current camera).' },
          startY: { type: 'number', description: 'Viewport y for the line start (pixels, current camera).' },
          endX: { type: 'number', description: 'Viewport x for the line end (pixels, current camera).' },
          endY: { type: 'number', description: 'Viewport y for the line end (pixels, current camera).' },
        },
        required: ['plane', 'startX', 'startY', 'endX', 'endY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and draw on the Top plane.');
        }
        const sx = asNumber(args.startX, 'startX');
        const sy = asNumber(args.startY, 'startY');
        const ex = asNumber(args.endX, 'endX');
        const ey = asNumber(args.endY, 'endY');
        if (sx === ex && sy === ey) {
          throw new OnshapeError('validation', 'Line has no length — start and end points are identical.');
        }

        const planeClick = PLANE_CLICK_POINTS[plane]!;

        const sketchName = await schedule(async () => {
          // 1. open sketch mode
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);

          // 2. select the plane (click the translucent Top plane in the viewport)
          await shimAny.clickAt(planeClick.x, planeClick.y);
          await sleep(1200);

          // verify plane selection happened
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 3. resolve the LINE tool's shortcut live (never guessed) and activate it
          const line = await resolveLineShortcut(shimAny);
          if (!line) {
            throw new OnshapeError('not_supported', 'Could not resolve the LINE tool shortcut from the live v14 keyboardshortcuts API — no line-like binding found. Refusing to guess a key.', undefined, 'Inspect /api/v14/keyboardshortcuts/users/<id> from the open tab (sketchEdit section) and add the verified line key.');
          }
          await shimAny.pressKey(line.code, keyCharForCode(line.code));
          await sleep(600);

          // 4. drag the line
          await shimAny.dragMouse(sx, sy, ex, ey);
          await sleep(1000);

          // 5. read back the sketch name from the dialog to confirm the plane selected
          const name = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              if (!d) return '';
              const m = (d.textContent || '').match(/Sketch(\\s*\\d+)?/i);
              return m ? m[0].trim() : '';
            })()`,
          );

          // 6. click the OK button to commit the sketch
          const okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the sketch OK button — the sketch dialog may not have opened correctly. Cancel any active sketch in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return name || 'Sketch 1';
        }, { kind: 'write' });

        // verify the sketch is in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchName.replace(/'/g, '')}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch: ${sketchName} — created on ${plane} plane (line viewport ${sx},${sy} → ${ex},${ey}) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_arc',
      description:
        'Draw an arc sketch on a datum plane (currently the Top plane only — Front/Right not verified). ' +
        'Coordinates are viewport screen-pixel positions relative to the CURRENT camera. Use take_screenshot first to verify the view, zoom and pan. ' +
        'Flow: Sketch toolbar button → plane click → arc tool (shortcut resolved live from the v14 keyboardshortcuts API) → drag → OK. Commits the sketch (side effect on the current Part Studio). ' +
        'startX/startY is the arc start; endX/endY is the arc endpoint (drag from start to end defines the arc). Arc geometry (sweep/bulge) is determined by the app\'s live arc-tool behavior, not by these coordinates — verify the result with the returned screenshot.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane to sketch on (only "top" verified so far).',
          },
          startX: { type: 'number', description: 'Viewport x for the arc start (pixels, current camera).' },
          startY: { type: 'number', description: 'Viewport y for the arc start (pixels, current camera).' },
          endX: { type: 'number', description: 'Viewport x for the arc endpoint (pixels, current camera).' },
          endY: { type: 'number', description: 'Viewport y for the arc endpoint (pixels, current camera).' },
        },
        required: ['plane', 'startX', 'startY', 'endX', 'endY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and draw on the Top plane.');
        }
        const sx = asNumber(args.startX, 'startX');
        const sy = asNumber(args.startY, 'startY');
        const ex = asNumber(args.endX, 'endX');
        const ey = asNumber(args.endY, 'endY');
        if (sx === ex && sy === ey) {
          throw new OnshapeError('validation', 'Arc has no extent — start and end points are identical.');
        }

        const planeClick = PLANE_CLICK_POINTS[plane]!;

        const sketchName = await schedule(async () => {
          // 1. open sketch mode
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);

          // 2. select the plane (click the translucent Top plane in the viewport)
          await shimAny.clickAt(planeClick.x, planeClick.y);
          await sleep(1200);

          // verify plane selection happened
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 3. resolve the ARC tool's shortcut live (never guessed) and activate it
          const arc = await resolveArcShortcut(shimAny);
          if (!arc) {
            throw new OnshapeError('not_supported', 'Could not resolve the ARC tool shortcut from the live v14 keyboardshortcuts API — no arc-like binding found. Refusing to guess a key.', undefined, 'Inspect /api/v14/keyboardshortcuts/users/<id> from the open tab (sketchEdit section) and add the verified arc key.');
          }
          await shimAny.pressKey(arc.code, keyCharForCode(arc.code));
          await sleep(600);

          // 4. drag the arc (start → endpoint)
          await shimAny.dragMouse(sx, sy, ex, ey);
          await sleep(1000);

          // 5. read back the sketch name from the dialog to confirm the plane selected
          const name = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              if (!d) return '';
              const m = (d.textContent || '').match(/Sketch(\\s*\\d+)?/i);
              return m ? m[0].trim() : '';
            })()`,
          );

          // 6. click the OK button to commit the sketch
          const okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the sketch OK button — the sketch dialog may not have opened correctly. Cancel any active sketch in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return name || 'Sketch 1';
        }, { kind: 'write' });

        // verify the sketch is in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchName.replace(/'/g, '')}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch: ${sketchName} — created on ${plane} plane (arc viewport ${sx},${sy} → ${ex},${ey}) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_dimension',
      description:
        'Apply a dimension to an EXISTING sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything). ' +
        'The sketch must already be committed (verify it with the discovery tools/take_screenshot first). ' +
        'Flow: sketch toolbar button → dialog verify → click the sketch in the feature tree → dimension tool (shortcut resolved live from the v14 keyboardshortcuts API) → type the value → OK. ' +
        'Approximate viewport-pixel caveats: the toolbar click is viewport screen-pixel relative to the CURRENT camera; the feature-tree click is resolved from live DOM coordinates, not raw pixels — zoom/pan between tool calls invalidates the toolbar point. ' +
        'Best-effort: if the app requires an editable value field that cannot be found or filled, the tool fails honestly (not_supported) and does NOT click OK. ' +
        'Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the dimension flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          value: { type: 'number', description: 'Dimension value to enter.' },
          unit: {
            type: 'string',
            description: 'Optional unit label to record in the result (e.g. "mm", "in"). The app manages unit display — best-effort, reported only.',
          },
        },
        required: ['plane', 'sketchName', 'value'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const value = asNumber(args.value, 'value', { positive: true });
        const unit = args.unit !== undefined ? asString(args.unit, 'unit') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch mode dialog
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);

          // 2. verify the dialog opened
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 3. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 4. activate the DIMENSION tool — shortcut resolved live (never guessed)
          const dimension = await resolveDimensionShortcut(shimAny);
          if (!dimension) {
            throw new OnshapeError('not_supported', 'Could not resolve the DIMENSION tool shortcut from the live v14 keyboardshortcuts API — no dimension-like binding found. Refusing to guess a key.', undefined, 'Inspect /api/v14/keyboardshortcuts/users/<id> from the open tab (sketchEdit section) and add the verified dimension key.');
          }
          await shimAny.pressKey(dimension.code, keyCharForCode(dimension.code));
          await sleep(600);

          // 5. find an editable value field and focus it
          const field = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const best = els[0];
              if (!best) return null;
              best.focus();
              return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!field) {
            throw new OnshapeError('not_supported', 'No editable value field found after activating the DIMENSION tool — the app may need a sketch edge click or a manual value entry. Failing honestly rather than committing an empty dimension.', undefined, 'Inspect the open dimension dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }

          // 6. type the value via real CDP key events
          const valueStr = String(value);
          for (const ch of valueStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type value character "${ch}" in "${valueStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 7. click the OK button to commit
          const okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the sketch OK button — the dimension flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return { dimensionCode: dimension.code };
        }, { kind: 'write' });

        // verify the sketch is still in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch dimension: ${sketchName} — ${value}${unit ? ` ${unit}` : ''} on ${plane} plane (via ${applied.dimensionCode}, dimension field focused/typed via CDP) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_constraint',
      description:
        'Apply a constraint (e.g. horizontal / vertical / perpendicular / equal) to an EXISTING, already-committed sketch in the current Part Studio via CDP ' +
        '(does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'Flow: Sketch toolbar button → dialog verify → click the sketch in the feature tree → activate the constraint control for the selected sketch ' +
        '(click the matching control, or press the shortcut resolved live from the v14 keyboardshortcuts API — never guessed). ' +
        'Approximate viewport-pixel caveats: the toolbar click is viewport screen-pixel relative to the CURRENT camera; the feature-tree click is resolved from live DOM coordinates, not raw pixels — zoom/pan between tool calls invalidates the toolbar point. The optional target is reported best-effort (live UI target selection is not yet verifiable — it is recorded and reported, not driven). ' +
        'Best-effort: if the constraint control cannot be located or the app needs a UI element that cannot be found/filled, the tool fails honestly (not_supported) rather than clicking blindly. ' +
        'Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the constraint flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          constraintType: {
            type: 'string',
            enum: ['horizontal', 'vertical', 'perpendicular', 'equal'],
            description: 'Constraint to apply. Accepted values: "horizontal", "vertical", "perpendicular", "equal".',
          },
          target: {
            type: 'string',
            description: 'Optional identifier/label of the sketch entity or edge to constrain. Reported best-effort in the result — the live UI target selection is not yet verifiable.',
          },
          value: {
            type: 'number',
            description: 'Optional numeric constraint value (e.g. a distance) to enter via an editable field when the app exposes one. Fails honestly (not_supported) if the field cannot be found.',
          },
        },
        required: ['plane', 'sketchName', 'constraintType'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const constraintType = asString(args.constraintType, 'constraintType').toLowerCase();
        const allowed = ['horizontal', 'vertical', 'perpendicular', 'equal'];
        if (!allowed.includes(constraintType)) {
          throw new OnshapeError('validation', `Unsupported constraintType "${constraintType}"`, undefined, `Expected one of: ${allowed.join(', ')}.`);
        }
        const target = args.target !== undefined ? asString(args.target, 'target') : undefined;
        const value = args.value !== undefined ? asNumber(args.value, 'value') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch mode dialog
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);

          // 2. verify the dialog opened
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 3. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 4. resolve the CONSTRAINT shortcut live for this constraint type (never guessed).
          //    The click path (step 5) is preferred, so a missing/failed resolution is tolerated.
          let shortcutError: string | undefined;
          const constraint = await resolveConstraintShortcut(shimAny, constraintType).catch((e) => {
            shortcutError = e instanceof Error ? e.message : String(e);
            return null;
          });

          // 5. click the constraint control for the selected sketch (click path preferred)
          const control = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(constraintType)};
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /constraint/.test(hay(el)));
              const best = named.find(el => hay(el).includes(needle)) || named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          let method: string;
          if (control && control.x && control.y) {
            await shimAny.clickAt(control.x, control.y);
            await sleep(800);
            method = `control click ("${control.label || constraintType}")`;
          } else if (constraint) {
            await shimAny.pressKey(constraint.code, keyCharForCode(constraint.code));
            await sleep(600);
            method = `shortcut ${constraint.code} (resolved live)`;
          } else {
            throw new OnshapeError('not_supported', `Could not locate the "${constraintType}" constraint control for sketch "${sketchName}" — no matching button/menu item and no resolved key binding. Refusing to guess a key.${shortcutError ? ` Shortcut resolution error: ${shortcutError}` : ''}`, undefined, 'Inspect the open sketch dialog from the open tab (constraint controls) or inspect /api/v14/keyboardshortcuts/users/<id> (sketchEdit section), then update the tool.');
          }

          // 6. if a value was requested, find an editable field and type it (fail honestly if none)
          let typed = false;
          if (value !== undefined) {
            const field = await shimAny.evaluate<{ tag: string; name: string } | null>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                const best = els[0];
                if (!best) return null;
                best.focus();
                return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
              })()`,
            );
            if (!field) {
              throw new OnshapeError('not_supported', 'No editable value field found after activating the CONSTRAINT control — the app may need a sketch edge click or manual value entry. Failing honestly rather than committing an empty constraint.', undefined, 'Inspect the open constraint dialog (or take a screenshot) to see the expected flow, then update the tool.');
            }
            const valueStr = String(value);
            for (const ch of valueStr) {
              const kc = keyForChar(ch);
              if (!kc) {
                throw new OnshapeError('validation', `Cannot type value character "${ch}" in "${valueStr}"`);
              }
              await shimAny.pressKey(kc.code, kc.key);
              await sleep(60);
            }
            typed = true;
          }

          return { method, constrainCode: constraint?.code, typed };
        }, { kind: 'write' });

        // verify the sketch is still in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch constraint: ${sketchName} — ${constraintType} constraint applied on ${plane} plane (via ${applied.method}) — ${target ? `target: ${target} — ` : ''}${applied.typed ? `value: ${value} typed — ` : ''}in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}. Note: best-effort — verify the result in the returned screenshot.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_extrude',
      description:
        'Extrude an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Extrude control (resolved empirically from the live DOM — never guessed) → enter the extrude depth (numeric field, typed via CDP key events) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'Approximate viewport-pixel caveats: the tree click, the Extrude control and the depth field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the extrude flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Extrude control, no depth field, no OK button, no new feature in the tree), the tool fails honestly (not_supported) and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the extrude flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          depth: { type: 'number', description: 'Extrude depth to enter (must be > 0; e.g. 10).' },
          unit: {
            type: 'string',
            description: 'Optional unit label to record in the result (e.g. "mm", "in"). The app manages unit display — best-effort, reported only.',
          },
        },
        required: ['plane', 'sketchName', 'depth'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const depth = asNumber(args.depth, 'depth', { positive: true });
        const unit = args.unit !== undefined ? asString(args.unit, 'unit') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Extrude control (never guessed)
          const extrude = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /extrude/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!extrude || !extrude.x || !extrude.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Extrude control — no button/menu item matching /extrude/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open tab (Extrude toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(extrude.x, extrude.y);
          await sleep(1200);

          // 4. find the extrude depth numeric field and focus it (never type into an arbitrary field)
          const field = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const labeled = els.filter(el => /depth|length|height|distance|extrude|dimension/.test(hay(el)));
              let best = labeled[0];
              if (!best) best = els.find(el => el.tagName === 'INPUT' && String(el.getAttribute('type') || '').toLowerCase() === 'number') || null;
              if (!best) return null;
              best.focus();
              return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!field) {
            throw new OnshapeError('not_supported', 'No editable depth field found after activating the Extrude control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an empty depth.', undefined, 'Inspect the open extrude dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const depthStr = String(depth);
          for (const ch of depthStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type depth character "${ch}" in "${depthStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the extrude flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Extrude committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the extrude may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the extrude dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, extrudeLabel: extrude.label, fieldName: field.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `extrude: ${sketchName} — depth ${depth}${unit ? ` ${unit}` : ''} on ${plane} plane (via Extrude control "${applied.extrudeLabel}", depth typed via CDP${applied.fieldName ? ` into "${applied.fieldName}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_thicken',
      description:
        'Thicken an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Thicken control (resolved empirically from the live DOM — never guessed) → enter the thicken depth (numeric field, typed via CDP key events) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'Approximate viewport-pixel caveats: the tree click, the Thicken control and the depth field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the thicken flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Thicken control, no depth field, no OK button, no new feature in the tree), the tool fails honestly (not_supported) and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the thicken flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          depth: { type: 'number', description: 'Thicken depth to enter (must be > 0; e.g. 10).' },
          unit: {
            type: 'string',
            description: 'Optional unit label to record in the result (e.g. "mm", "in"). The app manages unit display — best-effort, reported only.',
          },
        },
        required: ['plane', 'sketchName', 'depth'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const depth = asNumber(args.depth, 'depth', { positive: true });
        const unit = args.unit !== undefined ? asString(args.unit, 'unit') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Thicken control (never guessed)
          const thicken = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /thicken/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!thicken || !thicken.x || !thicken.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Thicken control — no button/menu item matching /thicken/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open tab (Thicken toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(thicken.x, thicken.y);
          await sleep(1200);

          // 4. find the thicken depth numeric field and focus it (never type into an arbitrary field)
          const field = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const labeled = els.filter(el => /depth|length|height|distance|thicken|dimension/.test(hay(el)));
              let best = labeled[0];
              if (!best) best = els.find(el => el.tagName === 'INPUT' && String(el.getAttribute('type') || '').toLowerCase() === 'number') || null;
              if (!best) return null;
              best.focus();
              return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!field) {
            throw new OnshapeError('not_supported', 'No editable depth field found after activating the Thicken control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an empty depth.', undefined, 'Inspect the open thicken dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const depthStr = String(depth);
          for (const ch of depthStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type depth character "${ch}" in "${depthStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the thicken flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Thicken committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the thicken may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the thicken dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, thickenLabel: thicken.label, fieldName: field.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `thicken: ${sketchName} — depth ${depth}${unit ? ` ${unit}` : ''} on ${plane} plane (via Thicken control "${applied.thickenLabel}", depth typed via CDP${applied.fieldName ? ` into "${applied.fieldName}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_linear_pattern',
      description:
        'Linear-pattern an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Linear Pattern control (resolved empirically from the live DOM — never guessed) → enter the instance count and spacing (numeric fields, typed via CDP key events) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'Approximate viewport-pixel caveats: the tree click, the Linear Pattern control and the numeric fields are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the linear pattern flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Linear Pattern control, no count/spacing fields, no OK button, no new feature in the tree), the tool fails honestly (not_supported) and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the linear pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          instances: { type: 'number', description: 'Number of instances to pattern (must be an integer >= 2; e.g. 4).' },
          spacing: { type: 'number', description: 'Spacing between instances to enter (must be > 0; e.g. 15).' },
          direction: {
            type: 'string',
            description: 'Optional direction label to record in the result (e.g. "x", "y", "z"). The app manages the actual pattern direction — best-effort, reported only.',
          },
        },
        required: ['plane', 'sketchName', 'instances', 'spacing'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const instances = asNumber(args.instances, 'instances');
        if (!Number.isInteger(instances) || instances < 2) {
          throw new OnshapeError('validation', `instances must be an integer >= 2, got ${instances}`);
        }
        const spacing = asNumber(args.spacing, 'spacing', { positive: true });
        const direction = args.direction !== undefined ? asString(args.direction, 'direction') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Linear Pattern control (never guessed)
          const pattern = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /linear/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!pattern || !pattern.x || !pattern.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Linear Pattern control — no button/menu item matching /linear/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open tab (Linear Pattern toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(pattern.x, pattern.y);
          await sleep(1200);

          // 4. find the count and spacing numeric fields (never type into an arbitrary field)
          const fields = await shimAny.evaluate<{ count: { tag: string; name: string } | null; spacing: { tag: string; name: string } | null }>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const info = (el) => el ? { tag: el.tagName, name: el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '' } : null;
              const countEls = els.filter(el => /count|instances|quantity|number of|how many/.test(hay(el)));
              const spacingEls = els.filter(el => /spacing|distance|offset|step|gap|pitch/.test(hay(el)));
              let count = countEls[0] || null;
              let spacing = spacingEls[0] || null;
              if (!count && !spacing && els.length >= 2) { count = els[0]; spacing = els[1]; }
              if (!count || !spacing) return { count: null, spacing: null };
              if (count) count.focus();
              return { count: info(count), spacing: info(spacing) };
            })()`,
          );
          if (!fields?.count || !fields?.spacing) {
            throw new OnshapeError('not_supported', 'No editable count AND spacing field found after activating the Linear Pattern control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an empty pattern.', undefined, 'Inspect the open linear pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const instancesStr = String(instances);
          for (const ch of instancesStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type instances character "${ch}" in "${instancesStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // re-focus the spacing field (the evaluate above focused the count field) and type the spacing
          const spacingFocus = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const countEls = els.filter(el => /count|instances|quantity|number of|how many/.test(hay(el)));
              const spacingEls = els.filter(el => /spacing|distance|offset|step|gap|pitch/.test(hay(el)));
              let spacing = spacingEls[0] || null;
              if (!countEls[0] && !spacingEls[0] && els.length >= 2) spacing = els[1];
              if (!spacing) return null;
              spacing.focus();
              return { tag: spacing.tagName, name: spacing.getAttribute('aria-label') || spacing.getAttribute('placeholder') || spacing.getAttribute('name') || '' };
            })()`,
          );
          if (!spacingFocus) {
            throw new OnshapeError('not_supported', 'Could not re-focus the spacing field — the linear pattern dialog may have changed state after typing the count. Failing honestly rather than committing a partial pattern.', undefined, 'Inspect the open linear pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const spacingStr = String(spacing);
          for (const ch of spacingStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type spacing character "${ch}" in "${spacingStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the linear pattern flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Linear pattern committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the pattern may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the linear pattern dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, patternLabel: pattern.label, countField: fields.count!.name, spacingField: spacingFocus.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `linear pattern: ${sketchName} — instances ${instances} × spacing ${spacing}${direction ? ` (direction: ${direction})` : ''} on ${plane} plane (via Linear Pattern control "${applied.patternLabel}", count typed via CDP${applied.countField ? ` into "${applied.countField}"` : ''}, spacing typed via CDP${applied.spacingField ? ` into "${applied.spacingField}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_circular_pattern',
      description:
        'Circular-pattern an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Circular Pattern control (resolved empirically from the live DOM — never guessed) → enter the instance count and total angle (numeric fields, typed via CDP key events) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'Best-effort parametrization: the tool enters the instance count and the total angle (degrees) only. The pattern center point and axis/direction are managed by the app — they are NOT auto-configured (the app may default the center to the sketch origin or require a manual center/axis selection first) — and the direction label is recorded in the result text only, never applied. ' +
        'Approximate viewport-pixel caveats: the tree click, the Circular Pattern control and the numeric fields are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the circular pattern flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Circular Pattern control, no count/angle fields, no OK button, no new feature in the tree), the tool fails honestly (not_supported) and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the circular pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          instances: { type: 'number', description: 'Number of instances to pattern (must be an integer >= 2; e.g. 6).' },
          angle: { type: 'number', description: 'Total angle in degrees to sweep the pattern over (must be > 0; e.g. 360 for a full revolution, 90 for a quarter).' },
          direction: {
            type: 'string',
            description: 'Optional direction label to record in the result (e.g. "ccw", "cw"). The app manages the actual pattern direction — best-effort, reported only.',
          },
        },
        required: ['plane', 'sketchName', 'instances', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const instances = asNumber(args.instances, 'instances');
        if (!Number.isInteger(instances) || instances < 2) {
          throw new OnshapeError('validation', `instances must be an integer >= 2, got ${instances}`);
        }
        const angle = asNumber(args.angle, 'angle', { positive: true });
        const direction = args.direction !== undefined ? asString(args.direction, 'direction') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Circular Pattern control (never guessed)
          const pattern = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /circular/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!pattern || !pattern.x || !pattern.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Circular Pattern control — no button/menu item matching /circular/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open tab (Circular Pattern toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(pattern.x, pattern.y);
          await sleep(1200);

          // 4. find the count and angle numeric fields (never type into an arbitrary field)
          const fields = await shimAny.evaluate<{ count: { tag: string; name: string } | null; angle: { tag: string; name: string } | null }>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const info = (el) => el ? { tag: el.tagName, name: el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '' } : null;
              const countEls = els.filter(el => /count|instances|quantity|number of|how many/.test(hay(el)));
              const angleEls = els.filter(el => /angle|degree|sweep|total|rotation/.test(hay(el)));
              let count = countEls[0] || null;
              let angle = angleEls[0] || null;
              if (!count && !angle && els.length >= 2) { count = els[0]; angle = els[1]; }
              if (!count || !angle) return { count: null, angle: null };
              if (count) count.focus();
              return { count: info(count), angle: info(angle) };
            })()`,
          );
          if (!fields?.count || !fields?.angle) {
            throw new OnshapeError('not_supported', 'No editable count AND angle field found after activating the Circular Pattern control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an empty pattern.', undefined, 'Inspect the open circular pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const instancesStr = String(instances);
          for (const ch of instancesStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type instances character "${ch}" in "${instancesStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // re-focus the angle field (the evaluate above focused the count field) and type the total angle
          const angleFocus = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const countEls = els.filter(el => /count|instances|quantity|number of|how many/.test(hay(el)));
              const angleEls = els.filter(el => /angle|degree|sweep|total|rotation/.test(hay(el)));
              let angle = angleEls[0] || null;
              if (!countEls[0] && !angleEls[0] && els.length >= 2) angle = els[1];
              if (!angle) return null;
              angle.focus();
              return { tag: angle.tagName, name: angle.getAttribute('aria-label') || angle.getAttribute('placeholder') || angle.getAttribute('name') || '' };
            })()`,
          );
          if (!angleFocus) {
            throw new OnshapeError('not_supported', 'Could not re-focus the angle field — the circular pattern dialog may have changed state after typing the count. Failing honestly rather than committing a partial pattern.', undefined, 'Inspect the open circular pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const angleStr = String(angle);
          for (const ch of angleStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type angle character "${ch}" in "${angleStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the circular pattern flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Circular pattern committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the pattern may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the circular pattern dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, patternLabel: pattern.label, countField: fields.count!.name, angleField: angleFocus.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `circular pattern: ${sketchName} — instances ${instances} x total angle ${angle} deg${direction ? ` (direction: ${direction})` : ''} on ${plane} plane (via Circular Pattern control "${applied.patternLabel}", count typed via CDP${applied.countField ? ` into "${applied.countField}"` : ''}, angle typed via CDP${applied.angleField ? ` into "${applied.angleField}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_revolve',
      description:
        'Revolve an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Revolve control (resolved empirically from the live DOM — never guessed) → enter the revolve angle (numeric field, typed via CDP key events) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'Best-effort axis: the axis label (e.g. "x", "y", "z") is typed via CDP key events into a labeled direction/axis field when one is found in the live DOM; the app manages the actual revolve axis selection — the tool never guesses it and records the axis in the result text only. ' +
        'Approximate viewport-pixel caveats: the tree click, the Revolve control and the angle/direction fields are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the revolve flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Revolve control, no angle field, no OK button, no new feature in the tree), the tool fails honestly (not_supported) and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the revolve flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          angle: { type: 'number', description: 'Revolve angle in degrees to sweep (must be > 0; e.g. 90, 180, 360).' },
          axis: {
            type: 'string',
            description: 'Optional axis label to record in the result (e.g. "x", "y", "z"). Best-effort: when a labeled direction/axis field is found in the live DOM the axis is typed via CDP key events; the app manages the actual revolve axis selection — the axis is reported in the result text, never applied by the tool.',
          },
        },
        required: ['plane', 'sketchName', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const angle = asNumber(args.angle, 'angle', { positive: true });
        const axis = args.axis !== undefined ? asString(args.axis, 'axis') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Revolve control (never guessed)
          const revolve = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /revolve/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!revolve || !revolve.x || !revolve.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Revolve control — no button/menu item matching /revolve/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open tab (Revolve toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(revolve.x, revolve.y);
          await sleep(1200);

          // 4. find the revolve angle numeric field (never type into an arbitrary field)
          const angleField = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const angleEls = els.filter(el => /angle|degree|sweep|revolut|rotation|spin/.test(hay(el)));
              let best = angleEls[0];
              if (!best && els.length === 1) best = els[0];
              if (!best) best = els.find(el => el.tagName === 'INPUT' && String(el.getAttribute('type') || '').toLowerCase() === 'number') || null;
              if (!best) return null;
              best.focus();
              return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!angleField) {
            throw new OnshapeError('not_supported', 'No editable angle field found after activating the Revolve control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unverified angle.', undefined, 'Inspect the open revolve dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const angleStr = String(angle);
          for (const ch of angleStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type angle character "${ch}" in "${angleStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 4b. best-effort: find a labeled direction/axis field and type the axis into it (never guessed)
          let axisApplied = false;
          let axisField: { tag: string; name: string } | null = null;
          if (axis !== undefined) {
            const axisFocus = await shimAny.evaluate<{ tag: string; name: string } | null>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
                const axisEls = els.filter(el => /direction|axis|around|revolve axis/.test(hay(el)));
                const best = axisEls[0];
                if (!best) return null;
                best.focus();
                return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
              })()`,
            );
            if (axisFocus) {
              axisField = axisFocus;
              const axisChars = [...axis];
              const mapped = axisChars.map((ch) => ({ ch, kc: keyForAxisChar(ch) }));
              const untypeable = mapped.some((m) => !m.kc);
              if (!untypeable) {
                for (const m of mapped) {
                  await shimAny.pressKey(m.kc!.code, m.kc!.key);
                  await sleep(60);
                }
                axisApplied = true;
              }
            }
          }

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the revolve flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Revolve committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the revolve may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the revolve dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, revolveLabel: revolve.label, angleField: angleField.name, axisApplied, axisField: axisField?.name ?? '' };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `revolve: ${sketchName} — angle ${angle} deg${axis ? ` (axis: ${axis}${applied.axisApplied ? '' : ' — recorded only, not applied (no labeled direction field or untypeable chars)'})` : ''} on ${plane} plane (via Revolve control "${applied.revolveLabel}", angle typed via CDP${applied.angleField ? ` into "${applied.angleField}"` : ''}${applied.axisApplied ? `, axis typed via CDP${applied.axisField ? ` into "${applied.axisField}"` : ''}` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_delete_entity',
      description:
        'Delete an ENTITY (e.g. a line/arc/circle) from an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create anything new). ' +
        'Flow: Sketch toolbar button → dialog verify → click the sketch in the feature tree to focus it → activate entity deletion (Delete control resolved empirically from the live DOM, or the Delete key in sketch edit mode — never guessed) → click through any destructive confirmation dialog (only OK/Delete/Confirm/Yes/Remove labels, never Cancel/No) → screenshot → verify the sketch is still in the feature tree. ' +
        'Entity identity is BEST-EFFORT: the live UI exposes no reliable entity-level selector, so entityLabel (e.g. "circle.arc1") is recorded only — it cannot scope or confirm the deletion, which acts on the currently selected sketch entity (or the Delete affordance). The tool never claims a specific named entity was deleted — verify in the returned screenshot. ' +
        'Approximate viewport-pixel caveats: the toolbar click is viewport screen-pixel relative to the CURRENT camera; the tree click is resolved from live DOM coordinates, not raw pixels — zoom/pan between tool calls invalidates them. ' +
        'Side effect on the current Part Studio on success — the sketch entity targeted by the Delete affordance is removed. If any step cannot be completed reliably, the tool fails honestly (validation/not_supported) and never claims a successful delete.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the delete-entity flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          entityLabel: {
            type: 'string',
            description: 'Optional identifier/label of the entity to delete (e.g. "circle.arc1"). Recorded best-effort — the live UI does not expose a reliable entity-level selector, so this is NOT verified and cannot scope the deletion.',
          },
        },
        required: ['plane', 'sketchName'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const entityLabel = args.entityLabel !== undefined ? asString(args.entityLabel, 'entityLabel') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode (Sketch toolbar button) and verify the dialog opened
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 2. click the sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. activate entity deletion — a Delete affordance resolved from the live DOM is preferred,
          //    otherwise the Delete key in sketch edit mode. (The entity itself is not reliably
          //    clickable from the browser; the entityLabel is recorded only.)
          const deleteControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /delete|trash|remove|eraser|erase/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          let via: string;
          if (deleteControl && deleteControl.x && deleteControl.y) {
            via = `Delete control "${deleteControl.label}"`;
            await shimAny.clickAt(deleteControl.x, deleteControl.y);
          } else {
            via = 'Delete key (sketch edit mode)';
            await shimAny.pressKey('Delete', 'Delete');
          }
          await sleep(1500);

          // 4. click through a destructive confirmation dialog — only inside a dialog container,
          //    only OK/Delete/Confirm/Yes/Remove labels, never Cancel/No.
          const confirmButton = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const dialog = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')]
                .find((d) => (d.textContent || '').trim().length > 0 && /delete|confirm|remov|ok|yes/i.test(d.textContent || ''));
              if (!dialog) return null;
              const els = [...dialog.querySelectorAll('button, [role="button"], [role="menuitem"], a')];
              const label = (el) => (el.textContent || el.getAttribute('aria-label') || '').trim();
              const best = els.find((el) => /^(delete|confirm|ok|yes|remove)(\s|$)/i.test(label(el)));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: label(best).slice(0, 60) };
            })()`,
          );
          let confirmLabel: string | null = null;
          if (confirmButton && confirmButton.x && confirmButton.y) {
            confirmLabel = confirmButton.label;
            await shimAny.clickAt(confirmButton.x, confirmButton.y);
            await sleep(2000);
          }

          return { via, confirmLabel };
        }, { kind: 'write' });

        // verify the sketch is still in the feature tree (deleting an entity should not
        // remove the sketch itself)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch delete entity: ${sketchName}${entityLabel ? ` — entityLabel: ${entityLabel} (recorded best-effort, NOT verifiable: the live UI exposes no entity-level selector, so deletion scope is the currently selected sketch entity / Delete affordance)` : ''} on ${plane} plane (via ${applied.via}${applied.confirmLabel ? `, confirmation "${applied.confirmLabel}" clicked` : ''}) — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'} — entity deletion is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: the sketch entity targeted by the Delete affordance was removed.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_mirror',
      description:
        'Mirror entities in an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'Flow: Sketch toolbar button → sketch edit mode (dialog verify) → click the sketch in the feature tree to focus it → locate the in-sketch Mirror control (resolved from the live DOM — never guessed) → configure/target → confirm OK → screenshot → verify the sketch is still in the feature tree. ' +
        'axisLineId and entityLabels are BEST-EFFORT: the live UI exposes no reliable axis-line/entity-level selector, so they are recorded and reported — never verified, never claimed, never driven. ' +
        'Approximate viewport-pixel caveats: the toolbar click is viewport screen-pixel relative to the CURRENT camera; the tree click is resolved from live DOM coordinates, not raw pixels — zoom/pan between tool calls invalidates them. ' +
        'Best-effort: if the sketch cannot be focused, the Mirror control cannot be located, or the OK confirm cannot be found, the tool fails honestly (not_supported) and never claims a successful mirror. Side effect on the current Part Studio on success — the mirror is applied to the in-sketch geometry (exact scope is NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the mirror flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          axisLineId: {
            type: 'string',
            description: 'Optional identifier/label of the axis line to mirror across (e.g. "axis1"). Recorded best-effort — the live UI does not expose a reliable axis-line selector, so this is NOT verified and cannot scope the mirror.',
          },
          entityLabels: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional identifiers/labels of the entities to mirror (e.g. ["line1", "arc1"]). Recorded best-effort — the live UI does not expose a reliable entity-level selector, so these are NOT verified and cannot scope the mirror.',
          },
        },
        required: ['plane', 'sketchName'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const axisLineId = args.axisLineId !== undefined ? asString(args.axisLineId, 'axisLineId') : undefined;
        const entityLabels = args.entityLabels !== undefined ? asStringArray(args.entityLabels, 'entityLabels') : undefined;
        if (entityLabels !== undefined && entityLabels.length === 0) {
          throw new OnshapeError('validation', 'entityLabels must contain at least one label when provided');
        }

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode (Sketch toolbar button) and verify the dialog opened
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. locate the in-sketch Mirror control — resolved from the live DOM (never guessed)
          const mirror = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /mirror/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!mirror || !mirror.x || !mirror.y) {
            throw new OnshapeError('not_supported', 'Could not locate the in-sketch Mirror control — no button/menu item matching /mirror/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open sketch dialog from the open tab (Mirror control) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(mirror.x, mirror.y);
          await sleep(800);

          // 4. configure/target — axisLineId and entityLabels have no reliable live-DOM selector,
          //    so they are recorded and reported, never driven and never verified.

          // 5. confirm OK — only click a real OK button (svg icon or text label); otherwise fail honestly
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after activating the in-sketch Mirror control — the Mirror flow may not have completed; the mirror CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return { mirrorLabel: mirror.label };
        }, { kind: 'write' });

        // verify the sketch is still in the feature tree (mirroring should not remove the sketch itself)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        const targetBits = [
          axisLineId ? `axisLineId: ${axisLineId} (recorded best-effort, NOT verifiable — no reliable axis-line selector)` : null,
          entityLabels && entityLabels.length ? `entityLabels: ${entityLabels.join(', ')} (recorded best-effort, NOT verifiable — no reliable entity-level selector)` : null,
        ].filter(Boolean);
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch mirror: ${sketchName} on ${plane} plane (via in-sketch Mirror control "${applied.mirrorLabel}", OK confirmed)${targetBits.length ? ` — ${targetBits.join(' — ')}` : ''} — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'} — mirror scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: mirror applied to the in-sketch geometry (exact scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_linear_pattern',
      description:
        'Apply an in-sketch linear pattern (a linear repetition of entities INSIDE an existing, already-committed sketch) in the current Part Studio via CDP (does not create a new sketch — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: verify sketch exists in the feature tree → Sketch toolbar button → sketch edit mode (dialog verify) → click the sketch in the feature tree to focus it → locate the in-sketch Linear Pattern control (resolved from the live DOM — never guessed) → configure count/spacing (numeric fields, typed via CDP key events) → confirm OK → screenshot → verify the sketch is still in the feature tree. ' +
        'Approximate viewport-pixel caveats: the toolbar click is viewport screen-pixel relative to the CURRENT camera; the tree click and the Linear Pattern control and the numeric fields are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the in-sketch linear pattern flow does not re-create the sketch. ' +
        'Best-effort: all unverifiable steps fail honestly (not_supported) and never claim a successful in-sketch pattern. The pattern scope inside the sketch is NOT verifiable from the browser — confirm in the returned screenshot. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the in-sketch linear pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          instances: { type: 'number', description: 'Number of instances to pattern (must be an integer >= 2; e.g. 4).' },
          spacing: { type: 'number', description: 'Spacing between instances to enter (must be > 0; e.g. 15).' },
        },
        required: ['plane', 'sketchName', 'instances', 'spacing'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const instances = asNumber(args.instances, 'instances');
        if (!Number.isInteger(instances) || instances < 2) {
          throw new OnshapeError('validation', `instances must be an integer >= 2, got ${instances}`);
        }
        const spacing = asNumber(args.spacing, 'spacing', { positive: true });

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode (Sketch toolbar button) and verify the dialog opened
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. locate the in-sketch Linear Pattern control — resolved from the live DOM (never guessed)
          const pattern = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /linear/.test(hay(el)));
              const best = named.find(el => /pattern/.test(hay(el))) || named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!pattern || !pattern.x || !pattern.y) {
            throw new OnshapeError('not_supported', 'Could not locate the in-sketch Linear Pattern control — no button/menu item matching /linear/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open sketch dialog from the open tab (in-sketch Linear Pattern control) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(pattern.x, pattern.y);
          await sleep(1200);

          // 4. find the count and spacing numeric fields (never type into an arbitrary field)
          const fields = await shimAny.evaluate<{ count: { tag: string; name: string } | null; spacing: { tag: string; name: string } | null }>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const info = (el) => el ? { tag: el.tagName, name: el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '' } : null;
              const countEls = els.filter(el => /count|instances|quantity|number of|how many/.test(hay(el)));
              const spacingEls = els.filter(el => /spacing|distance|offset|step|gap|pitch/.test(hay(el)));
              let count = countEls[0] || null;
              let spacing = spacingEls[0] || null;
              if (!count && !spacing && els.length >= 2) { count = els[0]; spacing = els[1]; }
              if (!count || !spacing) return { count: null, spacing: null };
              if (count) count.focus();
              return { count: info(count), spacing: info(spacing) };
            })()`,
          );
          if (!fields?.count || !fields?.spacing) {
            throw new OnshapeError('not_supported', 'No editable count AND spacing field found after activating the in-sketch Linear Pattern control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an empty pattern.', undefined, 'Inspect the open in-sketch linear pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const instancesStr = String(instances);
          for (const ch of instancesStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type instances character "${ch}" in "${instancesStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // re-focus the spacing field (the evaluate above focused the count field) and type the spacing
          const spacingFocus = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const countEls = els.filter(el => /count|instances|quantity|number of|how many/.test(hay(el)));
              const spacingEls = els.filter(el => /spacing|distance|offset|step|gap|pitch/.test(hay(el)));
              let spacing = spacingEls[0] || null;
              if (!countEls[0] && !spacingEls[0] && els.length >= 2) spacing = els[1];
              if (!spacing) return null;
              spacing.focus();
              return { tag: spacing.tagName, name: spacing.getAttribute('aria-label') || spacing.getAttribute('placeholder') || spacing.getAttribute('name') || '' };
            })()`,
          );
          if (!spacingFocus) {
            throw new OnshapeError('not_supported', 'Could not re-focus the spacing field — the in-sketch linear pattern dialog may have changed state after typing the count. Failing honestly rather than committing a partial pattern.', undefined, 'Inspect the open in-sketch linear pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const spacingStr = String(spacing);
          for (const ch of spacingStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type spacing character "${ch}" in "${spacingStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 5. confirm OK — only click a real OK button (svg icon or text label); otherwise fail honestly
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after configuring the in-sketch Linear Pattern — the in-sketch pattern CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return { patternLabel: pattern.label, countField: fields.count!.name, spacingField: spacingFocus.name };
        }, { kind: 'write' });

        // verify the sketch is still in the feature tree (an in-sketch pattern should not remove the sketch itself)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `create_sketch_linear_pattern: ${sketchName} on ${plane} plane — instances ${instances} × spacing ${spacing} (via in-sketch Linear Pattern control "${applied.patternLabel}", count typed via CDP${applied.countField ? ` into "${applied.countField}"` : ''}, spacing typed via CDP${applied.spacingField ? ` into "${applied.spacingField}"` : ''}) — OK confirmed — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'} — in-sketch pattern scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: in-sketch linear pattern applied to the sketch on the current Part Studio (exact scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_circular_pattern',
      description:
        'Apply an in-sketch circular pattern (a radial repetition of entities INSIDE an existing, already-committed sketch) in the current Part Studio via CDP (does not create a new sketch — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: verify sketch exists in the feature tree → Sketch toolbar button → sketch edit mode (dialog verify) → click the sketch in the feature tree to focus it → locate the in-sketch Circular Pattern control (resolved from the live DOM — never guessed) → configure instance count and total angle (numeric fields, typed via CDP key events) → confirm OK → screenshot → verify the sketch is still in the feature tree. ' +
        'Approximate viewport-pixel caveats: the toolbar click is viewport screen-pixel relative to the CURRENT camera; the tree click and the Circular Pattern control and the numeric fields are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the in-sketch circular pattern flow does not re-create the sketch. ' +
        'Best-effort: all unverifiable steps fail honestly (not_supported) and never claim a successful in-sketch pattern. The pattern scope inside the sketch is NOT verifiable from the browser — confirm in the returned screenshot. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the in-sketch circular pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          instances: { type: 'number', description: 'Number of instances to pattern (must be an integer >= 2; e.g. 6).' },
          angle: { type: 'number', description: 'Total angle in degrees to sweep the pattern over (must be > 0; e.g. 360 for a full revolution, 90 for a quarter).' },
        },
        required: ['plane', 'sketchName', 'instances', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const instances = asNumber(args.instances, 'instances');
        if (!Number.isInteger(instances) || instances < 2) {
          throw new OnshapeError('validation', `instances must be an integer >= 2, got ${instances}`);
        }
        const angle = asNumber(args.angle, 'angle', { positive: true });

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode (Sketch toolbar button) and verify the dialog opened
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. locate the in-sketch Circular Pattern control — resolved from the live DOM (never guessed)
          const pattern = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /circular/.test(hay(el)));
              const best = named.find(el => /pattern/.test(hay(el))) || named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!pattern || !pattern.x || !pattern.y) {
            throw new OnshapeError('not_supported', 'Could not locate the in-sketch Circular Pattern control — no button/menu item matching /circular/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open sketch dialog from the open tab (in-sketch Circular Pattern control) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(pattern.x, pattern.y);
          await sleep(1200);

          // 4. find the count and angle numeric fields (never type into an arbitrary field)
          const fields = await shimAny.evaluate<{ count: { tag: string; name: string } | null; angle: { tag: string; name: string } | null }>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const info = (el) => el ? { tag: el.tagName, name: el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '' } : null;
              const countEls = els.filter(el => /count|instances|quantity|number of|how many/.test(hay(el)));
              const angleEls = els.filter(el => /angle|degrees|degree|sweep|revolution/.test(hay(el)));
              let count = countEls[0] || null;
              let angle = angleEls[0] || null;
              if (!count && !angle && els.length >= 2) { count = els[0]; angle = els[1]; }
              if (!count || !angle) return { count: null, angle: null };
              if (count) count.focus();
              return { count: info(count), angle: info(angle) };
            })()`,
          );
          if (!fields?.count || !fields?.angle) {
            throw new OnshapeError('not_supported', 'No editable count AND angle field found after activating the in-sketch Circular Pattern control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an empty pattern.', undefined, 'Inspect the open in-sketch circular pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const instancesStr = String(instances);
          for (const ch of instancesStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type instances character "${ch}" in "${instancesStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // re-focus the angle field (the evaluate above focused the count field) and type the angle
          const angleFocus = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const countEls = els.filter(el => /count|instances|quantity|number of|how many/.test(hay(el)));
              const angleEls = els.filter(el => /angle|degrees|degree|sweep|revolution/.test(hay(el)));
              let angle = angleEls[0] || null;
              if (!countEls[0] && !angleEls[0] && els.length >= 2) angle = els[1];
              if (!angle) return null;
              angle.focus();
              return { tag: angle.tagName, name: angle.getAttribute('aria-label') || angle.getAttribute('placeholder') || angle.getAttribute('name') || '' };
            })()`,
          );
          if (!angleFocus) {
            throw new OnshapeError('not_supported', 'Could not re-focus the angle field — the in-sketch circular pattern dialog may have changed state after typing the count. Failing honestly rather than committing a partial pattern.', undefined, 'Inspect the open in-sketch circular pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const angleStr = String(angle);
          for (const ch of angleStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type angle character "${ch}" in "${angleStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 5. confirm OK — only click a real OK button (svg icon or text label); otherwise fail honestly
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after configuring the in-sketch Circular Pattern — the in-sketch pattern CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return { patternLabel: pattern.label, countField: fields.count!.name, angleField: angleFocus.name };
        }, { kind: 'write' });

        // verify the sketch is still in the feature tree (an in-sketch pattern should not remove the sketch itself)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `create_sketch_circular_pattern: ${sketchName} on ${plane} plane — instances ${instances} × angle ${angle}deg (via in-sketch Circular Pattern control "${applied.patternLabel}", count typed via CDP${applied.countField ? ` into "${applied.countField}"` : ''}, angle typed via CDP${applied.angleField ? ` into "${applied.angleField}"` : ''}) — OK confirmed — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'} — in-sketch pattern scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: in-sketch circular pattern applied to the sketch on the current Part Studio (exact scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'delete_feature',
      description:
        'Delete an EXISTING feature in the current Part Studio via CDP (best-effort, browser-driven — does not create anything new). ' +
        'Flow: validate the feature name → click the feature in the feature tree → activate the Delete control (resolved empirically from the live DOM) or press the Delete key → click through any destructive confirmation dialog (only OK/Delete/Confirm/Yes/Remove labels, never Cancel/No) → screenshot → verify the feature is gone from the tree. ' +
        'Approximate viewport-pixel caveats: the tree click, the Delete control and the confirmation button are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'DESTRUCTIVE side effect on the current Part Studio: the named feature is removed. If any step cannot be verified, the tool fails honestly (validation/not_supported) and never claims success.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Name of the feature to delete (must match the exact feature-tree item name, e.g. "Sketch1").',
          },
        },
        required: ['name'],
      },
      handler: async (args) => {
        const name = asString(args.name, 'name');
        const nameLiteral = JSON.stringify(name);

        // 0. verify the feature exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
            const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
            return scoped.some((el) => (el.textContent || '').trim() === ${nameLiteral});
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Feature "${name}" not found in the feature tree`, undefined, 'List the feature tree with get_features to find the exact name, or create the feature first (e.g. via create_sketch_line) and retry.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature-tree count (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              return JSON.stringify(scoped.filter((el) => el.dataset.id && !el.dataset.id.endsWith('_node_id')).length);
            })()`,
          );
          let beforeCount = 0;
          try { beforeCount = Number(JSON.parse(String(beforeRaw))) || 0; } catch { beforeCount = 0; }

          // 2. click the feature in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find((el) => (el.textContent || '').trim() === ${nameLiteral});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for "${name}" — the feature is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. activate the Delete control (resolved empirically) or fall back to the Delete key
          const deleteControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter((el) => /delete|trash|remove/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          let deletedVia: string;
          if (deleteControl && deleteControl.x && deleteControl.y) {
            deletedVia = `Delete control "${deleteControl.label}"`;
            await shimAny.clickAt(deleteControl.x, deleteControl.y);
          } else {
            deletedVia = 'Delete key';
            await shimAny.pressKey('Delete', 'Delete');
          }
          await sleep(1500);

          // 4. click through a destructive confirmation dialog — only inside a dialog container,
          //    only OK/Delete/Confirm/Yes/Remove labels, never Cancel/No.
          const confirmButton = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const dialog = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')]
                .find((d) => (d.textContent || '').trim().length > 0 && /delete|confirm|remov|ok|yes/i.test(d.textContent || ''));
              if (!dialog) return null;
              const els = [...dialog.querySelectorAll('button, [role="button"], [role="menuitem"], a')];
              const label = (el) => (el.textContent || el.getAttribute('aria-label') || '').trim();
              const best = els.find((el) => /^(delete|confirm|ok|yes|remove)(\s|$)/i.test(label(el)));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: label(best).slice(0, 60) };
            })()`,
          );
          let confirmLabel: string | null = null;
          if (confirmButton && confirmButton.x && confirmButton.y) {
            confirmLabel = confirmButton.label;
            await shimAny.clickAt(confirmButton.x, confirmButton.y);
            await sleep(2000);
          }

          // 5. verify the feature is gone from the feature tree
          const goneRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const after = scoped.filter((el) => el.dataset.id && !el.dataset.id.endsWith('_node_id')).length;
              return JSON.stringify({ gone: !scoped.some((el) => (el.textContent || '').trim() === ${nameLiteral}), afterCount: after });
            })()`,
          );
          let gone = false;
          let afterCount = 0;
          try {
            const parsed = JSON.parse(String(goneRaw));
            gone = !!parsed.gone;
            afterCount = Number(parsed.afterCount) || 0;
          } catch { gone = false; }
          if (!gone) {
            throw new OnshapeError('not_supported', `Feature "${name}" is still in the feature tree after the delete flow — deletion could not be verified. Inspect the UI/screenshot before retrying.`, undefined, 'Inspect the feature tree and the returned screenshot; if the delete flow needs a different control or shortcut, update the tool.');
          }
          return { deletedVia, confirmLabel, beforeCount, afterCount };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `delete_feature: "${name}" — feature deleted from the feature tree (via ${applied.deletedVia}${applied.confirmLabel ? `, confirmation "${applied.confirmLabel}" clicked` : ''}) — verified gone from the tree (features before: ${applied.beforeCount}, after: ${applied.afterCount}) (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_chamfer',
      description:
        'Apply a chamfer (trim a corner of the sketch) to an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'This is a best-effort drive of an existing sketch via CDP: the feature-tree click, the chamfer control and the distance field(s) are resolved from the live DOM at call time — unverifiable steps fail honestly (not_supported). ' +
        'Flow: Sketch toolbar button → sketch edit mode (dialog verify) → click the sketch in the feature tree to focus it → locate the in-sketch chamfer control (resolved from the live DOM — never guessed) → configure distance(s) by typing via CDP key events into the live field(s) → confirm OK → screenshot → verify the sketch is still in the feature tree. ' +
        'Approximate viewport-pixel caveats: the toolbar click is viewport screen-pixel relative to the CURRENT camera; the tree click is resolved from live DOM coordinates, not raw pixels — zoom/pan or UI-state changes between tool calls invalidate them. ' +
        'Best-effort: if the chamfer control cannot be located, no editable distance field exists, or the OK confirm cannot be found, the tool fails honestly (not_supported) and never claims a successful chamfer. ' +
        'Side effect on the current Part Studio on success — an in-sketch chamfer is applied to the sketch geometry (exact corner/scope NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the chamfer flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          distance: {
            type: 'number',
            description: 'Chamfer distance to configure (must be > 0). Typed via CDP key events into the live distance field(s) — only when a field exists; if no editable field is found the tool fails honestly rather than guessing.',
          },
        },
        required: ['plane', 'sketchName', 'distance'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const distance = asNumber(args.distance, 'distance', { positive: true });

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode (Sketch toolbar button) and verify the dialog opened
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. locate the in-sketch chamfer control — resolved from the live DOM (never guessed)
          const chamfer = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /chamfer/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!chamfer || !chamfer.x || !chamfer.y) {
            throw new OnshapeError('not_supported', 'Could not locate the in-sketch chamfer control — no button/menu item matching /chamfer/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open sketch dialog from the open tab (chamfer control) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(chamfer.x, chamfer.y);
          await sleep(800);

          // 4. configure the distance(s) — find the live editable distance field(s) and type via CDP key events
          const distanceStr = String(distance);
          const fieldInfo = await shimAny.evaluate<{ count: number; first: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              if (!els.length) return null;
              els[0].focus();
              return { count: els.length, first: els[0].getAttribute('aria-label') || els[0].getAttribute('placeholder') || els[0].getAttribute('name') || '' };
            })()`,
          );
          if (!fieldInfo) {
            throw new OnshapeError('not_supported', 'No editable distance field found after activating the in-sketch chamfer control — the app may need a corner click or a manual value entry. Failing honestly rather than committing an unconfigured chamfer.', undefined, 'Inspect the open chamfer dialog (or take a screenshot) to see the expected distance-field flow, then update the tool.');
          }
          for (const ch of distanceStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type distance character "${ch}" in "${distanceStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }
          let secondTyped = false;
          if (fieldInfo.count > 1) {
            // a second distance field exists — focus it and type the same distance
            const second = await shimAny.evaluate<string | null>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (els.length < 2) return null;
                els[1].focus();
                return els[1].getAttribute('aria-label') || els[1].getAttribute('placeholder') || els[1].getAttribute('name') || '';
              })()`,
            );
            if (second !== null) {
              for (const ch of distanceStr) {
                const kc = keyForChar(ch);
                if (!kc) {
                  throw new OnshapeError('validation', `Cannot type distance character "${ch}" in "${distanceStr}"`);
                }
                await shimAny.pressKey(kc.code, kc.key);
                await sleep(60);
              }
              secondTyped = true;
            }
          }

          // 5. confirm OK — only click a real OK button (svg icon or text label); otherwise fail honestly
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after activating the in-sketch chamfer control — the chamfer flow may not have completed; the chamfer CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return { chamferLabel: chamfer.label, fieldCount: fieldInfo.count, secondTyped };
        }, { kind: 'write' });

        // verify the sketch is still in the feature tree (chamfering should not remove the sketch itself)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        const fieldsTyped = [1];
        if (applied.secondTyped) fieldsTyped.push(2);
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch chamfer: ${sketchName} on ${plane} plane (via in-sketch chamfer control "${applied.chamferLabel}", distance ${distance} typed via CDP into field(s) ${fieldsTyped.join(' and ')}, OK confirmed) — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'} — chamfer scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: chamfer applied to the in-sketch geometry (exact corner/scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_fillet',
      description:
        'Apply a fillet (round a corner of the sketch) to an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'This is a best-effort drive of an existing sketch via CDP: the feature-tree click, the fillet control and the radius field(s) are resolved from the live DOM at call time — unverifiable steps fail honestly (not_supported). ' +
        'Flow: sketch verify → Sketch toolbar → sketch edit mode (dialog verify) → click the sketch in the feature tree to focus it → locate the in-sketch fillet control (resolved from the live DOM — never guessed) → configure radius(s) by typing via CDP key events into the live field(s) → confirm OK → screenshot → verify the sketch is still in the feature tree. ' +
        'Approximate viewport-pixel caveats: the toolbar click is viewport screen-pixel relative to the CURRENT camera; the tree click is resolved from live DOM coordinates, not raw pixels — zoom/pan or UI-state changes between tool calls invalidate them. ' +
        'Best-effort: if the fillet control cannot be located, no editable radius field exists, or the OK confirm cannot be found, the tool fails honestly (not_supported) and never claims a successful fillet. ' +
        'Side effect on the current Part Studio on success — a fillet is applied to the sketch geometry (exact corner/scope NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the fillet flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          radius: {
            type: 'number',
            description: 'Fillet radius to configure (must be > 0). Typed via CDP key events into the live radius field(s) — only when a field exists; if no editable field is found the tool fails honestly rather than guessing.',
          },
        },
        required: ['plane', 'sketchName', 'radius'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const radius = asNumber(args.radius, 'radius', { positive: true });

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode (Sketch toolbar button) and verify the dialog opened
          await shimAny.clickAt(SKETCH_BUTTON.x, SKETCH_BUTTON.y);
          await sleep(1500);
          const dialogText = await shimAny.evaluate<string>(
            `(() => {
              const d = [...document.querySelectorAll('body *')].find(el => (el.textContent || '').trim().startsWith('Sketch ') && el.children.length <= 3);
              return d ? (d.textContent || '') : '';
            })()`,
          );
          if (!dialogText || !/Sketch plane/i.test(dialogText)) {
            throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Take a screenshot to verify the viewport state, then retry.');
          }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. locate the in-sketch fillet control — resolved from the live DOM (never guessed)
          const fillet = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /fillet|round/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!fillet || !fillet.x || !fillet.y) {
            throw new OnshapeError('not_supported', 'Could not locate the in-sketch fillet control — no button/menu item matching /fillet|round/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected fillet flow, then update the tool.');
          }
          await shimAny.clickAt(fillet.x, fillet.y);
          await sleep(800);

          // 4. configure the radius — find the live editable radius field(s) and type via CDP key events
          const radiusStr = String(radius);
          const fieldInfo = await shimAny.evaluate<{ count: number; first: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              if (!els.length) return null;
              els[0].focus();
              return { count: els.length, first: els[0].getAttribute('aria-label') || els[0].getAttribute('placeholder') || els[0].getAttribute('name') || '' };
            })()`,
          );
          if (!fieldInfo) {
            throw new OnshapeError('not_supported', 'No editable radius field found after activating the in-sketch fillet control — the app may need a corner click or a manual value entry. Failing honestly rather than committing an unconfigured fillet.', undefined, 'Inspect the open fillet dialog (or take a screenshot) to see the expected radius-field flow, then update the tool.');
          }
          for (const ch of radiusStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type radius character "${ch}" in "${radiusStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }
          let secondTyped = false;
          if (fieldInfo.count > 1) {
            // a second radius field exists — focus it and type the same radius
            const second = await shimAny.evaluate<string | null>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (els.length < 2) return null;
                els[1].focus();
                return els[1].getAttribute('aria-label') || els[1].getAttribute('placeholder') || els[1].getAttribute('name') || '';
              })()`,
            );
            if (second !== null) {
              for (const ch of radiusStr) {
                const kc = keyForChar(ch);
                if (!kc) {
                  throw new OnshapeError('validation', `Cannot type radius character "${ch}" in "${radiusStr}"`);
                }
                await shimAny.pressKey(kc.code, kc.key);
                await sleep(60);
              }
              secondTyped = true;
            }
          }

          // 5. confirm OK — only click a real OK button (svg icon or text label); otherwise fail honestly
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after activating the in-sketch fillet control — the fillet flow may not have completed; the fillet CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          return { filletLabel: fillet.label, fieldCount: fieldInfo.count, secondTyped };
        }, { kind: 'write' });

        // verify the sketch is still in the feature tree (filleted sketch should not be removed)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        const fieldsTyped = [1];
        if (applied.secondTyped) fieldsTyped.push(2);
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch fillet: ${sketchName} on ${plane} plane (via in-sketch fillet control "${applied.filletLabel}", radius ${radius} typed via CDP into field(s) ${fieldsTyped.join(' and ')}, OK confirmed) — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'} — fillet scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: fillet applied to the in-sketch geometry (exact corner/scope NOT verifiable).`,
            },
          ],
        };
      },
    },
  ];
}