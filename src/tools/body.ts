import * as shim from '../shim';
import { OnshapeError } from '../errors';
import { asBool, asNumber, asString, asStringArray } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Map a printable char (digit/./-/+,,) to its CDP code and key for typing the radius value. */
function keyForChar(ch: string): { code: string; key: string } | null {
  if (ch >= '0' && ch <= '9') return { code: 'Digit' + ch, key: ch };
  if (ch === '.') return { code: 'Period', key: '.' };
  if (ch === ',') return { code: 'Comma', key: ',' };
  if (ch === '-') return { code: 'Minus', key: '-' };
  if (ch === '+') return { code: 'Equal', key: '+' };
  return null;
}

/** Map a CDP code-like shortcut (KeyA..Digit0..) to its printable key for pressKey. */
function keyCharForCode(code: string): string {
  if (/^Key[A-Za-z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (code === 'Space') return ' ';
  return code.toLowerCase();
}

export function makeBodyTools(shimAny: typeof shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'create_fillet',
      description:
        'Apply a FILLET to an EXISTING solid body in the current Part Studio via CDP (does not create a new feature and does not draw anything — an existing part must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top", edge/face selection where the browser can expose it, radius>0) → verify the target exists in the feature tree (DOM) → click the target → click the fillet control (resolved empirically from the live DOM — never guessed) → find the radius field → type via CDP key events → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing solid body via CDP: the tree click, the fillet control and the radius field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a fillet is applied to the body (exact edge/scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the edge/selection cannot be verified, no fillet control is found, no editable radius field exists, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the fillet flow does not re-create the part.',
          },
          radius: {
            type: 'number',
            description: 'Fillet radius to configure (must be > 0; e.g. 2). Typed via CDP key events into the live radius field — only when a field exists; if no editable radius field is found the tool fails honestly rather than guessing.',
          },
          edgeLabel: {
            type: 'string',
            description: 'Optional edge/face to fillet (a label as it appears in the live UI). When omitted, the currently selected feature in the feature tree is targeted and the tool fails honestly if no target is selectable.',
          },
        },
        required: ['plane', 'radius'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const edgeLabel = args.edgeLabel !== undefined ? asString(args.edgeLabel, 'edgeLabel') : undefined;
        const radius = asNumber(args.radius, 'radius', { positive: true });

        // 0. verify the target exists — best-effort edge/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; edge: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(edgeLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(edgeLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(edgeLabel ?? '')}, edge: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, edge: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (edgeLabel) {
            throw new OnshapeError('not_supported', `Could not resolve edge "${edgeLabel}" in the live DOM — the edge-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the edge label as it appears in the UI, or omit edgeLabel and select the target feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No edgeLabel provided and no feature is selected in the feature tree — pass "edgeLabel" or select the target feature first', undefined, 'Select the body to fillet in the feature tree, or pass its edge as "edgeLabel", then retry.');
        }
        const targetName = target.name;
        const targetEdge = target.edge;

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

          // 2. click the target (edge or feature) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the fillet control (never guessed)
          const fillet = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /fillet/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!fillet || !fillet.x || !fillet.y) {
            throw new OnshapeError('not_supported', 'Could not locate the fillet control — no button/menu item matching /fillet/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (fillet toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(fillet.x, fillet.y);
          await sleep(1200);

          // 4. find the radius field and type the radius via CDP key events
          const radiusField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /radius|fillet/.test(hay(el)));
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!radiusField) {
            throw new OnshapeError('not_supported', 'No editable radius field found after activating the fillet control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured fillet.', undefined, 'Inspect the open fillet dialog (or take a screenshot) to see the expected radius-field flow, then update the tool.');
          }
          const radiusStr = String(radius);
          for (const ch of radiusStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type radius character "${ch}" in "${radiusStr}"`);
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the fillet flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Fillet committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the fillet may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the fillet dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, filletLabel: fillet.label, radiusName: radiusField.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `fillet: ${targetEdge ? `edge "${targetName}"` : `feature "${targetName}"`} — radius ${radius} on ${plane} plane (via fillet control "${applied.filletLabel}", radius typed into "${applied.radiusName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_chamfer',
      description:
        'Apply a CHAMFER to an EXISTING solid body in the current Part Studio via CDP (does not create a new feature and does not draw anything — an existing part must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top", distance>0 (chamfer leg)) → verify the target exists in the feature tree (DOM) → click the target → click the chamfer control (resolved empirically from the live DOM — never guessed) → find the distance field → type via CDP key events → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing solid body via CDP: the tree click, the chamfer control and the distance field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a chamfer is applied to the body (exact edge/scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the edge/selection cannot be verified, no chamfer control is found, no editable distance field exists, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the chamfer flow does not re-create the part.',
          },
          distance: {
            type: 'number',
            description: 'Chamfer leg distance to configure (must be > 0; e.g. 2). Typed via CDP key events into the live distance field — only when a field exists; if no editable distance field is found the tool fails honestly rather than guessing.',
          },
          edgeLabel: {
            type: 'string',
            description: 'Optional edge/face to chamfer (a label as it appears in the live UI). When omitted, the currently selected feature in the feature tree is targeted and the tool fails honestly if no target is selectable.',
          },
        },
        required: ['plane', 'distance'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const edgeLabel = args.edgeLabel !== undefined ? asString(args.edgeLabel, 'edgeLabel') : undefined;
        const distance = asNumber(args.distance, 'distance', { positive: true });

        // 0. verify the target exists — best-effort edge/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; edge: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(edgeLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(edgeLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(edgeLabel ?? '')}, edge: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, edge: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (edgeLabel) {
            throw new OnshapeError('not_supported', `Could not resolve edge "${edgeLabel}" in the live DOM — the edge-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the edge label as it appears in the UI, or omit edgeLabel and select the target feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No edgeLabel provided and no feature is selected in the feature tree — pass "edgeLabel" or select the target feature first', undefined, 'Select the body to chamfer in the feature tree, or pass its edge as "edgeLabel", then retry.');
        }
        const targetName = target.name;
        const targetEdge = target.edge;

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

          // 2. click the target (edge or feature) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the chamfer control (never guessed)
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
            throw new OnshapeError('not_supported', 'Could not locate the chamfer control — no button/menu item matching /chamfer/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (chamfer toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(chamfer.x, chamfer.y);
          await sleep(1200);

          // 4. find the distance field and type the distance via CDP key events
          const distanceField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /distance|chamfer/.test(hay(el)));
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!distanceField) {
            throw new OnshapeError('not_supported', 'No editable distance field found after activating the chamfer control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured chamfer.', undefined, 'Inspect the open chamfer dialog (or take a screenshot) to see the expected distance-field flow, then update the tool.');
          }
          const distanceStr = String(distance);
          for (const ch of distanceStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type distance character "${ch}" in "${distanceStr}"`);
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the chamfer flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Chamfer committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the chamfer may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the chamfer dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, chamferLabel: chamfer.label, distanceName: distanceField.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `chamfer: ${targetEdge ? `edge "${targetName}"` : `feature "${targetName}"`} — distance ${distance} on ${plane} plane (via chamfer control "${applied.chamferLabel}", distance typed into "${applied.distanceName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_shell',
      description:
        'Apply a SHELL to an EXISTING solid body in the current Part Studio via CDP (does not create a new feature and does not draw anything — an existing part must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top", thickness>0, optional faceLabel/direction enum) → verify the target exists in the feature tree (DOM) → click the target → click the shell control (resolved empirically from the live DOM — never guessed) → optionally select the requested direction (resolved from the live DOM — never guessed) → find the thickness field → type via CDP key events → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing solid body via CDP: the tree click, the shell control and the thickness field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a shell is applied to the body (exact face/scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the face/selection cannot be verified, no shell control is found, no editable thickness field exists, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the shell flow does not re-create the part.',
          },
          thickness: {
            type: 'number',
            description: 'Shell thickness to configure (must be > 0; e.g. 2). Typed via CDP key events into the live thickness field — only when a field exists; if no editable thickness field is found the tool fails honestly rather than guessing.',
          },
          faceLabel: {
            type: 'string',
            description: 'Optional face/edge to shell (a label as it appears in the live UI). When omitted, the currently selected feature in the feature tree is targeted and the tool fails honestly if no target is selectable.',
          },
          direction: {
            type: 'string',
            enum: ['inward', 'outward', 'both'],
            description: 'Optional shell direction. When provided, a matching direction control is resolved from the live DOM and clicked; if no such control is found the tool fails honestly (not_supported) rather than committing an unverified direction.',
          },
        },
        required: ['plane', 'thickness'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const faceLabel = args.faceLabel !== undefined ? asString(args.faceLabel, 'faceLabel') : undefined;
        const thickness = asNumber(args.thickness, 'thickness', { positive: true });
        const direction = args.direction !== undefined ? asString(args.direction, 'direction') : undefined;
        if (direction !== undefined && !['inward', 'outward', 'both'].includes(direction)) {
          throw new OnshapeError('validation', `Unsupported direction "${direction}"`, undefined, 'Use "inward", "outward" or "both".');
        }

        // 0. verify the target exists — best-effort face/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; face: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(faceLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(faceLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(faceLabel ?? '')}, face: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, face: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (faceLabel) {
            throw new OnshapeError('not_supported', `Could not resolve face "${faceLabel}" in the live DOM — the face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, or omit faceLabel and select the target feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No faceLabel provided and no feature is selected in the feature tree — pass "faceLabel" or select the target feature first', undefined, 'Select the body to shell in the feature tree, or pass its face as "faceLabel", then retry.');
        }
        const targetName = target.name;
        const targetFace = target.face;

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

          // 2. click the target (face or feature) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the shell control (never guessed)
          const shell = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /shell/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!shell || !shell.x || !shell.y) {
            throw new OnshapeError('not_supported', 'Could not locate the shell control — no button/menu item matching /shell/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (shell toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(shell.x, shell.y);
          await sleep(1200);

          // 4. optionally select the requested direction (never guessed)
          let directionLabel: string | null = null;
          if (direction !== undefined) {
            const directionControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
                const needle = ${JSON.stringify(direction.toLowerCase())};
                const named = els.filter(el => hay(el).includes(needle));
                const best = named[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (!directionControl || !directionControl.x || !directionControl.y) {
              throw new OnshapeError('not_supported', `Could not locate a direction control matching "${direction}" in the live DOM. Refusing to commit an unverified direction.`, undefined, 'Inspect the open shell dialog — the requested direction may need a radio/menu item the browser cannot resolve — or omit "direction" to use the UI default.');
            }
            await shimAny.clickAt(directionControl.x, directionControl.y);
            await sleep(600);
            directionLabel = directionControl.label;
          }

          // 5. find the thickness field and type the thickness via CDP key events
          const thicknessField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /thickness|shell/.test(hay(el)));
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!thicknessField) {
            throw new OnshapeError('not_supported', 'No editable thickness field found after activating the shell control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured shell.', undefined, 'Inspect the open shell dialog (or take a screenshot) to see the expected thickness-field flow, then update the tool.');
          }
          const thicknessStr = String(thickness);
          for (const ch of thicknessStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type thickness character "${ch}" in "${thicknessStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 6. commit OK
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the shell flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 7. verify the feature tree shows a new feature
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
            throw new OnshapeError('not_supported', `Shell committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the shell may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the shell dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, shellLabel: shell.label, thicknessName: thicknessField.name, directionLabel };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `shell: ${targetFace ? `face "${targetName}"` : `feature "${targetName}"`} — thickness ${thickness} on ${plane} plane (via shell control "${applied.shellLabel}", thickness typed into "${applied.thicknessName}"${applied.directionLabel ? `, direction "${applied.directionLabel}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_hole',
      description:
        'Create a HOLE in an EXISTING solid body in the current Part Studio via CDP. PRE-CONDITION (per Onshape docs): the hole is placed at a selected SKETCH POINT — independent points, vertices, or center points of circles — and the sketch must be selected from the Features list to include all non-construction vertices. So this tool requires an existing committed sketch with usable points (independent points / vertices / circle centers) plus an existing solid body; verify with get_features/take_screenshot first. ' +
        'Flow: validate (plane="top", diameter>0, optional holeType simple|countersink|counterbore|drill, optional depth>0, optional termination downward|upward|through) → click the hole control (resolved empirically from the live DOM — never guessed) → optionally select the requested hole type and termination (resolved from the live DOM — never guessed) → find the diameter field → type via CDP key events → optionally find the depth field → type via CDP key events → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing solid body via CDP: the hole control, the type/termination controls and the diameter/depth fields are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a hole is created on the body (exact hole scope/placement NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if no hole control is found, the requested holeType/termination cannot be verified, no editable diameter/depth field exists, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the hole flow does not re-create the part.',
          },
          diameter: {
            type: 'number',
            description: 'Hole diameter to configure (must be > 0; e.g. 5). Typed via CDP key events into the live diameter field — only when a field exists; if no editable diameter field is found the tool fails honestly rather than guessing.',
          },
          holeType: {
            type: 'string',
            enum: ['simple', 'countersink', 'counterbore', 'drill'],
            description: 'Optional hole type. When provided, a matching hole-type control is resolved from the live DOM and clicked; if no such control is found the tool fails honestly (not_supported) rather than committing an unverified hole type.',
          },
          depth: {
            type: 'number',
            description: 'Optional hole depth to configure (must be > 0; e.g. 10). When provided, a matching depth field is resolved from the live DOM and the value is typed via CDP key events; if no such field is found the tool fails honestly (not_supported).',
          },
          termination: {
            type: 'string',
            enum: ['downward', 'upward', 'through'],
            description: 'Optional hole termination. When provided, a matching termination control is resolved from the live DOM and clicked; if no such control is found the tool fails honestly (not_supported) rather than committing an unverified termination.',
          },
        },
        required: ['plane', 'diameter'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const diameter = asNumber(args.diameter, 'diameter', { positive: true });
        const holeType = args.holeType !== undefined ? asString(args.holeType, 'holeType') : undefined;
        if (holeType !== undefined && !['simple', 'countersink', 'counterbore', 'drill'].includes(holeType)) {
          throw new OnshapeError('validation', `Unsupported holeType "${holeType}"`, undefined, 'Use "simple", "countersink", "counterbore" or "drill".');
        }
        const depth = args.depth !== undefined ? asNumber(args.depth, 'depth', { positive: true }) : undefined;
        const termination = args.termination !== undefined ? asString(args.termination, 'termination') : undefined;
        if (termination !== undefined && !['downward', 'upward', 'through'].includes(termination)) {
          throw new OnshapeError('validation', `Unsupported termination "${termination}"`, undefined, 'Use "downward", "upward" or "through".');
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

          // 2. resolve + click the hole control (never guessed)
          const hole = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /hole/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!hole || !hole.x || !hole.y) {
            throw new OnshapeError('not_supported', 'Could not locate the hole control — no button/menu item matching /hole/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (hole toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(hole.x, hole.y);
          await sleep(1200);

          // 3. optionally select the requested hole type (never guessed)
          let holeTypeLabel: string | null = null;
          if (holeType !== undefined) {
            const holeTypeControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
                const needle = ${JSON.stringify(holeType.toLowerCase())};
                const named = els.filter(el => hay(el).includes(needle));
                const best = named[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (!holeTypeControl || !holeTypeControl.x || !holeTypeControl.y) {
              throw new OnshapeError('not_supported', `Could not locate a hole-type control matching "${holeType}" in the live DOM. Refusing to commit an unverified hole type.`, undefined, 'Inspect the open hole dialog — the requested hole type may need a radio/menu item the browser cannot resolve — or omit "holeType" to use the UI default.');
            }
            await shimAny.clickAt(holeTypeControl.x, holeTypeControl.y);
            await sleep(600);
            holeTypeLabel = holeTypeControl.label;
          }

          // 4. optionally select the requested termination (never guessed)
          let terminationLabel: string | null = null;
          if (termination !== undefined) {
            const terminationControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
                const needle = ${JSON.stringify(termination.toLowerCase())};
                const named = els.filter(el => hay(el).includes(needle));
                const best = named[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (!terminationControl || !terminationControl.x || !terminationControl.y) {
              throw new OnshapeError('not_supported', `Could not locate a termination control matching "${termination}" in the live DOM. Refusing to commit an unverified termination.`, undefined, 'Inspect the open hole dialog — the requested termination may need a radio/menu item the browser cannot resolve — or omit "termination" to use the UI default.');
            }
            await shimAny.clickAt(terminationControl.x, terminationControl.y);
            await sleep(600);
            terminationLabel = terminationControl.label;
          }

          // 5. find the diameter field and type the diameter via CDP key events
          const diameterField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /diameter|hole/.test(hay(el)));
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!diameterField) {
            throw new OnshapeError('not_supported', 'No editable diameter field found after activating the hole control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured hole.', undefined, 'Inspect the open hole dialog (or take a screenshot) to see the expected diameter-field flow, then update the tool.');
          }
          const diameterStr = String(diameter);
          for (const ch of diameterStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type diameter character "${ch}" in "${diameterStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 6. optionally find the depth field and type the depth via CDP key events
          let depthLabel: string | null = null;
          if (depth !== undefined) {
            const depthField = await shimAny.evaluate<{ name: string } | null>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
                const best = els.find(el => /depth/.test(hay(el)));
                if (!best) return null;
                best.focus();
                return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
              })()`,
            );
            if (!depthField) {
              throw new OnshapeError('not_supported', 'No editable depth field found after configuring the hole — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured hole.', undefined, 'Inspect the open hole dialog (or take a screenshot) to see the expected depth-field flow, then update the tool.');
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
            depthLabel = depthField.name;
          }

          // 7. commit OK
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the hole flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 8. verify the feature tree shows a new feature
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
            throw new OnshapeError('not_supported', `Hole committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the hole may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the hole dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, holeLabel: hole.label, diameterName: diameterField.name, holeTypeLabel, terminationLabel, depthLabel };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `hole: diameter ${diameter}${depth !== undefined ? `, depth ${depth}` : ''} on ${plane} plane (via hole control "${applied.holeLabel}", diameter typed into "${applied.diameterName}"${applied.holeTypeLabel ? `, hole type "${applied.holeTypeLabel}"` : ''}${applied.terminationLabel ? `, termination "${applied.terminationLabel}"` : ''}${applied.depthLabel ? `, depth typed into "${applied.depthLabel}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_boolean',
      description:
        'Apply a BOOLEAN (union / subtract / intersect) to an EXISTING solid body in the current Part Studio via CDP — this drives an existing 3D feature in the UI; it does not create a new part and does not draw anything (an existing part must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top", operation in union|subtract|intersect, optional targetLabel) → verify the target exists in the feature tree (DOM) → click the target → click the Boolean control (resolved empirically from the live DOM — /boolean|union|subtract|intersect/i, never guessed) → configure the requested operation (resolved from the live DOM — never guessed) → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing 3D feature via CDP: the tree click, the Boolean control, the operation control and the OK commit are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a boolean operation is applied to the body (exact target/scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the target cannot be verified, no Boolean control is found, the requested operation cannot be verified, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the boolean flow does not re-create the part.',
          },
          operation: {
            type: 'string',
            enum: ['union', 'subtract', 'intersect'],
            description: 'Boolean operation to configure ("union" | "subtract" | "intersect"). A matching operation control is resolved from the live DOM after the Boolean control is activated and clicked; if no such control is found the tool fails honestly (not_supported) rather than committing an unverified operation.',
          },
          targetLabel: {
            type: 'string',
            description: 'Optional target feature/edge to boolean (a label as it appears in the live UI). When omitted, the currently selected feature in the feature tree is targeted and the tool fails honestly if no target is selectable.',
          },
        },
        required: ['plane', 'operation'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const operation = asString(args.operation, 'operation');
        if (!['union', 'subtract', 'intersect'].includes(operation)) {
          throw new OnshapeError('validation', `Unsupported operation "${operation}"`, undefined, 'Use "union", "subtract" or "intersect".');
        }
        const targetLabel = args.targetLabel !== undefined ? asString(args.targetLabel, 'targetLabel') : undefined;

        // 0. verify the target exists — best-effort target/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; target: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(targetLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(targetLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(targetLabel ?? '')}, target: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, target: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (targetLabel) {
            throw new OnshapeError('not_supported', `Could not resolve target "${targetLabel}" in the live DOM — the target-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the target label as it appears in the UI, or omit targetLabel and select the target feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No targetLabel provided and no feature is selected in the feature tree — pass "targetLabel" or select the target feature first', undefined, 'Select the body to boolean in the feature tree, or pass its target as "targetLabel", then retry.');
        }
        const targetName = target.name;
        const targetEdge = target.target;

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

          // 2. click the target (edge/feature) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the Boolean control (never guessed)
          const booleanCtl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /boolean|union|subtract|intersect/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!booleanCtl || !booleanCtl.x || !booleanCtl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Boolean control — no button/menu item matching /boolean|union|subtract|intersect/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (boolean toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(booleanCtl.x, booleanCtl.y);
          await sleep(1200);

          // 4. configure the requested operation (never guessed)
          const operationControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const needle = ${JSON.stringify(operation.toLowerCase())};
              const named = els.filter(el => hay(el).includes(needle));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!operationControl || !operationControl.x || !operationControl.y) {
            throw new OnshapeError('not_supported', `Could not locate an operation control matching "${operation}" in the live DOM. Refusing to commit an unverified operation.`, undefined, 'Inspect the open boolean dialog — the requested operation may need a radio/menu item the browser cannot resolve — then update the tool.');
          }
          await shimAny.clickAt(operationControl.x, operationControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the boolean flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Boolean committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the boolean may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the boolean dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, booleanLabel: booleanCtl.label, operationLabel: operationControl.label };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `boolean: ${targetEdge ? `target "${targetName}"` : `feature "${targetName}"`} — ${operation} on ${plane} plane (via boolean control "${applied.booleanLabel}", operation "${applied.operationLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_mirror',
      description:
        'Apply a MIRROR to an EXISTING solid body in the current Part Studio via CDP — this drives an existing 3D feature in the UI; it does not create a new part and does not draw anything (an existing part must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top" — the required mirror axis/plane source; only "top" is best-effort verified) → verify the target exists in the feature tree (DOM) → click the target → click the Mirror control (resolved empirically from the live DOM — /mirror/i, never guessed) → configure the mirror plane/axis best-effort (resolved from the live DOM — never guessed) → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing 3D feature via CDP: the tree click, the Mirror control, the plane/axis control and the OK commit are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a mirror is applied to the body (exact plane/axis and scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the target cannot be verified, no Mirror control is found, the mirror plane/axis cannot be verified, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Mirror plane source the target part mirrors across (only "top" verified). The 3D mirror needs a mirror axis/plane source (e.g. the Top datum plane); only "top" is best-effort supported — any other source is not supported and fails honestly. Used for confirmation text and validation — the mirror flow does not re-create the part.',
          },
          targetLabel: {
            type: 'string',
            description: 'Optional target feature to mirror (a label as it appears in the live UI). When omitted, the currently selected feature in the feature tree is targeted and the tool fails honestly if no target is selectable.',
          },
        },
        required: ['plane'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — the 3D mirror needs a mirror axis/plane source and only the Top source is best-effort supported — use the default view and an existing part on the Top plane.');
        }
        const targetLabel = args.targetLabel !== undefined ? asString(args.targetLabel, 'targetLabel') : undefined;

        // 0. verify the target exists — best-effort target/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; target: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(targetLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(targetLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(targetLabel ?? '')}, target: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, target: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (targetLabel) {
            throw new OnshapeError('not_supported', `Could not resolve target "${targetLabel}" in the live DOM — the target-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the target label as it appears in the UI, or omit targetLabel and select the target feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No targetLabel provided and no feature is selected in the feature tree — pass "targetLabel" or select the target feature first', undefined, 'Select the body to mirror in the feature tree, or pass its target as "targetLabel", then retry.');
        }
        const targetName = target.name;
        const targetEdge = target.target;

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

          // 2. click the target (edge/feature) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the Mirror control (never guessed)
          const mirrorCtl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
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
          if (!mirrorCtl || !mirrorCtl.x || !mirrorCtl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Mirror control — no button/menu item matching /mirror/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (mirror toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(mirrorCtl.x, mirrorCtl.y);
          await sleep(1200);

          // 4. configure the mirror plane/axis best-effort (never guessed)
          const planeAxisControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const needle = ${JSON.stringify(plane.toLowerCase())};
              const named = els.filter(el => hay(el).includes(needle));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!planeAxisControl || !planeAxisControl.x || !planeAxisControl.y) {
            throw new OnshapeError('not_supported', `Could not locate a plane/axis control matching "${plane}" in the live DOM — the 3D mirror needs a mirror axis/plane source and only "top" is verified. Refusing to commit an unverified plane/axis.`, undefined, 'Inspect the open mirror dialog — the mirror plane/axis control may be a button/radio the browser cannot resolve — then update the tool.');
          }
          await shimAny.clickAt(planeAxisControl.x, planeAxisControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the mirror flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Mirror committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the mirror may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the mirror dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, mirrorLabel: mirrorCtl.label, planeAxisLabel: planeAxisControl.label };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `mirror: ${targetEdge ? `target "${targetName}"` : `feature "${targetName}"`} — ${plane} plane source (via mirror control "${applied.mirrorLabel}", plane/axis "${applied.planeAxisLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_move_face',
      description:
        'Move an EXISTING face on the current Part Studio via CDP — best-effort drive of an existing solid body (does not create a new part and does not draw anything — an existing part must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top" — only "top" verified; only axis translation x/y/z is best-effort supported — rotation and offset are NOT supported by this tool) → verify the target exists in the feature tree (DOM) → click the target → click the Move Face control (resolved empirically from the live DOM — /move.?face/i, never guessed) → configure translation (axis control and amount field, both resolved from live DOM — never guessed) → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing 3D feature via CDP: the tree click, the Move Face control, the axis/amount controls and the OK commit are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a face is moved (exact axis/scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort and honest: only axis translation is supported (this tool has no moveAxis parameter — rotation and offset modes are refused honestly, not approximated); if the Move Face control, the axis control or the amount field cannot be resolved, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the move-face flow does not re-create the part.',
          },
          targetLabel: {
            type: 'string',
            description: 'Optional target feature/face to move (a label as it appears in the live UI). When omitted, the currently selected feature in the feature tree is targeted and the tool fails honestly if no target is selectable.',
          },
          axis: {
            type: 'string',
            enum: ['x', 'y', 'z'],
            description: 'Translation axis (x/y/z) — only axis translation is best-effort supported. Rotation and offset modes are NOT supported by this tool (no moveAxis parameter) and are refused honestly. Defaults to "z".',
          },
          amount: {
            type: 'number',
            description: 'Translation amount (finite, non-zero number; e.g. 5). Typed via CDP key events into the live amount field — only when a field exists; if no editable amount field is found the tool fails honestly rather than guessing.',
          },
        },
        required: ['plane'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const targetLabel = args.targetLabel !== undefined ? asString(args.targetLabel, 'targetLabel') : undefined;
        const axisRaw = args.axis !== undefined ? asString(args.axis, 'axis') : undefined;
        const axis = axisRaw ?? 'z';
        if (!['x', 'y', 'z'].includes(axis)) {
          throw new OnshapeError('validation', `Unsupported axis "${axis}"`, undefined, 'Only x/y/z translation is best-effort supported — rotation and offset are NOT supported by this tool.');
        }
        if (args.amount === undefined) {
          throw new OnshapeError('validation', 'Missing "amount" — this tool only performs axis translation and requires a finite, non-zero amount', undefined, 'Provide "amount" (and optionally "axis", defaulting to "z"). Rotation and offset are not supported by this tool.');
        }
        const amount = asNumber(args.amount, 'amount');
        if (amount === 0) {
          throw new OnshapeError('validation', 'amount must be non-zero', undefined, 'Use a non-zero translation amount, e.g. 5.');
        }

        // 0. verify the target exists — best-effort target/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; target: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(targetLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(targetLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(targetLabel ?? '')}, target: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, target: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (targetLabel) {
            throw new OnshapeError('not_supported', `Could not resolve target "${targetLabel}" in the live DOM — the target-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the target label as it appears in the UI, or omit targetLabel and select the target feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No targetLabel provided and no feature is selected in the feature tree — pass "targetLabel" or select the target feature first', undefined, 'Select the face/feature to move in the feature tree, or pass its label as "targetLabel", then retry.');
        }
        const targetName = target.name;
        const targetIsLabeled = target.target;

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

          // 2. click the target (feature/face) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the Move Face control (never guessed)
          const moveFace = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /move.?face/i.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!moveFace || !moveFace.x || !moveFace.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Move Face control — no button/menu item matching /move.?face/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (move-face toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(moveFace.x, moveFace.y);
          await sleep(1200);

          // 4. configure the translation — resolve + click the axis control (best-effort, never guessed)
          const axisControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(axis)};
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="radio"], label, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const re = new RegExp('(^|[^a-z0-9])' + needle + '([^a-z0-9]|$)', 'i');
              const named = els.filter(el => { const h = hay(el); return h.length <= 60 && re.test(h); });
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!axisControl || !axisControl.x || !axisControl.y) {
            throw new OnshapeError('not_supported', `Could not locate an axis control for "${axis}" in the live DOM — the Move Face dialog may not expose the axis in the browser. Refusing to commit an unverified axis.`, undefined, 'Inspect the open move-face dialog — the axis control may be a button/radio the browser cannot resolve — then update the tool.');
          }
          await shimAny.clickAt(axisControl.x, axisControl.y);
          await sleep(600);

          // 5. find the amount field and type the amount via CDP key events
          const amountField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /translate|amount|distance|value|move|offset/.test(hay(el)));
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!amountField) {
            throw new OnshapeError('not_supported', 'No editable amount field found after activating the Move Face control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured move.', undefined, 'Inspect the open move-face dialog (or take a screenshot) to see the expected amount-field flow, then update the tool.');
          }
          const amountStr = String(amount);
          for (const ch of amountStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type amount character "${ch}" in "${amountStr}"`, undefined, 'Use a plain decimal number such as 5 or 2.5.');
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 6. commit OK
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the move-face flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 7. verify the feature tree shows a new feature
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
            throw new OnshapeError('not_supported', `Move Face committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the move may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the move-face dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, moveFaceLabel: moveFace.label, axisLabel: axisControl.label, amountName: amountField.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `move face: ${targetIsLabeled ? `target "${targetName}"` : `feature "${targetName}"`} — ${axis} axis translation by ${amount} on ${plane} plane (via move-face control "${applied.moveFaceLabel}", axis "${applied.axisLabel}", amount typed into "${applied.amountName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided). Note: rotation/offset are NOT supported by this tool.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_plane',
      description:
        'Create a NEW construction plane in the current Part Studio via CDP — this is the CONSTRUCTION plane tool (creates a new datum plane from an existing source), NOT the sketch-on-plane tool (which draws a sketch on an existing plane). ' +
        'Flow: validate (plane="top" — only "top" verified) → verify the target (source feature/face/edge) exists in the feature tree (DOM) → click the target → click the Plane control (resolved empirically from the live DOM — /plane/i, never guessed) → configure the plane source (resolved from the live DOM — best-effort, never guessed) → commit OK → verify a new plane in the feature tree (or honestly report that the plane creation is NOT verifiable from the browser) → screenshot. ' +
        'This is a best-effort drive of an existing part via CDP: the tree click, the Plane control and the plane-source control are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a construction plane is created (exact plane source NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the source/target cannot be verified, the Plane control or plane-source control cannot be found, the OK commit cannot be found, or the plane creation cannot be verified, the tool fails honestly (not_supported) and does NOT claim a verified plane.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the construction-plane flow does not re-create the part.',
          },
          sourceLabel: {
            type: 'string',
            description: 'Optional label of the source feature/face/edge to create the plane from (a label as it appears in the live UI). When omitted, the currently selected feature in the feature tree is the target and the tool fails honestly if no target is selectable.',
          },
        },
        required: ['plane'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const sourceLabel = args.sourceLabel !== undefined ? asString(args.sourceLabel, 'sourceLabel') : undefined;

        // 0. verify the target exists — best-effort source/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; source: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(sourceLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(sourceLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(sourceLabel ?? '')}, source: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, source: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (sourceLabel) {
            throw new OnshapeError('not_supported', `Could not resolve source "${sourceLabel}" in the live DOM — the target-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the source label as it appears in the UI, or omit sourceLabel and select the source feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No sourceLabel provided and no feature is selected in the feature tree — pass "sourceLabel" or select the source feature first', undefined, 'Select the feature/face/edge to create the plane from in the feature tree, or pass its label as "sourceLabel", then retry.');
        }
        const targetName = target.name;
        const targetIsSource = target.source;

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

          // 2. click the target (feature/face/edge) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the Plane control (never guessed)
          const planeControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /plane/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!planeControl || !planeControl.x || !planeControl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Plane control — no button/menu item matching /plane/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (Plane toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(planeControl.x, planeControl.y);
          await sleep(1200);

          // 4. configure the plane source — best-effort, resolve from the live DOM (never guessed)
          const sourceControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="radio"], label, [aria-label], select')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => { const h = hay(el); return /\\b(source|from|origin)\\b/.test(h) && !/plane/.test(h); });
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!sourceControl || !sourceControl.x || !sourceControl.y) {
            throw new OnshapeError('not_supported', 'Could not locate a plane-source control in the live DOM — the plane source is not configurable from the browser. Refusing to commit an unconfigured plane.', undefined, 'Inspect the open plane dialog (or take a screenshot) to see the expected source-selection flow, then update the tool.');
          }
          await shimAny.clickAt(sourceControl.x, sourceControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the plane flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify a new plane feature in the tree (honest about the limits)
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
          const planeFeature = newFeatures.find((f) => /plane/i.test(f.name));
          if (!planeFeature) {
            throw new OnshapeError('not_supported', `Plane committed but the plane creation is NOT verifiable from the browser — no new plane feature in the feature tree (before: ${before.length}, after: ${after.length}). Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the plane dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, planeControlLabel: planeControl.label, sourceControlLabel: sourceControl.label, planeName: planeFeature.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `plane: ${targetIsSource ? `source "${targetName}"` : `target "${targetName}"`} — construction plane created on ${plane} plane (via Plane control "${applied.planeControlLabel}", source control "${applied.sourceControlLabel}") — new feature in feature tree: "${applied.planeName}" (screenshot provided). Note: the exact plane source is NOT verifiable from the browser.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_loft',
      description:
        'Loft a profile along a sequence of profiles (optionally with guide curves) — creates a swept solid between ordered sketch profiles.',
      inputSchema: {
        type: 'object',
        properties: {
          profiles: {
            type: 'string',
            description: 'Label of the first ordered sketch that is the start-profile (required). Resolved from the live feature tree by label — never guessed.',
          },
          endProfiles: {
            type: 'array',
            items: { type: 'string' },
            minItems: 2,
            description: 'Ordered profiles used after the start-profile (required, at least 2). Resolved from the live feature tree in order — never guessed.',
          },
          guideCurves: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional guide curves (labels as they appear in the live UI), resolved from the live feature tree in order — never guessed.',
          },
        },
        required: ['profiles', 'endProfiles'],
      },
      handler: async (args) => {
        const startProfile = asString(args.profiles, 'profiles');
        if (!Array.isArray(args.endProfiles)) {
          throw new OnshapeError('validation', 'endProfiles must be an array of strings', undefined, 'Pass the ordered subsequent profiles as an array of at least 2 labels.');
        }
        const endProfiles: string[] = [];
        for (let i = 0; i < args.endProfiles.length; i++) {
          endProfiles.push(asString(args.endProfiles[i], `endProfiles[${i}]`));
        }
        if (endProfiles.length < 2) {
          throw new OnshapeError('validation', `endProfiles must contain at least 2 profiles, got ${endProfiles.length}`, undefined, 'Pass the ordered profiles after the start-profile (at least 2).');
        }
        const guideCurves: string[] = [];
        if (args.guideCurves !== undefined) {
          if (!Array.isArray(args.guideCurves)) {
            throw new OnshapeError('validation', 'guideCurves must be an array of strings', undefined, 'Pass guide curves as an array of labels.');
          }
          for (let i = 0; i < args.guideCurves.length; i++) {
            guideCurves.push(asString(args.guideCurves[i], `guideCurves[${i}]`));
          }
        }
        const allProfiles = [startProfile, ...endProfiles];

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

          // 2. find the Loft icon — DOM probe, never guessed
          const loft = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /loft/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );

          let loftLabel: string | null = null;
          if (loft && loft.x && loft.y) {
            loftLabel = loft.label;
            await shimAny.clickAt(loft.x, loft.y);
            await sleep(1500);
          } else {
            // Keyboard-shortcut fallback — resolved live from the v14 keyboardshortcuts API (never guessed)
            const uid = process.env.ONSHAPE_USER_ID;
            if (!uid) {
              throw new OnshapeError('not_supported', 'Could not locate the Loft icon in the live DOM — no button/menu item matching /loft/i was found in the Feature toolbar. Refusing to guess a shortcut.', undefined, 'Inspect the Feature toolbar (Loft icon) or take a screenshot to see the expected flow, then update the tool. Set ONSHAPE_USER_ID to also try the live v14 keyboardshortcuts API.');
            }
            const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string }> }>(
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
                      if (typeof v === 'string' && /loft/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v });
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
              throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve a Loft shortcut (${res.error}) — the Loft icon could not be located honestly. Refusing to guess.`, undefined, 'Retry from a logged-in tab on the sandbox document, or inspect the Feature toolbar and update the tool.');
            }
            const loftShortcut = res?.candidates?.[0] ?? null;
            if (!loftShortcut) {
              throw new OnshapeError('not_supported', 'Could not locate the Loft icon in the live DOM and the v14 keyboardshortcuts API returned no loft shortcut — no button/menu item matching /loft/i was found. Refusing to guess.', undefined, 'Inspect the Feature toolbar (Loft icon) or take a screenshot to see the expected flow, then update the tool.');
            }
            loftLabel = `v14 shortcut ${loftShortcut.code}`;
            await shimAny.pressKey(loftShortcut.code, keyCharForCode(loftShortcut.code));
            await sleep(1500);
          }

          // 3. select the start profile + subsequent profiles in order (live-DOM resolution by label — never guessed)
          const selectProfile = async (label: string, kind: 'profile' | 'guide'): Promise<string> => {
            const el = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || '').trim() || (i.textContent || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!el || !el.x || !el.y) {
              throw new OnshapeError('not_supported', `Could not locate ${kind === 'guide' ? 'guide curve' : 'profile'} "${label}" in the live DOM — the profile-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, `Take a screenshot to confirm the ${kind === 'guide' ? 'guide curve' : 'profile'} label as it appears in the feature tree, then retry.`);
            }
            await shimAny.clickAt(el.x, el.y);
            await sleep(800);
            return el.name;
          };

          const selectedProfiles: string[] = [];
          for (const label of allProfiles) selectedProfiles.push(await selectProfile(label, 'profile'));
          const selectedGuides: string[] = [];
          for (const label of guideCurves) selectedGuides.push(await selectProfile(label, 'guide'));

          // 4. COMMIT via the checkmark/OK control (never guessed)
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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Loft flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 5. verify a new feature appeared in the feature tree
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
            throw new OnshapeError('not_supported', `Loft committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the loft dialog needs a different commit control, update the tool.');
          }

          return { newFeatures, loftLabel, selectedProfiles, selectedGuides };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `loft: ${applied.selectedProfiles[0]} → ${applied.selectedProfiles.slice(1).join(' → ')}${applied.selectedGuides.length ? ` with guide curve(s): ${applied.selectedGuides.join(', ')}` : ''} (via Loft control "${applied.loftLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },

    {
      name: 'create_sweep',
      description: 'Sweep a profile along a path — creates a swept solid.',
      inputSchema: {
        type: 'object',
        properties: {
          profile: {
            type: 'string',
            description: 'Label of the profile sketch/region to sweep (required). Resolved from the live feature tree by label — never guessed.',
          },
          path: {
            type: 'string',
            description: 'Label of the path curve/edge to sweep along (required). Resolved from the live feature tree by label — never guessed.',
          },
          keepProfileOrientation: {
            type: 'boolean',
            description: 'Whether to keep the profile orientation along the path (default true). Best-effort: applied to the live checkbox/toggle if one is found — never guessed; if no matching checkbox is found, the option is left unchanged and reported as such.',
          },
        },
        required: ['profile', 'path'],
      },
      handler: async (args) => {
        const profile = asString(args.profile, 'profile');
        const path = asString(args.path, 'path');
        const keepProfileOrientation = args.keepProfileOrientation === undefined ? true : asBool(args.keepProfileOrientation, 'keepProfileOrientation');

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

          // 2. find the Sweep control — DOM probe, never guessed
          const sweep = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /sweep/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );

          let sweepLabel: string | null = null;
          if (sweep && sweep.x && sweep.y) {
            sweepLabel = sweep.label;
            await shimAny.clickAt(sweep.x, sweep.y);
            await sleep(1500);
          } else {
            // Keyboard-shortcut fallback — resolved live from the v14 keyboardshortcuts API (never guessed)
            const uid = process.env.ONSHAPE_USER_ID;
            if (!uid) {
              throw new OnshapeError('not_supported', 'Could not locate the Sweep control in the live DOM — no button/menu item matching /sweep/i found in the Feature toolbar. Refusing to guess a shortcut.', undefined, 'Inspect the Feature toolbar (Sweep icon) or take a screenshot to see the expected flow, then update the tool. Set ONSHAPE_USER_ID to also try the live v14 keyboardshortcuts API.');
            }
            const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string }> }>(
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
                      if (typeof v === 'string' && /sweep/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v });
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
              throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve a Sweep shortcut (${res.error}) — the Sweep control could not be located honestly. Refusing to guess.`, undefined, 'Retry from a logged-in tab on the sandbox document, or inspect the Feature toolbar and update the tool.');
            }
            const sweepShortcut = res?.candidates?.[0] ?? null;
            if (!sweepShortcut) {
              throw new OnshapeError('not_supported', 'Could not locate the Sweep control in the live DOM and the v14 keyboardshortcuts API returned no sweep shortcut — no button/menu item matching /sweep/i was found. Refusing to guess.', undefined, 'Inspect the Feature toolbar (Sweep icon) or take a screenshot to see the expected flow, then update the tool.');
            }
            sweepLabel = `v14 shortcut ${sweepShortcut.code}`;
            await shimAny.pressKey(sweepShortcut.code, keyCharForCode(sweepShortcut.code));
            await sleep(1500);
          }

          // 3. best-effort select the profile + path (live-DOM resolution by label — never guessed)
          const selectLabel = async (label: string, kind: 'profile' | 'path'): Promise<string> => {
            const el = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || '').trim() || (i.textContent || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!el || !el.x || !el.y) {
              const kindLabel = kind === 'path' ? 'path curve/edge' : 'profile';
              throw new OnshapeError('not_supported', `Could not locate ${kindLabel} "${label}" in the live DOM — the profile/path-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, `Take a screenshot to confirm the ${kindLabel} label as it appears in the feature tree, then retry.`);
            }
            await shimAny.clickAt(el.x, el.y);
            await sleep(800);
            return el.name;
          };

          const selectedProfile = await selectLabel(profile, 'profile');
          const selectedPath = await selectLabel(path, 'path');

          // 4. best-effort apply the keep-profile-orientation option (live checkbox/toggle — never guessed)
          const orientation = await shimAny.evaluate<{ found: boolean; checked: boolean; toggled: boolean; label: string } | undefined>(
            `(() => {
              const els = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"], [role="switch"]')];
              const labelOf = (el) => {
                const parts = [];
                const id = el.id;
                if (id) {
                  const lab = document.querySelector('label[for="' + CSS.escape(id) + '"]');
                  if (lab) parts.push(lab.textContent);
                }
                const wrap = el.closest('label');
                if (wrap) parts.push(wrap.textContent);
                parts.push(el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('name'));
                const labelledBy = el.getAttribute('aria-labelledby');
                if (labelledBy) {
                  const ref = document.getElementById(labelledBy);
                  if (ref) parts.push(ref.textContent);
                }
                return parts.filter(Boolean).join(' ').trim().toLowerCase();
              };
              const isChecked = (el) => el.type === 'checkbox' ? !!el.checked : el.getAttribute('aria-checked') === 'true';
              const best = els.find(el => /orientation|keep.?profile|profile.?orientation/.test(labelOf(el)));
              if (!best) return { found: false, checked: false, toggled: false, label: '' };
              const was = isChecked(best);
              let toggled = false;
              if (was !== ${JSON.stringify(keepProfileOrientation)}) {
                best.click();
                toggled = true;
              }
              const after = isChecked(best);
              return { found: true, checked: after, toggled, label: labelOf(best).slice(0, 80) };
            })()`,
          );

          // 5. COMMIT via the checkmark/OK control (never guessed)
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
              const rect = el.getBoundingClientRect();
              if (rect.width < 5) return null;
              return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Sweep flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify a new feature appeared in the feature tree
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
            throw new OnshapeError('not_supported', `Sweep committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Sweep dialog needs a different commit control, update the tool.');
          }

          return { newFeatures, sweepLabel, selectedProfile, selectedPath, orientation };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        const orientText = applied.orientation?.found
          ? `keep-profile-orientation: ${applied.orientation.checked ? 'on' : 'off'}${applied.orientation.toggled ? ' (toggled)' : ' (unchanged)'}`
          : 'keep-profile-orientation: no matching checkbox/toggle found in the live UI (left unchanged)';
        content.push({
          type: 'text',
          text: `sweep: ${applied.selectedProfile} → ${applied.selectedPath} (via Sweep control "${applied.sweepLabel}") — ${orientText} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },

    {
      name: 'create_enclose',
      description:
        'Enclose a region from selected faces/surfaces — creates material between them.',
      inputSchema: {
        type: 'object',
        properties: {
          faces: {
            type: 'array',
            items: { type: 'string' },
            minItems: 2,
            description: 'Labels of faces/surfaces that enclose the region (required, at least 2). Resolved from the live DOM by label — never guessed.',
          },
        },
        required: ['faces'],
      },
      handler: async (args) => {
        const faces = asStringArray(args.faces, 'faces');
        for (let i = 0; i < faces.length; i++) {
          const face = faces[i];
          if (!face || !face.trim()) {
            throw new OnshapeError('validation', `faces[${i}] must be a non-empty string`, undefined, 'Pass face/surface labels as non-empty strings.');
          }
        }
        if (faces.length < 2) {
          throw new OnshapeError('validation', `faces must contain at least 2 faces, got ${faces.length}`, undefined, 'Pass at least 2 face/surface labels that enclose the region.');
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

          // 2. find the Enclose control — live DOM probe, never guessed
          const enclose = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /enclose/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );

          let encloseLabel: string | null = null;
          if (enclose && enclose.x && enclose.y) {
            encloseLabel = enclose.label;
            await shimAny.clickAt(enclose.x, enclose.y);
            await sleep(1500);
          } else {
            // Keyboard-shortcut fallback — resolved live from the v14 keyboardshortcuts API (never guessed)
            const uid = process.env.ONSHAPE_USER_ID;
            if (!uid) {
              throw new OnshapeError('not_supported', 'Could not locate the Enclose control in the live DOM — no button/menu item matching /enclose/i was found in the Feature toolbar. Refusing to guess a shortcut.', undefined, 'Inspect the Feature toolbar (Enclose button) or take a screenshot to see the expected flow, then update the tool. Set ONSHAPE_USER_ID to also try the live v14 keyboardshortcuts API.');
            }
            const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string }> }>(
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
                      if (typeof v === 'string' && /enclose/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v });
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
              throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve an Enclose shortcut (${res.error}) — the Enclose control could not be located honestly. Refusing to guess.`, undefined, 'Retry from a logged-in tab on the sandbox document, or inspect the Feature toolbar and update the tool.');
            }
            const encloseShortcut = res?.candidates?.[0] ?? null;
            if (!encloseShortcut) {
              throw new OnshapeError('not_supported', 'Could not locate the Enclose control in the live DOM and the v14 keyboardshortcuts API returned no enclose shortcut — no button/menu item matching /enclose/i was found. Refusing to guess.', undefined, 'Inspect the Feature toolbar (Enclose button) or take a screenshot to see the expected flow, then update the tool.');
            }
            encloseLabel = `v14 shortcut ${encloseShortcut.code}`;
            await shimAny.pressKey(encloseShortcut.code, keyCharForCode(encloseShortcut.code));
            await sleep(1500);
          }

          // 3. select the faces in order (live-DOM resolution by label — never guessed)
          const selectFace = async (label: string): Promise<string> => {
            const el = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!el || !el.x || !el.y) {
              throw new OnshapeError('not_supported', `Could not locate face "${label}" in the live DOM — the face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
            }
            await shimAny.clickAt(el.x, el.y);
            await sleep(800);
            return el.name;
          };

          const selectedFaces: string[] = [];
          for (const label of faces) selectedFaces.push(await selectFace(label));

          // 4. COMMIT via the checkmark/OK control (never guessed)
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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Enclose flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 5. verify a new feature appeared in the feature tree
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
            throw new OnshapeError('not_supported', `Enclose committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Enclose dialog needs a different commit control, update the tool.');
          }

          return { newFeatures, encloseLabel, selectedFaces };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `enclose: ${applied.selectedFaces.join(', ')} (via Enclose control "${applied.encloseLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },

    {
      name: 'create_rib',
      description:
        'Create a RIB along a sketch curve — adds a uniform-thickness wall. ' +
        'Flow: validate (curveLabel required, thickness>0) → click the Rib control (resolved empirically from the live DOM — never guessed) → select the sketch curve (resolved from the live DOM by label — never guessed) → enter the thickness (typed via CDP key events into the live thickness field) → commit OK → verify a new feature in the feature tree → screenshot. ' +
        'This is a best-effort drive of the current Part Studio via CDP: the Rib control, the curve selection and the thickness field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a rib is created along the curve (exact rib scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the Rib control cannot be found, no editable thickness field exists, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          curveLabel: {
            type: 'string',
            description: 'Label of the sketch curve along which the rib is created (required). Resolved from the live DOM by label — never guessed.',
          },
          thickness: {
            type: 'number',
            description: 'Rib thickness in inches (must be > 0; e.g. 2). Typed via CDP key events into the live thickness field — only when a field exists; if no editable thickness field is found the tool fails honestly rather than guessing.',
          },
        },
        required: ['curveLabel', 'thickness'],
      },
      handler: async (args) => {
        const curveLabel = asString(args.curveLabel, 'curveLabel');
        const thickness = asNumber(args.thickness, 'thickness', { positive: true });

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

          // 2. find the Rib control — DOM probe, never guessed
          const rib = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /rib/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );

          let ribLabel: string | null = null;
          if (rib && rib.x && rib.y) {
            ribLabel = rib.label;
            await shimAny.clickAt(rib.x, rib.y);
            await sleep(1500);
          } else {
            // Keyboard-shortcut fallback — resolved live from the v14 keyboardshortcuts API (never guessed)
            const uid = process.env.ONSHAPE_USER_ID;
            if (!uid) {
              throw new OnshapeError('not_supported', 'Could not locate the Rib control in the live DOM — no button/menu item matching /rib/i found in the Feature toolbar. Refusing to guess a shortcut.', undefined, 'Inspect the Feature toolbar (Rib icon) or take a screenshot to see the expected flow, then update the tool. Set ONSHAPE_USER_ID to also try the live v14 keyboardshortcuts API.');
            }
            const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string }> }>(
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
                      if (typeof v === 'string' && /rib/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v });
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
              throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve a Rib shortcut (${res.error}) — the Rib control could not be located honestly. Refusing to guess.`, undefined, 'Retry from a logged-in tab on the sandbox document, or inspect the Feature toolbar and update the tool.');
            }
            const ribShortcut = res?.candidates?.[0] ?? null;
            if (!ribShortcut) {
              throw new OnshapeError('not_supported', 'Could not locate the Rib control in the live DOM and the v14 keyboardshortcuts API returned no rib shortcut — no button/menu item matching /rib/i was found. Refusing to guess.', undefined, 'Inspect the Feature toolbar (Rib icon) or take a screenshot to see the expected flow, then update the tool.');
            }
            ribLabel = `v14 shortcut ${ribShortcut.code}`;
            await shimAny.pressKey(ribShortcut.code, keyCharForCode(ribShortcut.code));
            await sleep(1500);
          }

          // 3. select the sketch curve (live-DOM resolution by label — never guessed)
          const curveEl = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(curveLabel)}.toLowerCase();
              const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
              const exact = items.find(i => nameOf(i).toLowerCase() === needle);
              const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
            })()`,
          );
          if (!curveEl || !curveEl.x || !curveEl.y) {
            throw new OnshapeError('not_supported', `Could not locate sketch curve "${curveLabel}" in the live DOM — the curve-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the sketch curve label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(curveEl.x, curveEl.y);
          await sleep(800);

          // 4. find the thickness field and type the thickness via CDP key events
          const thicknessField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /thickness/.test(hay(el)));
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!thicknessField) {
            throw new OnshapeError('not_supported', 'No editable thickness field found after activating the Rib control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured rib.', undefined, 'Inspect the open Rib dialog (or take a screenshot) to see the expected thickness-field flow, then update the tool.');
          }
          const thicknessStr = String(thickness);
          for (const ch of thicknessStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type thickness character "${ch}" in "${thicknessStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 5. COMMIT via the checkmark/OK control (never guessed)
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
              const rect = el.getBoundingClientRect();
              if (rect.width < 5) return null;
              return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Rib flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify a new feature appeared in the feature tree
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
            throw new OnshapeError('not_supported', `Rib committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Rib dialog needs a different commit control, update the tool.');
          }

          return { newFeatures, ribLabel, selectedCurve: curveEl.name, thicknessName: thicknessField.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `rib: thickness ${thickness} in along curve "${applied.selectedCurve}" (via Rib control "${applied.ribLabel}", typed into "${applied.thicknessName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_wrap',
      description: 'Wrap a face/entity around a cylinder or cone surface.',
      inputSchema: {
        type: 'object',
        properties: {
          faceLabel: {
            type: 'string',
            description: 'Label of the face/entity to wrap (required). Resolved from the live DOM by label — never guessed.',
          },
          axis: {
            type: 'string',
            enum: ['x', 'y', 'z'],
            description: 'Axis to wrap around (x/y/z). The axis control is resolved from the live DOM — never guessed. Defaults to "x".',
          },
        },
        required: ['faceLabel'],
      },
      handler: async (args) => {
        const faceLabel = asString(args.faceLabel, 'faceLabel');
        const axisRaw = args.axis !== undefined ? asString(args.axis, 'axis') : undefined;
        const axis = axisRaw ?? 'x';
        if (!['x', 'y', 'z'].includes(axis)) {
          throw new OnshapeError('validation', `Unsupported axis "${axis}"`, undefined, 'Only x/y/z is supported — pick the axis to wrap around.');
        }

        // 0. verify the face/entity exists — resolved from the live DOM by label (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; x: number; y: number } | null>(
          `(() => {
            const needle = ${JSON.stringify(faceLabel)}.toLowerCase();
            const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
            const el = els.find(el => {
              const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
              return t.includes(needle);
            });
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name: ${JSON.stringify(faceLabel)}, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          throw new OnshapeError('not_supported', `Could not resolve face "${faceLabel}" in the live DOM — the face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
        }
        const targetName = target.name;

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

          // 2. click the target (face/entity) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the Wrap control (never guessed)
          const wrap = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /wrap/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!wrap || !wrap.x || !wrap.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Wrap control — no button/menu item matching /wrap/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (wrap toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(wrap.x, wrap.y);
          await sleep(1200);

          // 4. select the axis control (best-effort, never guessed)
          const axisControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(axis)};
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="radio"], label, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const re = new RegExp('(^|[^a-z0-9])' + needle + '([^a-z0-9]|$)', 'i');
              const named = els.filter(el => { const h = hay(el); return h.length <= 60 && re.test(h); });
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!axisControl || !axisControl.x || !axisControl.y) {
            throw new OnshapeError('not_supported', `Could not locate an axis control for "${axis}" in the live DOM — the Wrap dialog may not expose the axis in the browser. Refusing to commit an unverified axis.`, undefined, 'Inspect the open wrap dialog — the axis control may be a button/radio the browser cannot resolve — then update the tool.');
          }
          await shimAny.clickAt(axisControl.x, axisControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the wrap flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Wrap committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the wrap may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the wrap dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, wrapLabel: wrap.label, axisLabel: axisControl.label };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `wrap: face "${targetName}" — ${axis} axis wrap (via Wrap control "${applied.wrapLabel}", axis "${applied.axisLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_split',
      description: 'Split a part or face along a profile/plane — trims at face boundaries.',
      inputSchema: {
        type: 'object',
        properties: {
          profileOrEntity: {
            type: 'string',
            description: 'Label of the curve/plane to split along (required). Resolved from the live DOM by label — never guessed.',
          },
          trimToFaceBoundaries: {
            type: 'boolean',
            description: 'Whether to trim the split result to face boundaries (default true). Best-effort: applied to the live checkbox/toggle if one is found — never guessed; if no matching checkbox is found, the option is left unchanged and reported as such.',
          },
        },
        required: ['profileOrEntity'],
      },
      handler: async (args) => {
        const profileOrEntity = asString(args.profileOrEntity, 'profileOrEntity');
        const trimToFaceBoundaries = args.trimToFaceBoundaries === undefined ? true : asBool(args.trimToFaceBoundaries, 'trimToFaceBoundaries');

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

          // 2. find the Split control — DOM probe, never guessed
          const split = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /split/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!split || !split.x || !split.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Split control in the live DOM — no button/menu item matching /split/i found in the Feature toolbar. Refusing to guess.', undefined, 'Inspect the Feature toolbar (Split icon) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(split.x, split.y);
          await sleep(1500);

          // 3. select the profile/curve/plane by label (live-DOM resolution by label — never guessed)
          const selected = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(profileOrEntity)}.toLowerCase();
              const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || '').trim() || (i.textContent || '').trim();
              const exact = items.find(i => nameOf(i).toLowerCase() === needle);
              const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
            })()`,
          );
          if (!selected || !selected.x || !selected.y) {
            throw new OnshapeError('not_supported', `Could not locate profile/entity "${profileOrEntity}" in the live DOM — the profile/plane-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the profile/plane label as it appears in the feature tree, then retry.');
          }
          await shimAny.clickAt(selected.x, selected.y);
          await sleep(800);

          // 4. best-effort apply the trim-to-face-boundaries option (live checkbox/toggle — never guessed)
          const trim = await shimAny.evaluate<{ found: boolean; checked: boolean; toggled: boolean; label: string } | undefined>(
            `(() => {
              const els = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"], [role="switch"]')];
              const labelOf = (el) => {
                const parts = [];
                const id = el.id;
                if (id) {
                  const lab = document.querySelector('label[for="' + CSS.escape(id) + '"]');
                  if (lab) parts.push(lab.textContent);
                }
                const wrap = el.closest('label');
                if (wrap) parts.push(wrap.textContent);
                parts.push(el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('name'));
                const labelledBy = el.getAttribute('aria-labelledby');
                if (labelledBy) {
                  const ref = document.getElementById(labelledBy);
                  if (ref) parts.push(ref.textContent);
                }
                return parts.filter(Boolean).join(' ').trim().toLowerCase();
              };
              const isChecked = (el) => el.type === 'checkbox' ? !!el.checked : el.getAttribute('aria-checked') === 'true';
              const best = els.find(el => /trim|face.?bound/.test(labelOf(el)));
              if (!best) return { found: false, checked: false, toggled: false, label: '' };
              const was = isChecked(best);
              let toggled = false;
              if (was !== ${JSON.stringify(trimToFaceBoundaries)}) {
                best.click();
                toggled = true;
              }
              const after = isChecked(best);
              return { found: true, checked: after, toggled, label: labelOf(best).slice(0, 80) };
            })()`,
          );

          // 5. COMMIT via the checkmark/OK control (never guessed)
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
              const rect = el.getBoundingClientRect();
              if (rect.width < 5) return null;
              return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Split flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify a new feature appeared in the feature tree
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
            throw new OnshapeError('not_supported', `Split committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Split dialog needs a different commit control, update the tool.');
          }

          return { newFeatures, splitLabel: split.label, selectedProfile: selected.name, trim };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        const trimText = applied.trim?.found
          ? `trim-to-face-boundaries: ${applied.trim.checked ? 'on' : 'off'}${applied.trim.toggled ? ' (toggled)' : ' (unchanged)'}`
          : 'trim-to-face-boundaries: no matching checkbox/toggle found in the live UI (left unchanged)';
        content.push({
          type: 'text',
          text: `split: ${applied.selectedProfile} (via Split control "${applied.splitLabel}") — ${trimText} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_draft',
      description:
        'Add a draft angle to one or more faces using a neutral plane or parting line. ' +
        'Flow: validate (face label required, neutral plane/face label required, angle > 0) → verify the face label resolves in the live DOM → find the Draft control (resolved empirically from the live DOM — never guessed) → click it → select the face(s) and the neutral plane/face by label (live DOM — never guessed) → enter the draft angle (typed via CDP key events into an editable angle field) → commit OK → verify a new feature in the tree → screenshot. ' +
        'Best-effort: the face/neutral-plane labels, the Draft control and the angle field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The draft flow does not re-create the part. ' +
        'Best-effort: if the face/neutral-plane labels cannot be resolved, no Draft control is found, no editable angle field exists, the OK commit cannot be found, or no new feature appears in the tree, the tool fails honestly (not_supported) and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          faceLabel: {
            type: 'string',
            description: 'Label of the face(s) to draft (required). Resolved from the live DOM by label — never guessed.',
          },
          neutralPlaneOrFace: {
            type: 'string',
            description: 'Label of the neutral plane or face for the draft direction (required). Resolved from the live DOM by label — never guessed.',
          },
          angle: {
            type: 'number',
            description: 'Draft angle in degrees (must be > 0; e.g. 5, 10). Typed via CDP key events into the live angle field — only when a field exists; if no editable angle field is found the tool fails honestly rather than guessing.',
          },
        },
        required: ['faceLabel', 'neutralPlaneOrFace', 'angle'],
      },
      handler: async (args) => {
        const faceLabel = asString(args.faceLabel, 'faceLabel');
        const neutralPlaneOrFace = asString(args.neutralPlaneOrFace, 'neutralPlaneOrFace');
        const angle = asNumber(args.angle, 'angle', { positive: true });

        // 0. verify the face exists — resolved from the live DOM by label (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; x: number; y: number } | null>(
          `(() => {
            const needle = ${JSON.stringify(faceLabel)}.toLowerCase();
            const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
            const el = els.find(el => {
              const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
              return t.includes(needle);
            });
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name: ${JSON.stringify(faceLabel)}, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          throw new OnshapeError('not_supported', `Could not resolve face "${faceLabel}" in the live DOM — the face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, or update the tool, then retry.');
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

          // 2. resolve + click the Draft control (never guessed)
          const draft = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /draft/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!draft || !draft.x || !draft.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Draft control — no button/menu item matching /draft/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (draft toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(draft.x, draft.y);
          await sleep(1200);

          // 3. select the face(s) by label (live DOM — never guessed)
          const faceSel = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(faceLabel)}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(faceLabel)}, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!faceSel || !faceSel.x || !faceSel.y) {
            throw new OnshapeError('not_supported', `Could not locate face "${faceLabel}" in the live DOM after activating the Draft control — the face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(faceSel.x, faceSel.y);
          await sleep(800);

          // 4. select the neutral plane/face by label (live DOM — never guessed)
          const planeSel = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(neutralPlaneOrFace)}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(neutralPlaneOrFace)}, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!planeSel || !planeSel.x || !planeSel.y) {
            throw new OnshapeError('not_supported', `Could not locate neutral plane/face "${neutralPlaneOrFace}" in the live DOM — the neutral plane/face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the neutral plane/face label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(planeSel.x, planeSel.y);
          await sleep(800);

          // 5. find the angle field and type the draft angle via CDP key events
          const angleField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /angle|degree|draft|twist|tilt/.test(hay(el))) || (els.length === 1 ? els[0] : null);
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!angleField) {
            throw new OnshapeError('not_supported', 'No editable angle field found after activating the Draft control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured draft.', undefined, 'Inspect the open draft dialog (or take a screenshot) to see the expected angle-field flow, then update the tool.');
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

          // 6. commit OK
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the draft flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 7. verify the feature tree shows a new feature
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
            throw new OnshapeError('not_supported', `Draft committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the draft may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the draft dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, draftLabel: draft.label, angleName: angleField.name, faceLabel: faceSel.name, planeLabel: planeSel.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `draft: face "${applied.faceLabel}" — ${angle}° draft on neutral plane/face "${applied.planeLabel}" (via Draft control "${applied.draftLabel}", angle typed into "${applied.angleName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_body_draft',
      description:
        'Apply a draft angle to a part using a parting surface and pull direction. ' +
        'Flow: validate (faceOrBodyLabel required, angle > 0) → find the Body draft control (resolved empirically from the live DOM — never guessed) → click it → select the part/face by label (live DOM — never guessed) → enter the draft angle (typed via CDP key events into an editable angle field) → commit OK → verify a new feature in the feature tree → screenshot. ' +
        'Best-effort: the Body draft control, the part/face selection and the angle field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The draft flow does not re-create the part. ' +
        'Best-effort: if the part/face label cannot be resolved, no Body draft control is found, no editable angle field exists, the OK commit cannot be found, or no new feature appears in the tree, the tool fails honestly (not_supported) and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          faceOrBodyLabel: {
            type: 'string',
            description: 'Label of the part/face to draft (required). Resolved from the live DOM by label — never guessed.',
          },
          angle: {
            type: 'number',
            description: 'Draft angle in degrees (must be > 0; e.g. 5, 10). Typed via CDP key events into the live angle field — only when a field exists; if no editable angle field is found the tool fails honestly rather than guessing.',
          },
        },
        required: ['faceOrBodyLabel', 'angle'],
      },
      handler: async (args) => {
        const faceOrBodyLabel = asString(args.faceOrBodyLabel, 'faceOrBodyLabel');
        const angle = asNumber(args.angle, 'angle', { positive: true });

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

          // 2. resolve + click the Body draft control (never guessed — prefer a body-scoped control)
          const draft = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /draft/.test(hay(el)));
              if (!named.length) return null;
              const bodyNamed = named.filter(el => /body/.test(hay(el)));
              const best = bodyNamed[0] || named[0];
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!draft || !draft.x || !draft.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Body draft control — no button/menu item matching /draft/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the Body/feature tab (Body draft control or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(draft.x, draft.y);
          await sleep(1200);

          // 3. select the part/face by label (live DOM — never guessed)
          const partOrFace = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(faceOrBodyLabel)}.toLowerCase();
              const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
              const exact = items.find(i => nameOf(i).toLowerCase() === needle);
              const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
            })()`,
          );
          if (!partOrFace || !partOrFace.x || !partOrFace.y) {
            throw new OnshapeError('not_supported', `Could not locate part/face "${faceOrBodyLabel}" in the live DOM after activating the Body draft control — the part/face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the part/face label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(partOrFace.x, partOrFace.y);
          await sleep(800);

          // 4. find the angle field and type the draft angle via CDP key events
          const angleField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /angle|degree|draft|twist|tilt/.test(hay(el))) || (els.length === 1 ? els[0] : null);
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!angleField) {
            throw new OnshapeError('not_supported', 'No editable angle field found after activating the Body draft control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured draft.', undefined, 'Inspect the open Body draft dialog (or take a screenshot) to see the expected angle-field flow, then update the tool.');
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Body draft flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Body draft committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the draft may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Body draft dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, draftLabel: draft.label, angleName: angleField.name, partOrFaceLabel: partOrFace.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `body draft: part/face "${applied.partOrFaceLabel}" — ${angle}° draft (via Body draft control "${applied.draftLabel}", angle typed into "${applied.angleName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_cap',
      description:
        'Create one or more end caps for frame segments (custom feature). ' +
        'Flow: validate (segmentLabel required — label of the frame segment to cap; side="start"|"end"|"both", default "both") → find the End cap control (resolved empirically from the live DOM — never guessed) → click it → select the segment by label (live DOM — never guessed) → select the side (live DOM — never guessed) → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of a custom feature via CDP: the End cap control, the segment selection, the side selection and the OK commit are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The End cap is a CUSTOM feature (not a built-in Part Studio feature) — it may not be reachable via built-in clicks at all. ' +
        'Side effect on the current Part Studio on success — an end cap is created on the frame segment (exact cap scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the End cap control cannot be found, the segment cannot be resolved, the side cannot be resolved, or the OK commit cannot be found, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          segmentLabel: {
            type: 'string',
            description: 'Label of the frame segment to cap (required). Resolved from the live DOM by label — never guessed.',
          },
          side: {
            type: 'string',
            enum: ['start', 'end', 'both'],
            description: 'Which end(s) of the segment to cap (optional, default "both"). Resolved from the live DOM by side control — never guessed.',
          },
        },
        required: ['segmentLabel'],
      },
      handler: async (args) => {
        const segmentLabel = asString(args.segmentLabel, 'segmentLabel');
        const sideRaw = args.side === undefined ? 'both' : args.side;
        if (typeof sideRaw !== 'string' || !['start', 'end', 'both'].includes(sideRaw)) {
          throw new OnshapeError('validation', `side must be "start", "end" or "both", got ${JSON.stringify(sideRaw)}`, undefined, 'Pass side: "start", "end" or "both" (default "both").');
        }
        const side = sideRaw as 'start' | 'end' | 'both';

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

          // 2. resolve + click the End cap control (never guessed — a custom feature, not a built-in)
          const cap = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /end.?cap/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!cap || !cap.x || !cap.y) {
            throw new OnshapeError('not_supported', 'Could not locate the End cap control — no button/menu item matching /end.?cap/i found in the live DOM. The End cap is a CUSTOM feature (not a built-in Part Studio feature) and may not be reachable via built-in clicks. Refusing to guess.', undefined, 'Inspect the Frame/segment tab (End cap control or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(cap.x, cap.y);
          await sleep(1200);

          // 3. select the frame segment by label (live DOM — never guessed)
          const segment = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(segmentLabel)}.toLowerCase();
              const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
              const exact = items.find(i => nameOf(i).toLowerCase() === needle);
              const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
            })()`,
          );
          if (!segment || !segment.x || !segment.y) {
            throw new OnshapeError('not_supported', `Could not locate frame segment "${segmentLabel}" in the live DOM after activating the End cap control — the segment-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the segment label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(segment.x, segment.y);
          await sleep(800);

          // 4. select the side (live DOM — never guessed)
          const sidePattern = side === 'both' ? '\\bboth\\b' : `\\b${side}\\b`;
          const sideControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(sidePattern)};
              const re = new RegExp(needle, 'i');
              const els = [...document.querySelectorAll('button, [role="button"], [role="radio"], [role="menuitem"], [role="tab"], label, [aria-label], input[type="radio"]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => re.test(hay(el)) && !/end.?cap/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!sideControl || !sideControl.x || !sideControl.y) {
            throw new OnshapeError('not_supported', `Could not locate a side control matching "${side}" in the live DOM after selecting the segment — the End cap side-selection flow is unreliable in the browser. Refusing to commit an unconfigured cap.`, undefined, 'Inspect the open End cap dialog (side control/radio) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(sideControl.x, sideControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the End cap flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify a new feature in the tree (honest about the limits)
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
            throw new OnshapeError('not_supported', `End cap committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the End cap is a custom feature and its creation is NOT verifiable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the End cap dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, capLabel: cap.label, segmentName: segment.name, sideLabel: sideControl.label, side };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `end cap: segment "${applied.segmentName}" (${applied.side}) — via End cap control "${applied.capLabel}", side control "${applied.sideLabel}" — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'} Note: the End cap is a custom feature — exact cap scope is NOT verifiable from the browser.`,
        });
        return { content };
      },
    },
    {
      name: 'create_face_blend',
      description:
        'Blend 2 or more faces to create a seamless transition between them.',
      inputSchema: {
        type: 'object',
        properties: {
          faceA: {
            type: 'string',
            description: 'Label of the first face to blend (required). Resolved from the live DOM by label — never guessed.',
          },
          faceB: {
            type: 'string',
            description: 'Label of the second face to blend (required). Resolved from the live DOM by label — never guessed. Must differ from faceA.',
          },
          radius: {
            type: 'number',
            description: 'Blend radius to configure (must be > 0; e.g. 2). Typed via CDP key events into the live radius field — only when a field exists; if no editable radius field is found the tool fails honestly rather than guessing.',
          },
          trim: {
            type: 'boolean',
            description: 'Whether to trim the blend result (default true). Best-effort: applied to the live checkbox/toggle if one is found — never guessed; if no matching checkbox is found, the option is left unchanged and reported as such.',
          },
        },
        required: ['faceA', 'faceB', 'radius'],
      },
      handler: async (args) => {
        const faceA = asString(args.faceA, 'faceA');
        const faceB = asString(args.faceB, 'faceB');
        if (faceA === faceB) {
          throw new OnshapeError('validation', `faceA and faceB must be different faces (both are "${faceA}")`, undefined, 'Pass two distinct face labels.');
        }
        const radius = asNumber(args.radius, 'radius', { positive: true });
        const trim = args.trim === undefined ? true : asBool(args.trim, 'trim');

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

          // 2. find + click the Face Blend control (live DOM — never guessed)
          const faceBlend = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /face.?blend/.test(hay(el)));
              const best = named[0] || els.filter(el => /blend/.test(hay(el)))[0] || null;
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!faceBlend || !faceBlend.x || !faceBlend.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Face Blend control — no button/menu item matching /face.?blend/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (Face Blend toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(faceBlend.x, faceBlend.y);
          await sleep(1200);

          // 3. select the two faces (live DOM by label — never guessed)
          const selectFace = async (label: string): Promise<{ name: string }> => {
            const found = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!found || !found.x || !found.y) {
              throw new OnshapeError('not_supported', `Could not locate face "${label}" in the live DOM after activating the Face Blend control — the face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
            }
            await shimAny.clickAt(found.x, found.y);
            await sleep(800);
            return { name: found.name };
          };
          const faceASel = await selectFace(faceA);
          const faceBSel = await selectFace(faceB);

          // 4. find the radius field and type the radius via CDP key events
          const radiusField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /radius/.test(hay(el)));
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!radiusField) {
            throw new OnshapeError('not_supported', 'No editable radius field found after activating the Face Blend control — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured blend.', undefined, 'Inspect the open Face Blend dialog (or take a screenshot) to see the expected radius-field flow, then update the tool.');
          }
          const radiusStr = String(radius);
          for (const ch of radiusStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type radius character "${ch}" in "${radiusStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

          // 5. best-effort apply the trim option (live checkbox/toggle — never guessed)
          const trimResult = await shimAny.evaluate<{ found: boolean; checked: boolean; toggled: boolean; label: string } | undefined>(
            `(() => {
              const els = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"], [role="switch"]')];
              const labelOf = (el) => {
                const parts = [];
                const id = el.id;
                if (id) {
                  const lab = document.querySelector('label[for="' + CSS.escape(id) + '"]');
                  if (lab) parts.push(lab.textContent);
                }
                const wrap = el.closest('label');
                if (wrap) parts.push(wrap.textContent);
                parts.push(el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('name'));
                const labelledBy = el.getAttribute('aria-labelledby');
                if (labelledBy) {
                  const ref = document.getElementById(labelledBy);
                  if (ref) parts.push(ref.textContent);
                }
                return parts.filter(Boolean).join(' ').trim().toLowerCase();
              };
              const isChecked = (el) => el.type === 'checkbox' ? !!el.checked : el.getAttribute('aria-checked') === 'true';
              const best = els.find(el => /trim/.test(labelOf(el)));
              if (!best) return { found: false, checked: false, toggled: false, label: '' };
              const was = isChecked(best);
              let toggled = false;
              if (was !== ${JSON.stringify(trim)}) {
                best.click();
                toggled = true;
              }
              const after = isChecked(best);
              return { found: true, checked: after, toggled, label: labelOf(best).slice(0, 80) };
            })()`,
          );

          // 6. commit OK via the checkmark/OK control (never guessed)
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Face Blend flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 7. verify a new feature appeared in the feature tree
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
            throw new OnshapeError('not_supported', `Face blend committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the blend may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Face Blend dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, blendLabel: faceBlend.label, faceAName: faceASel.name, faceBName: faceBSel.name, radiusName: radiusField.name, trim: trimResult ?? null };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        const trimText = applied.trim?.found
          ? `trim: ${applied.trim.checked ? 'on' : 'off'}${applied.trim.toggled ? ' (toggled)' : ' (unchanged)'}`
          : 'trim: no matching checkbox/toggle found in the live UI (left unchanged)';
        content.push({
          type: 'text',
          text: `face blend: faces "${applied.faceAName}" + "${applied.faceBName}" — radius ${radius} (via Face Blend control "${applied.blendLabel}", radius typed into "${applied.radiusName}", ${trimText}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_replace_face',
      description: 'Replace a face with another face/entity.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceFace: {
            type: 'string',
            description: 'Label of the face to replace (required). Resolved from the live DOM by label — never guessed.',
          },
          replacement: {
            type: 'string',
            description: 'Label of the replacement face/entity (required). Resolved from the live DOM by label — never guessed. Must differ from sourceFace.',
          },
        },
        required: ['sourceFace', 'replacement'],
      },
      handler: async (args) => {
        const sourceFace = asString(args.sourceFace, 'sourceFace');
        const replacement = asString(args.replacement, 'replacement');
        if (sourceFace === replacement) {
          throw new OnshapeError('validation', `sourceFace and replacement must be different faces (both are "${sourceFace}")`, undefined, 'Pass two distinct face labels.');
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

          // 2. find + click the Replace control (live DOM — never guessed)
          const replaceControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /replace.?face/.test(hay(el)));
              const best = named[0] || els.filter(el => /replace/.test(hay(el)))[0] || null;
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!replaceControl || !replaceControl.x || !replaceControl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Replace control — no button/menu item matching /replace/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (Replace toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(replaceControl.x, replaceControl.y);
          await sleep(1200);

          // 3. select the source face and the replacement face (live DOM by label — never guessed)
          const selectFace = async (label: string, role: string): Promise<{ name: string }> => {
            const found = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!found || !found.x || !found.y) {
              throw new OnshapeError('not_supported', `Could not locate ${role} "${label}" in the live DOM after activating the Replace control — the face-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
            }
            await shimAny.clickAt(found.x, found.y);
            await sleep(800);
            return { name: found.name };
          };
          const sourceFaceSel = await selectFace(sourceFace, 'source face');
          const replacementSel = await selectFace(replacement, 'replacement face/entity');

          // 4. commit OK via the checkmark/OK control (never guessed)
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Replace Face flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 5. verify a new feature appeared in the feature tree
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
            throw new OnshapeError('not_supported', `Replace Face committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the replacement may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Replace Face dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, replaceLabel: replaceControl.label, sourceFaceName: sourceFaceSel.name, replacementFaceName: replacementSel.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `replace face: source "${applied.sourceFaceName}" → replacement "${applied.replacementFaceName}" (via Replace control "${applied.replaceLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_modify_fillet',
      description:
        'Modify an existing fillet — change its radius. ' +
        'Flow: validate (filletLabel required, radius>0) → find the "Modify Fillet" control (resolved from the live DOM — never guessed) → click it → select the fillet matching filletLabel in the live DOM → find the radius field → type the new radius via CDP key events → commit OK → verify the fillet survives in the feature tree → screenshot. ' +
        'This is a best-effort drive of an existing feature via CDP: the Modify Fillet control, the fillet selection and the radius field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — the fillet is modified (the new radius value itself is NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the Modify Fillet control, the fillet selection, no editable radius field, or the commit control cannot be resolved, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          filletLabel: {
            type: 'string',
            description: 'Label of the existing fillet to modify (required). Resolved from the live DOM by label — never guessed.',
          },
          radius: {
            type: 'number',
            description: 'New fillet radius to configure (must be > 0; e.g. 2). Typed via CDP key events into the live radius field — only when a field exists; if no editable radius field is found the tool fails honestly rather than guessing.',
          },
        },
        required: ['filletLabel', 'radius'],
      },
      handler: async (args) => {
        const filletLabel = asString(args.filletLabel, 'filletLabel');
        const radius = asNumber(args.radius, 'radius', { positive: true });

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const treeSnapshot = async () => {
            const raw = await shimAny.evaluate<string>(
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
            try { return raw ? (JSON.parse(String(raw)) as Array<{ id: string; name: string }>) : []; } catch { return []; }
          };
          const before = await treeSnapshot();

          // 2. find + click the Modify Fillet control (live DOM — never guessed)
          const modifyControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /modify.{0,30}fillet|fillet.{0,30}modify/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!modifyControl || !modifyControl.x || !modifyControl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Modify Fillet control — no button/menu item matching /modify.*fillet/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (Modify Fillet toolbar button or context menu) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(modifyControl.x, modifyControl.y);
          await sleep(1200);

          // 3. select the fillet matching filletLabel (live DOM — never guessed)
          const filletSel = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(filletLabel)}.toLowerCase();
              const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
              const exact = items.find(i => nameOf(i).toLowerCase() === needle);
              const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
            })()`,
          );
          if (!filletSel || !filletSel.x || !filletSel.y) {
            throw new OnshapeError('not_supported', `Could not locate the fillet "${filletLabel}" in the live DOM after activating the Modify Fillet control — the fillet-selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, 'Take a screenshot to confirm the fillet label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(filletSel.x, filletSel.y);
          await sleep(800);

          // 4. find the radius field and type the new radius via CDP key events
          const radiusField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const best = els.find(el => /radius|fillet/.test(hay(el)));
              if (!best) return null;
              best.focus();
              return { name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!radiusField) {
            throw new OnshapeError('not_supported', 'No editable radius field found after selecting the fillet — the app may need a specific dialog state or manual value entry. Failing honestly rather than committing an unconfigured fillet.', undefined, 'Inspect the open fillet dialog (or take a screenshot) to see the expected radius-field flow, then update the tool.');
          }
          const radiusStr = String(radius);
          for (const ch of radiusStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type radius character "${ch}" in "${radiusStr}"`);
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Modify Fillet flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 6. verify the fillet still exists in the tree (it was modified, not replaced)
          const after = await treeSnapshot();
          const stillThere = after.some((f) => f.name.toLowerCase() === filletSel.name.toLowerCase() || f.name.toLowerCase() === filletLabel.toLowerCase());
          if (!stillThere) {
            throw new OnshapeError('not_supported', `Modify committed but the feature tree no longer shows the fillet "${filletLabel}" (before: ${before.length}, after: ${after.length}) — the change may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Modify Fillet dialog needs a different commit control, update the tool.');
          }
          return { modifyControlLabel: modifyControl.label, filletName: filletSel.name, radiusName: radiusField.name, beforeCount: before.length, afterCount: after.length };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `modify fillet: "${applied.filletName}" — radius ${radius} (via Modify Fillet control "${applied.modifyControlLabel}", radius typed into "${applied.radiusName}") — fillet still present in feature tree (${applied.beforeCount} → ${applied.afterCount} items)${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'} Note: the new radius value itself is NOT verifiable from the browser — confirm in the screenshot/UI.`,
        });
        return { content };
      },
    },
    {
      name: 'create_transform',
      description:
        'Transform faces/bodies/features to the positions defined by vertices or mate connectors. ' +
        'Flow: validate (sourceLabel + targetLabel required, operation in new|add|remove|intersect, default "new") → find the Transform control (resolved empirically from the live DOM — never guessed) → click it → select the source (sourceLabel) and the target (targetLabel) in the live DOM → choose the operation → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing 3D feature via CDP: the Transform control, the source/target selection and the operation control are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — the transform is applied to the body (exact vertex/connector scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the Transform control, the source or target selection, the operation control, or the OK commit cannot be resolved, the tool fails honestly (not_supported) and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceLabel: {
            type: 'string',
            description: 'Label of the face/body/feature to transform (required). Resolved from the live DOM by label — never guessed.',
          },
          targetLabel: {
            type: 'string',
            description: 'Label of the target vertex/connector whose position defines the transform (required). Resolved from the live DOM by label — never guessed.',
          },
          operation: {
            type: 'string',
            enum: ['new', 'add', 'remove', 'intersect'],
            description: 'Transform operation to configure ("new" | "add" | "remove" | "intersect"), default "new". A matching operation control is resolved from the live DOM after the Transform control is activated and clicked; if no such control is found the tool fails honestly (not_supported) rather than committing an unverified operation.',
          },
        },
        required: ['sourceLabel', 'targetLabel'],
      },
      handler: async (args) => {
        const sourceLabel = asString(args.sourceLabel, 'sourceLabel');
        const targetLabel = asString(args.targetLabel, 'targetLabel');
        const operation = asString(args.operation ?? 'new', 'operation');
        if (!['new', 'add', 'remove', 'intersect'].includes(operation)) {
          throw new OnshapeError('validation', `Unsupported operation "${operation}"`, undefined, 'Use "new", "add", "remove" or "intersect".');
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

          // 2. resolve + click the Transform control (never guessed)
          const transformCtl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /transform/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!transformCtl || !transformCtl.x || !transformCtl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Transform control — no button/menu item matching /transform/i found in the live DOM. Refusing to guess.', undefined, 'Inspect the open body/feature tab (Transform toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(transformCtl.x, transformCtl.y);
          await sleep(1200);

          // 3. select the source (sourceLabel) and the target (targetLabel) in the live DOM (never guessed)
          const selectLabel = async (label: string, kind: 'source' | 'target'): Promise<string> => {
            const el = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!el || !el.x || !el.y) {
              throw new OnshapeError('not_supported', `Could not locate the ${kind} "${label}" in the live DOM after activating the Transform control — the ${kind === 'source' ? 'face/body/feature' : 'vertex/connector'} selection UI flow is unreliable in the browser. Refusing to guess.`, undefined, `Take a screenshot to confirm the ${kind} label as it appears in the UI, then retry.`);
            }
            await shimAny.clickAt(el.x, el.y);
            await sleep(800);
            return el.name;
          };

          const sourceName = await selectLabel(sourceLabel, 'source');
          const targetName = await selectLabel(targetLabel, 'target');

          // 4. choose the requested operation (never guessed)
          const operationControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(operation.toLowerCase())};
              const els = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => hay(el).includes(needle));
              const exact = named.find(el => {
                const t = (el.textContent || '').trim().toLowerCase();
                return t === needle || (el.getAttribute('aria-label') || '').trim().toLowerCase() === needle;
              });
              const best = exact || named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!operationControl || !operationControl.x || !operationControl.y) {
            throw new OnshapeError('not_supported', `Could not locate an operation control matching "${operation}" in the live DOM. Refusing to commit an unverified operation.`, undefined, 'Inspect the open Transform dialog — the requested operation may need a radio/menu item the browser cannot resolve — then update the tool.');
          }
          await shimAny.clickAt(operationControl.x, operationControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Transform flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Transform committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Transform dialog needs a different commit control, update the tool.');
          }
          return { newFeatures, transformLabel: transformCtl.label, sourceName, targetName, operationLabel: operationControl.label };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `transform: source "${applied.sourceName}" → target "${applied.targetName}" — operation "${operation}" (via Transform control "${applied.transformLabel}", operation "${applied.operationLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
  ];
}
