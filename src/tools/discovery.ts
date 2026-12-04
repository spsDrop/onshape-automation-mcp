import { OnshapeError } from '../errors';
import { asString } from '../validate';
import type { Shim } from '../shim';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

function parseElements(body: string): Array<Record<string, any>> {
  let data: any;
  try {
    data = JSON.parse(body);
  } catch {
    throw new OnshapeError('api', `v14 response was not JSON (first 200 chars): ${body.slice(0, 200)}`);
  }
  const items: any[] = Array.isArray(data)
    ? data
    : Array.isArray(data?.elements) ? data.elements
      : Array.isArray(data?.items) ? data.items
        : null;
  if (!items) {
    throw new OnshapeError('api', 'elements response had no array — got keys: ' + (data && typeof data === 'object' ? Object.keys(data).join(', ') : typeof data), undefined, 'Inspect the raw response with a v14(...) probe and adapt the parser.');
  }
  return items.filter((x) => x && typeof x === 'object');
}

function first(obj: Record<string, any>, ...keys: string[]): any {
  for (const k of keys) {
    if (obj?.[k] !== undefined && obj?.[k] !== null && obj?.[k] !== '') return obj[k];
  }
  return undefined;
}

async function getElements(shim: Shim, documentId: string, workspaceId: string): Promise<Array<Record<string, any>>> {
  const res = await shim.v14(`/api/v14/documents/d/${encodeURIComponent(documentId)}/w/${encodeURIComponent(workspaceId)}/elements?elementId=&linkDocumentId=&withThumbnails=false`);
  return parseElements(res.body);
}

export function makeDiscoveryTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'list_workspaces',
      description: 'List workspaces for one document (via the app session, browser-driven).',
      inputSchema: {
        type: 'object',
        properties: { documentId: { type: 'string' } },
        required: ['documentId'],
      },
      handler: async (args) => {
        const documentId = asString(args.documentId, 'documentId');
        return schedule(async () => {
          const res = await shim.v14(`/api/v14/documents/${encodeURIComponent(documentId)}/workspaces`);
          const workspaces = parseElements(res.body);
          if (!workspaces.length) {
            return 'No workspaces found.';
          }
          const lines = workspaces.map((w) => `${first(w, 'name') ?? '?'} | ${first(w, 'id') ?? '?'} | ${first(w, 'state') ?? '?'} | modified ${first(w, 'modifiedAt') ?? '?'} | canDelete=${first(w, 'canDelete') ?? '?'}`);
          return `Workspaces (${lines.length}):\n` + lines.join('\n');
        }, { kind: 'read' });
      },
    },
    {
      name: 'find_part_studios',
      description: 'Find Part Studios in a workspace (via the app session, browser-driven). Optionally filter by name (substring, case-insensitive).',
      inputSchema: {
        type: 'object',
        properties: {
          documentId: { type: 'string' },
          workspaceId: { type: 'string' },
          nameFilter: { type: 'string', description: 'Optional substring filter on the Part Studio name (case-insensitive)' },
        },
        required: ['documentId', 'workspaceId'],
      },
      handler: async (args) => {
        const documentId = asString(args.documentId, 'documentId');
        const workspaceId = asString(args.workspaceId, 'workspaceId');
        const nameFilter = args.nameFilter != null ? asString(args.nameFilter, 'nameFilter') : undefined;
        return schedule(async () => {
          const elements = await getElements(shim, documentId, workspaceId);
          let parts = elements.filter((e) => first(e, 'elementType') === 'PARTSTUDIO' || first(e, 'type') === 'Part Studio' || /partstudio/i.test(String(first(e, 'dataType') ?? '')));
          if (nameFilter) {
            const needle = nameFilter.toLowerCase();
            parts = parts.filter((p) => String(first(p, 'name') ?? '').toLowerCase().includes(needle));
          }
          if (!parts.length) {
            return `No Part Studios found${nameFilter ? ` matching "${nameFilter}"` : ''}.`;
          }
          const lines = parts.map((p) => `${first(p, 'name') ?? '?'} | ${first(p, 'id') ?? '?'} | lengthUnits=${first(p, 'lengthUnits') ?? '?'} | angleUnits=${first(p, 'angleUnits') ?? '?'}`);
          return `Part Studios (${lines.length}):\n` + lines.join('\n');
        }, { kind: 'read' });
      },
    },
    {
      name: 'get_unit_info',
      description: 'Get the unit configuration of one element in a workspace (via the app session, browser-driven).',
      inputSchema: {
        type: 'object',
        properties: {
          documentId: { type: 'string' },
          workspaceId: { type: 'string' },
          elementId: { type: 'string' },
        },
        required: ['documentId', 'workspaceId', 'elementId'],
      },
      handler: async (args) => {
        const documentId = asString(args.documentId, 'documentId');
        const workspaceId = asString(args.workspaceId, 'workspaceId');
        const elementId = asString(args.elementId, 'elementId');
        return schedule(async () => {
          const elements = await getElements(shim, documentId, workspaceId);
          const el = elements.find((e) => first(e, 'id') === elementId);
          if (!el) {
            throw new OnshapeError(
              'units',
              `Element ${elementId} not found in workspace ${workspaceId} (document ${documentId})`,
              undefined,
              `Workspace has ${elements.length} element(s): ${elements.map((e) => `${first(e, 'name') ?? '?'}=${first(e, 'id') ?? '?'}`).join('; ')}`,
            );
          }
          const units = ['lengthUnits', 'angleUnits', 'massUnits', 'timeUnits', 'forceUnits', 'pressureUnits', 'momentUnits', 'accelerationUnits', 'angularVelocityUnits', 'energyUnits', 'areaUnits', 'volumeUnits', 'densityUnits', 'frequencyUnits'];
          const lines = [`name: ${first(el, 'name') ?? '?'}`, `type: ${first(el, 'type') ?? '?'} (${first(el, 'elementType') ?? '?'})`, `id: ${first(el, 'id') ?? '?'}`];
          for (const u of units) {
            lines.push(`${u}: ${first(el, u) ?? 'not specified'}`);
          }
          return lines.join('\n');
        }, { kind: 'read' });
      },
    },
  ];
}
