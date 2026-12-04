import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import type { Shim } from '../shim';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

async function resolveUserId(shim: Shim): Promise<string> {
  const envId = process.env.ONSHAPE_USER_ID;
  if (envId) return envId;
  const info = await shim.evaluate<{ title: string; matches: string[] }>(`(() => {
    const title = document.title || '';
    const text = (document.body && document.body.innerText) || '';
    const found = [];
    for (const m of title.match(/[a-z0-9]{24}/g) || []) found.push(m);
    for (const m of text.match(/[a-z0-9]{24}/g) || []) found.push(m);
    return { title, matches: [...new Set(found)] };
  })()`);
  const uid = info?.matches?.[0];
  if (uid) return uid;
  throw new OnshapeError(
    'validation',
    `ONSHAPE_USER_ID is not set and no 24-char id was found on the profile page (document.title: ${info?.title ?? '?'})`,
    undefined,
    'Set ONSHAPE_USER_ID to your Onshape user id (from the documents page URL or account menu) and retry.',
  );
}

function parseItems(body: string): Array<Record<string, any>> {
  let data: any;
  try {
    data = JSON.parse(body);
  } catch {
    throw new OnshapeError('api', `v14 response was not JSON (first 200 chars): ${body.slice(0, 200)}`);
  }
  const items: any[] = Array.isArray(data)
    ? data
    : Array.isArray(data?.items) ? data.items
      : Array.isArray(data?.nodes) ? data.nodes
        : Array.isArray(data?.documents) ? data.documents
          : Array.isArray(data?.data) ? data.data
            : null;
  if (!items) {
    throw new OnshapeError('api', 'v14 response had no items array — got keys: ' + (data && typeof data === 'object' ? Object.keys(data).join(', ') : typeof data), undefined, 'Inspect the raw response with a v14(...) probe and adapt the parser.');
  }
  return items.filter((x) => x && typeof x === 'object');
}

function first(obj: Record<string, any>, ...keys: string[]): any {
  for (const k of keys) {
    if (obj?.[k] !== undefined && obj?.[k] !== null && obj?.[k] !== '') return obj[k];
  }
  return undefined;
}

function formatDocument(d: Record<string, any>): string {
  const lines = [
    `name: ${first(d, 'name', 'documentName') ?? 'unknown'}`,
    `modifiedAt: ${first(d, 'modifiedAt', 'updatedAt') ?? 'unknown'}`,
    `public: ${first(d, 'isPublic') !== undefined ? first(d, 'isPublic') : first(d, 'public') !== undefined ? first(d, 'public') : 'unknown'}`,
    `permission: ${first(d, 'permission', 'permissions', 'accessLevel') ?? 'not present in response'}`,
    `defaultElementId: ${first(d, 'defaultElementId', 'defaultElement', 'defaultElementIdOrName') ?? 'not present in response'}`,
  ];
  return lines.join('\n');
}


/**
 * Build the in-page fetch expression for the v14 create-document POST.
 *
 * The v14 create-document endpoint is app-internal and NOT publicly documented:
 * the only observed write-path is the same one the app uses (observed in the
 * redactor/bill-drone projects): a JSON POST with the XSRF-TOKEN cookie sent as
 * the x-xsrf-token header, Content-Type: application/json, credentials: same-origin.
 * We send the observed body shape { name, ... } and fail honestly if the
 * endpoint does not accept it — never retry blindly (a 2xx may have created
 * the document, so a blind re-POST would create a duplicate).
 */
function buildCreateExpression(bodyJson: string): string {
  return `(async () => {
    try {
      const cookie = document.cookie.split('; ').find((c) => c.startsWith('XSRF-TOKEN='));
      const xsrf = cookie ? decodeURIComponent(cookie.slice('XSRF-TOKEN='.length)) : null;
      if (!xsrf) return { status: 0, error: 'XSRF-TOKEN cookie not found — session may have expired' };
      const res = await fetch('/api/v14/documents', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-XSRF-TOKEN': xsrf },
        body: ${JSON.stringify(bodyJson)},
      });
      const raw = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { /* not JSON */ }
      return { status: res.status, ok: res.ok, raw: raw.slice(0, 600), parsed };
    } catch (e) {
      return { status: 0, error: String((e && e.message) || e) };
    }
  })()`;
}

/**
 * Build the in-page fetch expression for the v14 create-part-studio POST.
 *
 * The v14 element-creation route is app-internal and NOT publicly documented:
 * the only observed write paths are POST /api/v14/documents (create_document)
 * and POST .../workspaces/{id}/createIfNecessary (workspace ensure); no
 * element-creation write path was ever observed. We attempt the obvious REST
 * route (POST .../documents/{documentId}/elements) with the observed body
 * shape { name, elementType: 'PARTSTUDIO', ... } and fail honestly if the
 * route does not accept it — never retry blindly (a 2xx may have created
 * the element, so a blind re-POST would create a duplicate).
 */
function buildCreatePartStudioExpression(documentId: string, bodyJson: string): string {
  const path = `/api/v14/documents/${encodeURIComponent(documentId)}/elements`;
  return `(async () => {
    try {
      const cookie = document.cookie.split('; ').find((c) => c.startsWith('XSRF-TOKEN='));
      const xsrf = cookie ? decodeURIComponent(cookie.slice('XSRF-TOKEN='.length)) : null;
      if (!xsrf) return { status: 0, error: 'XSRF-TOKEN cookie not found — session may have expired' };
      const res = await fetch(${JSON.stringify(path)}, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-XSRF-TOKEN': xsrf },
        body: ${JSON.stringify(bodyJson)},
      });
      const raw = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { /* not JSON */ }
      return { status: res.status, ok: res.ok, raw: raw.slice(0, 600), parsed };
    } catch (e) {
      return { status: 0, error: String((e && e.message) || e) };
    }
  })()`;
}

export function makeDocumentsTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'list_documents',
      description: 'List Onshape documents for the authenticated user (via the app session, browser-driven). Returns name | modifiedAt | public | permission | defaultElementId.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max documents to return (default 50, max 50)' },
        },
      },
      handler: async (args) => {
        const limit = args.limit != null ? asNumber(args.limit, 'limit', { positive: true, max: 50 }) : 50;
        const uid = await resolveUserId(shim);
        return schedule(async () => {
          const res = await shim.v14(`/api/v14/globaltreenodes/resourceuserowner/${encodeURIComponent(uid)}?getPathToRoot=true&objectTypes=1&limit=${limit}&sortColumn=modifiedAt&sortOrder=desc&offset=0`);
          const docs = parseItems(res.body).slice(0, limit);
          const lines = docs.map((d) => `${first(d, 'name', 'documentName') ?? '?'} | ${first(d, 'modifiedAt') ?? '?'} | ${first(d, 'isPublic') !== undefined ? first(d, 'isPublic') : first(d, 'public') !== undefined ? first(d, 'public') : '?'} | ${first(d, 'permission', 'permissions', 'accessLevel') ?? '-'} | ${first(d, 'defaultElementId') ?? '-'}`);
          return `Documents (${lines.length}):\n` + lines.join('\n');
        }, { kind: 'read' });
      },
    },
    {
      name: 'create_document',
      description: "Create a new document in the user's Onshape account (via the app session, browser-driven, v14 API). SIDE EFFECT: this creates a real document in the user's account — run with care. The v14 create-document endpoint is app-internal and undocumented, so failures are reported honestly; a successful response is not claimed unless a name/id could be verified back out of it.",
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Name of the new document to create (required, non-empty).' },
          description: { type: 'string', description: 'Optional description sent to the create-document request body.' },
        },
        required: ['title'],
      },
      handler: async (args) => {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!title) throw new OnshapeError('validation', 'title must be a non-empty string');
        let description: string | undefined;
        if (args.description != null) {
          if (typeof args.description !== 'string') throw new OnshapeError('validation', 'description must be a string');
          const d = args.description.trim();
          if (d) description = d;
        }
        const body: Record<string, string> = { name: title };
        if (description) body.description = description;
        return schedule(async () => {
          const res = await shim.evaluate<{ status: number; ok?: boolean; error?: string; raw?: string; parsed?: any }>(buildCreateExpression(JSON.stringify(body)), 60_000);
          if (!res) throw new OnshapeError('api', 'create_document: in-page fetch did not complete', undefined, 'Check that the dd-chrome tab is logged in to cad.onshape.com.');
          if (res.status === 0) throw new OnshapeError('api', `create_document: in-page fetch failed: ${res.error ?? 'unknown error'}`, undefined, 'Check that the dd-chrome tab is logged in to cad.onshape.com.');
          if (!res.ok) throw new OnshapeError('api', `create_document: POST /api/v14/documents returned HTTP ${res.status}: ${(res.raw ?? '').slice(0, 300)}`, undefined, 'The v14 create-document endpoint is app-internal and may need a different request shape. Do NOT blindly retry — a 2xx response may still have created the document; verify with list_documents first.');
          const p = res.parsed;
          const doc = p && typeof p === 'object' ? (p.document ?? p) : ({} as Record<string, any>);
          const name = first(doc, 'name', 'documentName') ?? first(p ?? {}, 'name', 'documentName');
          const id = first(doc, 'id', 'documentId') ?? first(p ?? {}, 'id', 'documentId');
          if (!id && !name) {
            throw new OnshapeError('api', `create_document: POST /api/v14/documents returned HTTP ${res.status} but the response could not be parsed to verify the new document's name/id — raw: ${(res.raw ?? '').slice(0, 300)}`, undefined, 'The document may have been created; verify with list_documents before retrying. Do not retry blindly — a second POST may create a duplicate.');
          }
          const lines = ['Document created (v14 POST /api/v14/documents, browser-driven):'];
          lines.push(`name: ${name ?? '(not returned by the v14 response)'}`);
          lines.push(`id: ${id ?? '(not returned by the v14 response)'}`);
          if (description) lines.push(`description: ${description}`);
          return lines.join('\n');
        }, { kind: 'write' });
      },
    },
    {
      name: 'create_part_studio',
      description: "Create a new Part Studio in an existing document (via the app session, browser-driven, v14 API). SIDE EFFECT: this creates a real Part Studio in the user's document — run with care and never auto-invoke. The v14 element-creation route is app-internal and NOT publicly documented; failures are reported honestly, and a successful response is not claimed unless an id/name could be verified back out of it.",
      inputSchema: {
        type: 'object',
        properties: {
          documentId: { type: 'string', description: 'Id of the existing document to create the Part Studio in (required).' },
          name: { type: 'string', description: 'Name of the new Part Studio (required, non-empty).' },
          description: { type: 'string', description: 'Optional description sent to the create-part-studio request body.' },
        },
        required: ['documentId', 'name'],
      },
      handler: async (args) => {
        const documentId = typeof args.documentId === 'string' ? args.documentId.trim() : '';
        if (!documentId) throw new OnshapeError('validation', 'documentId must be a non-empty string');
        const name = typeof args.name === 'string' ? args.name.trim() : '';
        if (!name) throw new OnshapeError('validation', 'name must be a non-empty string');
        let description: string | undefined;
        if (args.description != null) {
          if (typeof args.description !== 'string') throw new OnshapeError('validation', 'description must be a string');
          const d = args.description.trim();
          if (d) description = d;
        }
        const body: Record<string, string> = { name, elementType: 'PARTSTUDIO' };
        if (description) body.description = description;
        return schedule(async () => {
          const res = await shim.evaluate<{ status: number; ok?: boolean; error?: string; raw?: string; parsed?: any }>(buildCreatePartStudioExpression(documentId, JSON.stringify(body)), 60_000);
          if (!res) throw new OnshapeError('api', 'create_part_studio: in-page fetch did not complete', undefined, 'Check that the dd-chrome tab is logged in to cad.onshape.com.');
          if (res.status === 0) throw new OnshapeError('api', `create_part_studio: in-page fetch failed: ${res.error ?? 'unknown error'}`, undefined, 'Check that the dd-chrome tab is logged in to cad.onshape.com.');
          if (!res.ok) throw new OnshapeError('not_supported', `create_part_studio: POST /api/v14/documents/{documentId}/elements returned HTTP ${res.status}: ${(res.raw ?? '').slice(0, 300)}`, undefined, 'The v14 element-creation route is app-internal and NOT publicly documented — no verified write path for creating Part Studios was ever observed (only GET .../elements and POST /api/v14/documents, .../createIfNecessary). Do NOT blindly retry — a 2xx response may still have created the element; verify with find_part_studios first.');
          const p = res.parsed;
          const el = p && typeof p === 'object' ? (p.element ?? p.partStudio ?? p) : ({} as Record<string, any>);
          const elName = first(el, 'name', 'elementName', 'partStudioName') ?? first(p ?? {}, 'name', 'elementName', 'partStudioName');
          const elId = first(el, 'id', 'elementId') ?? first(p ?? {}, 'id', 'elementId');
          if (!elId && !elName) {
            throw new OnshapeError('api', `create_part_studio: POST /api/v14/documents/{documentId}/elements returned HTTP ${res.status} but the response could not be parsed to verify the new Part Studio's name/id — raw: ${(res.raw ?? '').slice(0, 300)}`, undefined, 'The Part Studio may have been created; verify with find_part_studios before retrying. Do not retry blindly — a second POST may create a duplicate.');
          }
          const lines = ['Part Studio created (v14 POST /api/v14/documents/{documentId}/elements, browser-driven):'];
          lines.push(`name: ${elName ?? '(not returned by the v14 response)'}`);
          lines.push(`id: ${elId ?? '(not returned by the v14 response)'}`);
          lines.push(`documentId: ${documentId}`);
          if (description) lines.push(`description: ${description}`);
          return lines.join('\n');
        }, { kind: 'write' });
      },
    },
    {
      name: 'get_document',
      description: 'Get metadata for one document (via the app session, browser-driven).',
      inputSchema: {
        type: 'object',
        properties: { documentId: { type: 'string' } },
        required: ['documentId'],
      },
      handler: async (args) => {
        const documentId = asString(args.documentId, 'documentId');
        return schedule(async () => {
          const res = await shim.v14(`/api/v14/documents/${encodeURIComponent(documentId)}`);
          let meta: Record<string, any>;
          try {
            const parsed = JSON.parse(res.body);
            meta = (parsed?.document ?? parsed) as Record<string, any>;
          } catch {
            throw new OnshapeError('api', `get_document: v14 response was not JSON (first 200 chars): ${res.body.slice(0, 200)}`);
          }
          return `Document:\n${formatDocument(meta)}`;
        }, { kind: 'read' });
      },
    },
  ];
}
