import * as shim from '../shim';
import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** App keyboard shortcuts (from the v14 keyboardshortcuts API, verified live):
 *  front/back/left/right/top/bottom/isometric — the only views the app binds to keys. */
const HOTKEY_VIEWS: Record<string, { code: string; key: string }> = {
  front: { code: 'Digit1', key: '!' },
  back: { code: 'Digit2', key: '@' },
  left: { code: 'Digit3', key: '#' },
  right: { code: 'Digit4', key: '$' },
  top: { code: 'Digit5', key: '%' },
  bottom: { code: 'Digit6', key: '^' },
  isometric: { code: 'Digit7', key: '&' },
};

// The ¾ views have no keybindings (verified against the v14 shortcut table).
// Corner notches on the view cube, canvas space, pressed while the app is in Top view:
// verified behavior (scene + view-cube readout checked via screenshot):
//   top-left notch (1256,146) -> back-left-top
//   top-right notch (1294,146) -> front-right-top (the app's "Trimetric" preset)
//   bottom-left notch (1256,188) -> front-left-top
// The back-right-top corner ("TrimetricTopRightBack") has no reliable notch path yet —
// it is deliberately not exposed (verified that bottom-right notch lands on front-right-top).
const NOTCH_VIEWS: Record<string, { x: number; y: number }> = {
  'trimetric-top-right-front': { x: 1294, y: 146 },   // the app's "Trimetric" preset
  'trimetric-top-left-back': { x: 1256, y: 146 },
  'trimetric-top-left-front': { x: 1256, y: 188 },
};

const ALL_VIEWS = [...Object.keys(HOTKEY_VIEWS), ...Object.keys(NOTCH_VIEWS)];

function keyDispatch(code: string, key: string): string {
  return `document.dispatchEvent(new KeyboardEvent('keydown', { code: '${code}', key: '${key}', shiftKey: true, bubbles: true, cancelable: true })); document.dispatchEvent(new KeyboardEvent('keyup', { code: '${code}', key: '${key}', shiftKey: true, bubbles: true, cancelable: true }));`;
}

export function makeScreenshotTools(schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'take_screenshot',
      description:
        'Capture a PNG of the current Onshape viewport after applying a camera preset. ' +
        'Ortho views (front/back/left/right/top/bottom) and isometric use the app\'s own keyboard shortcuts (Shift+Digit1–7). ' +
        'The ¾ views have no keybindings; they click the view-cube notches (in Top view). ' +
        'Verified: trimetric-top-right-front, trimetric-top-left-back, trimetric-top-left-front. ' +
        'trimetric-top-right-back is NOT available — no notch path produces it reliably; use the closest verified view and rotate manually.',
      inputSchema: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            description: 'Camera preset. One of: ' + ALL_VIEWS.join(', '),
            enum: ALL_VIEWS,
          },
          waitMs: {
            type: 'number',
            description: 'Milliseconds to wait for the camera to settle after applying the view (default 3000).',
          },
        },
      },
      handler: async (args) => {
        const view = asString(args.view ?? 'isometric', 'view');
        if (!ALL_VIEWS.includes(view)) {
          throw new OnshapeError('validation', `Unknown view "${view}"`, undefined, `Choose one of: ${ALL_VIEWS.join(', ')}`);
        }
        const waitMs = args.waitMs != null ? asNumber(args.waitMs, 'waitMs', { positive: true, max: 60000 }) : 3000;

        const hotkey = HOTKEY_VIEWS[view];
        if (hotkey) {
          await schedule(async () => {
            await shim.evaluate(keyDispatch(hotkey.code, hotkey.key));
            await sleep(waitMs);
          });
        } else {
          const notch = NOTCH_VIEWS[view]!;
          await schedule(async () => {
            // reset to Top view (deterministic orientation for the notch coordinates)
            await shim.evaluate(keyDispatch('Digit5', '%'));
            await sleep(2000);
            await shim.clickAt(notch.x, notch.y);
            await sleep(waitMs);
          });
        }

        const shot = await shim.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `view: ${view} — captured ${shot.width}x${shot.height}px (applied via ${hotkey ? 'hotkey' : 'view-cube notch click'}).`,
            },
          ],
        };
      },
    },
  ];
}
