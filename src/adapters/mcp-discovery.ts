// src/adapters/mcp-discovery.ts
import { v4 as uuidv4 } from 'uuid';
import type { MCPTool, MCPInfo } from '../types/mcp';
import yaml from 'js-yaml';

async function fetchAndParse(url: string) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json, application/yaml, text/yaml, */*' }
  });
  if (!res.ok) return null;

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();

  // tenta JSON primeiro
  try { return { json: JSON.parse(text), url, contentType: ct }; } catch {}

  // tenta YAML se lib existir
  try { 
    const y = yaml.load(text);
    if (y && typeof y === 'object') return { json: y as any, url, contentType: ct };
  } catch {}

  // heurística por extensão
  if (url.endsWith('.yaml') || url.endsWith('.yml')) {
    try {
      const y = yaml.load(text);
      if (y && typeof y === 'object') return { json: y as any, url, contentType: ct };
    } catch {}
  }

  // falhou
  return null;
}

const DEFAULT_DISCOVERY_PATHS = [
 // MCP (de facto)
  '/.well-known/mcp',                    // pode redirecionar ou devolver índice
  '/.well-known/mcp.json',               // manifesto simples
  '/.well-known/mcp/manifest.json',
  '/.well-known/mcp/servers.json',
  '/.well-known/mcp/tool-manifest.json',

  // OpenAI Plugin (histórico)
  '/.well-known/ai-plugin.json',
  '/ai-plugin.json',

  // OpenAPI
  '/openapi.json',
  '/openapi.yaml',
  '/openapi.yml',

  // genéricos
  '/tools',
  '/tool_manifest.json',
];

type ManifestType = 'ai-plugin' | 'openapi' | 'generic-manifest' | 'unknown';

export interface DiscoveryResult {
  tools: MCPTool[];
  source: string; // URL ou "manual upload"
  manifestType: ManifestType;
}

function safeDecodeBase64(s: string): string {
  if (!s) return '';
  // browser
  // @ts-ignore
  if (typeof atob === 'function') return atob(s);
  // node
  return Buffer.from(s, 'base64').toString('utf8');
}

function pickCollection(result: any, key: string): any[] {
  if (!result) return [];
  // nomes canônicos
  if (key === 'tools'     && Array.isArray(result.tools)) return result.tools;
  if (key === 'prompts'   && Array.isArray(result.prompts)) return result.prompts;
  if (key === 'resources' && Array.isArray(result.resources)) return result.resources;
  if (key === 'documents' && Array.isArray(result.documents)) return result.documents;
  if (key === 'schemas'   && Array.isArray(result.schemas)) return result.schemas;
  // fallback: primeira array encontrada
  for (const v of Object.values(result)) if (Array.isArray(v)) return v as any[];
  return [];
}

function nextCursorOf(result: any): string | undefined {
  return result?.nextCursor ?? result?.next?.cursor ?? undefined;
}

function normalizeToMCPTool(x: any): MCPTool | null {
  // candidate fields
  const name = x?.name || x?.id || x?.title;
  const desc = x?.description || '';
  const inSchema = x?.inputSchema ?? x?.arguments ?? null;
  const outSchema = x?.outputSchema ?? null;

  if (!name) return null;

  // parameters derivado de JSON Schema (se existir)
  let parameters: Record<string, any>[] = [];
  const props = inSchema?.properties;
  if (props && typeof props === 'object') {
    parameters = Object.keys(props).map(k => ({ [k]: props[k]?.type || 'string' }));
  }

  return {
    id: x?.id || name,
    name,
    description: desc,
    input_schema: inSchema || undefined,
    output_schema: outSchema || undefined,
    parameters,
    raw: x,
  };
}

async function listNamespace(baseUrl: string, ns: string): Promise<any[]> {
  // tenta <ns>/list; ignora se método não existir
  try {
    const r = await jsonRpcRequest(baseUrl, `${ns}/list`, {});
    const out: any[] = [];
    let cursor: string | undefined = nextCursorOf(r?.result);
    out.push(...pickCollection(r?.result, ns));
    while (cursor) {
      const rr = await jsonRpcRequest(baseUrl, `${ns}/list`, { cursor });
      out.push(...pickCollection(rr?.result, ns));
      cursor = nextCursorOf(rr?.result);
    }
    return out;
  } catch (e: any) {
    // JSON-RPC method not found (-32601) ou 404 do servidor → só ignore
    return [];
  }
}

function parseContent(text: string, mimeType: string): any | null {
  const mt = (mimeType || '').toLowerCase();
  if (mt.includes('json') || mt === 'text/plain') {
    try { return JSON.parse(text); } catch { return null; }
  }
  return null;
}
async function discoverToolsViaMCPJsonRPC(baseUrl: string): Promise<MCPInfo | null> {
  try {
    const initResponse = await mcpInitialize(baseUrl,'');
    if (!initResponse?.result) return null;

    const tools: MCPTool[] = [];

    // namespaces candidatos a “coleções”
    // (prompts/tools são os importantes, mas deixamos aberto a crescer)
    const candidates = new Set<string>([
      'tools', 'prompts', 'resources', 'documents', 'schemas'
    ]);

    // também tente qualquer capability que tenha nome não trivial
    for (const key of Object.keys(initResponse.result.capabilities || {})) {
      candidates.add(key);
    }

    for (const ns of candidates) {
      const items = await listNamespace(baseUrl, ns);

      for (const it of items) {
        // Se o item carrega conteúdo (resource blob/text), tente extrair manifest
        if (it?.text || it?.blob) {
          const rawText = it.text ?? safeDecodeBase64(it.blob || '');
          const content = parseContent(rawText, it.mimeType || 'application/json');
          if (content) {
            const mt = detectManifestType(content);
            if (mt !== 'unknown') {
              const extracted = extractToolsFromManifest(content, mt);
              for (const t of extracted) {
                const norm = normalizeToMCPTool(t);
                if (norm) tools.push(norm);
              }
              continue; // já extraímos
            }
          }
        }

        // Caso “tool-like” (prompts/tools e similares)
        const norm = normalizeToMCPTool({
          id: it.id, name: it.name, description: it.description,
          inputSchema: it.inputSchema, outputSchema: it.outputSchema, arguments: it.arguments
        });
        if (norm) tools.push(norm);
      }
    }

    // dedup por id
    const dedup = new Map<string, MCPTool>();
    for (const t of tools) if (t.id && !dedup.has(t.id)) dedup.set(t.id, t);

    if (dedup.size === 0) return null;

    return {
      id: uuidv4(),
      name: 'MCP JSON-RPC Discovery',
      base_url: baseUrl,
      discovered_from: 'MCP JSON-RPC',
      protocol: { protocol: 'json-rpc2', type: 'http', url: baseUrl },
      tools: Array.from(dedup.values()),
      last_updated: new Date().toISOString(),
    };
  } catch (err) {
    console.warn('MCP JSON-RPC discovery failed:', err);
    return null;
  }
}

let LastMCPSessionId: string | null = null;

function getHeader(headers: Headers, name: string) {
  const n = name.toLowerCase();
  for (const [k, v] of headers.entries()) if (k.toLowerCase() === n) return v;
  return null;
}

export async function jsonRpcRequest(  url: string,  method: string,  params: any,  mcpSessionId?: string | null,  protocolVersion = '2025-06-18' ): Promise<any> {
  const reqId = (Math.random() * 1e9) | 0;
  const body = { jsonrpc: '2.0', id: reqId, method, params };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Mcp-Session-Id': mcpSessionId ?? LastMCPSessionId ?? '',
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'MCP-Protocol-Version': protocolVersion,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  LastMCPSessionId = getHeader(res.headers, 'Mcp-Session-Id') ?? LastMCPSessionId;
  const contentType = (getHeader(res.headers, 'Content-Type') || '').toLowerCase();

  if (contentType.includes('application/json')) {
    const json = await res.json();
    return json;
  }

  if (contentType.includes('text/event-stream')) {
    const text = (await res.text()).replace(/\r/g, '');
    const events = text.split('\n\n'); // cada evento termina com linha em branco
    let lastForReqId: any = null;

    for (const ev of events) {
      if (!ev.trim()) continue;

      let evType = 'message';
      const dataLines: string[] = [];

      for (const line of ev.split('\n')) {
        if (!line) continue;
        if (line.startsWith(':')) continue; // heartbeat/comentário
        if (line.startsWith('event:')) evType = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        // "id:" (SSE) ignorado — correlação é pelo id do JSON-RPC dentro de data
      }

      if (evType !== 'message') continue;
      const payload = dataLines.join('\n');
      if (!payload) continue;

      try {
        const obj = JSON.parse(payload);
        if (obj?.id === reqId) lastForReqId = obj; // fica com o último do mesmo id
      } catch {/* ignora payloads não-JSON */}
    }

    return lastForReqId ?? {};
  }

  return await res.text();
}

export async function mcpInitialize(
  baseUrl: string,
  mcpSessionId?: string | null,
  protocolVersion = '2025-06-18'
): Promise<{ sessionId: string | null; result: any }> {
  const res = await jsonRpcRequest(
    baseUrl,
    'initialize',
    {
      protocolVersion,
      capabilities: { roots: { listChanged: true }, sampling: {}, elicitation: {}, tools: {}, prompts: {} },
      clientInfo: { name: 'AgentClient', title: 'Agent Client', version: '1.0.0' },
    },
    mcpSessionId,
    protocolVersion
  );

  if (res?.error) throw new Error(`initialize error: ${res.error.message || 'erro'}`);
  return { sessionId: res?.mcp_session_id ?? null, result: res?.result };
}

export async function mcpCallTool(
  baseUrl: string,
  sessionId: string | null,
  toolName: string,
  args: Record<string, any>
): Promise<any> {
  const res = await jsonRpcRequest(
    baseUrl,
    'tools/call',
    { name: toolName, arguments: args },
    sessionId
  );

  if (res?.error) throw new Error(`tools/call error: ${res.error.message || 'erro'}`);
  return res?.result;
}

export async function mcpGetPrompt(
  baseUrl: string,
  sessionId: string | null,
  promptName: string,
  args: Record<string, any>
): Promise<string> {
  const res = await jsonRpcRequest(
    baseUrl,
    'prompts/get',
    { name: promptName, arguments: args },
    sessionId
  );

  if (res?.error) throw new Error(`prompts/get error: ${res.error.message || 'erro'}`);

  const content = res?.result?.content;
  if (Array.isArray(content)) {
    return content
      .filter((c: any) => c.type === 'text' && typeof c.text === 'string')
      .map((c: any) => c.text)
      .join('\n');
  }
  return typeof res?.result === 'string' ? res.result : JSON.stringify(res?.result ?? {});
}
export type DiscoveryOptions = {
  maxDepth?: number; // profundidade máxima de recursão (default 1)
  visited?: Set<string>; // para evitar loops
};

// --- NEW: heurísticas para identificar índice de servidores MCP
function isServerIndexManifest(json: any): boolean {
  if (!json || typeof json !== 'object') return false;

  // formatos comuns:
  // 1) { servers: [ "https://a", "https://b" ] }
  // 2) { servers: [ { url: "...", name: "..."} ] }
  // 3) { mcpServers: [...] }  (variante)
  if (Array.isArray(json?.servers) && json.servers.length > 0) return true;
  if (Array.isArray(json?.mcpServers) && json.mcpServers.length > 0) return true;

  // fallback: se for array “nu” de strings/objetos com url
  if (Array.isArray(json) && json.length > 0) {
    const first = json[0];
    return typeof first === 'string' || (first && typeof first === 'object' && 'url' in first);
  }

  return false;
}

// --- NEW: extrai URLs de servidores de vários formatos
function extractServerUrls(json: any): string[] {
  const out: string[] = [];

  const pushUrl = (v: any) => {
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object' && typeof v.url === 'string') out.push(v.url);
  };

  if (Array.isArray(json?.servers)) for (const s of json.servers) pushUrl(s);
  if (Array.isArray(json?.mcpServers)) for (const s of json.mcpServers) pushUrl(s);
  if (Array.isArray(json)) for (const s of json) pushUrl(s);

  // dedupe simples
  return Array.from(new Set(out));
}

// --- keep: fetchAndParse (do meu msg anterior) ou seu fetch normal
// async function fetchAndParse(url: string) { ... }

// --- keep: detectManifestType / extractToolsFromManifest / extract* helpers

// --- NEW: discovery “uma URL” (não-RPC), retornando MCPInfo | null
async function discoverAtHttpUrl(baseUrl: string, path: string): Promise<MCPInfo | null> {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const url = `${normalizedBase}${path}`;
  const parsed = await fetchAndParse(url);
  if (!parsed?.json) return null;

  // 1) se for um manifesto de ferramentas conhecido
  const manifestType = detectManifestType(parsed.json);
  if (manifestType !== 'unknown') {
    const tools = extractToolsFromManifest(parsed.json, manifestType);
    if (tools.length) {
      return {
        id: `restapi-${Date.now()}`,
        name: `Discovery ${path}`,
        base_url: baseUrl,
        discovered_from: path,
        protocol: { protocol: 'restapi', type: 'http', url },
        tools,
        last_updated: new Date().toISOString(),
      };
    }
  }

  // 2) se for índice de servidores (server index), devolve null aqui;
  //    quem chamou decide recursão
  return null;
}

// --- NEW: função recursiva
async function recursiveDiscover(
  baseUrl: string,
  opts: DiscoveryOptions,
): Promise<MCPInfo | null> {
  const maxDepth = opts.maxDepth ?? 1;
  const visited = opts.visited ?? new Set<string>();

  // normaliza “chave” de visita
  const key = baseUrl.replace(/\/+$/, '');
  if (visited.has(key)) return null;
  visited.add(key);

  // 1) Tenta o canônico MCP via JSON-RPC:
  const mcpRpc = await discoverToolsViaMCPJsonRPC(baseUrl);
  if (mcpRpc && mcpRpc.tools?.length) return mcpRpc;

  // primeiro, procurar manifests que já geram tools
  for (const path of DEFAULT_DISCOVERY_PATHS) {
    const info = await discoverAtHttpUrl(baseUrl, path);
    if (info) return info;
  }

  // 3) Se não houve tools, verificar se algum é “índice de servidores”
  //    e, se houver profundidade disponível, seguir recursivamente
  if (maxDepth > 0) {
    for (const path of DEFAULT_DISCOVERY_PATHS) {
      const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
      const url = `${normalizedBase}${path}`;
      const parsed = await fetchAndParse(url);
      if (!parsed?.json) continue;

      if (isServerIndexManifest(parsed.json)) {
        const urls = extractServerUrls(parsed.json);
        for (const u of urls) {
          if (!u || typeof u !== 'string') continue;
          // resolvendo relativos
          const nextUrl = new URL(u, normalizedBase).toString().replace(/\/+$/, '');

          const sub = await recursiveDiscover(nextUrl, {
            maxDepth: maxDepth - 1,
            visited,
          });
          if (sub && sub.tools?.length) return sub; // retorna o primeiro útil
        }
      }
    }
  }

  return null;
}

export async function discoverToolsFromMCP(
  baseUrl: string,
  options: DiscoveryOptions = { maxDepth: 1 }
): Promise<MCPInfo | null> {
  return await recursiveDiscover(baseUrl, {
    maxDepth: options.maxDepth ?? 1,
    visited: options.visited ?? new Set<string>(),
  });
}

export function detectManifestType(json: any): ManifestType {
  // OpenAPI 3.x
  if ((typeof json.openapi === 'string') && json.paths && typeof json.paths === 'object') {
    return 'openapi';
  }
  // OpenAI Plugin (padrões comuns)
  //  - schema_version (v1), name_for_human, api: { type: 'openapi', url: ... }
  if (json?.schema_version || json?.name_for_human || json?.api?.type === 'openapi') {
    return 'ai-plugin';
  }
  // Genérico: lista de tools declaradas
  if (Array.isArray(json?.tools)) {
    return 'generic-manifest';
  }
  return 'unknown';
}


function upper(m: string) { return (m || '').toUpperCase(); }

function safeArray<T>(x: any): T[] { return Array.isArray(x) ? x : []; }

function dedupe<T>(arr: T[], by: (v: T) => string): T[] {
  const m = new Map<string, T>();
  for (const v of arr) { m.set(by(v), v); }
  return Array.from(m.values());
}

// resolve $ref local básico: "#/components/schemas/X"
function resolveRef(doc: any, ref: string): any | null {
  if (!ref || typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  const path = ref.slice(2).split('/');
  let cur = doc;
  for (const p of path) {
    if (!cur || typeof cur !== 'object') return null;
    cur = cur[p];
  }
  return cur ?? null;
}

// Junta parâmetros de path + operação e normaliza
function mergeParameters(doc: any, pathParams: any[], opParams: any[]) {
  const all = [...safeArray<any>(pathParams), ...safeArray<any>(opParams)];
  const normalized = all.map(p => {
    let node = p;
    if (p?.$ref) node = resolveRef(doc, p.$ref) || p;
    return {
      name: node?.name,
      in: node?.in || 'query',
      required: !!node?.required,
      schema: node?.schema || {},
      description: node?.description || '',
    };
  }).filter(p => p.name);
  // dedupe por (in+name)
  return dedupe(normalized, (p) => `${p.in}:${p.name}`);
}

// Pega primeiro schema “útil” do requestBody
function pickRequestBodySchema(doc: any, requestBody: any): any | null {
  if (!requestBody) return null;
  let rb = requestBody;
  if (rb.$ref) rb = resolveRef(doc, rb.$ref) || rb;
  const content = rb?.content || {};
  // ordem preferida
  const prefer = ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data'];
  for (const mt of prefer) {
    const sch = content[mt]?.schema;
    if (sch) return sch.$ref ? (resolveRef(doc, sch.$ref) || sch) : sch;
  }
  // fallback: primeiro schema que achar
  for (const mt of Object.keys(content)) {
    const sch = content[mt]?.schema;
    if (sch) return sch.$ref ? (resolveRef(doc, sch.$ref) || sch) : sch;
  }
  return null;
}

// Extrai schema da PRIMEIRA resposta 2xx com application/json
function pickResponseSchema(doc: any, responses: any): any | null {
  if (!responses || typeof responses !== 'object') return null;
  const codes = Object.keys(responses).filter(c => c.startsWith('2')).sort();
  for (const code of codes) {
    let r = responses[code];
    if (r?.$ref) r = resolveRef(doc, r.$ref) || r;
    const content = r?.content || {};
    const mt = content['application/json'] || content['application/problem+json'] || null;
    const sch = mt?.schema;
    if (sch) return sch.$ref ? (resolveRef(doc, sch.$ref) || sch) : sch;
  }
  return null;
}

// Converte parâmetros + body schema em um JSON Schema de entrada
function buildInputSchemaFromOpenAPI(doc: any, op: any, pathItem: any): any {
  const params = mergeParameters(doc, pathItem?.parameters, op?.parameters);

  const properties: Record<string, any> = {};
  const required: string[] = [];

  // parameters viram propriedades com prefixo opcional por "in"
  for (const p of params) {
    const t = p.schema?.type || 'string';
    properties[p.name] = {
      type: t,
      description: p.description || '',
      in: p.in,
    };
    if (p.required) required.push(p.name);
  }

  // request body schema → mescla propriedades
  const bodySchema = pickRequestBodySchema(doc, op?.requestBody);
  if (bodySchema) {
    let body = bodySchema;
    // flatten simples para "type: object"
    if (body.type === 'object' && body.properties) {
      Object.assign(properties, body.properties);
      if (Array.isArray(body.required)) required.push(...body.required);
    } else {
      // se não for objeto, inclui como "body"
      properties['body'] = body;
      required.push('body');
    }
  }

  const uniqueReq = Array.from(new Set(required));
  return {
    type: 'object',
    properties,
    ...(uniqueReq.length ? { required: uniqueReq } : {}),
  };
}

export function extractToolsFromManifest(json: any, type: ManifestType): MCPTool[] {
  switch (type) {
    case 'ai-plugin':
      return extractToolsFromAIPlugin(json);
    case 'openapi':
      return extractToolsFromOpenAPI(json);
    case 'generic-manifest':
      return extractToolsFromGenericManifest(json);
    default:
      return [];
  }
}

function extractToolsFromAIPlugin(json: any): MCPTool[] {
  const arr = json.commands || json.tools || [];
  if (!Array.isArray(arr)) return [];

  return arr.map((tool: any, idx: number) => {
    const name = tool?.name || `Tool ${idx}`;
    const id = tool?.id || name || `tool-ai-plugin-${idx}`;
    const description = tool?.description || '';
    const method = upper(tool?.method || 'POST');

    // parameters pode vir como lista "leve" OU como schema
    const inputSchema = tool?.parameters || tool?.input_schema || undefined;

    // se for JSON Schema, derive "parameters" amigável
    let parameters: Record<string, any>[] = [];
    const props = inputSchema?.properties;
    if (props && typeof props === 'object') {
      parameters = Object.keys(props).map(k => ({ [k]: props[k]?.type || 'string' }));
    } else if (Array.isArray(tool?.parameters)) {
      parameters = tool.parameters; // já é uma lista
    }

    return {
      id,
      name,
      description,
      method: (['GET','POST','PUT','DELETE','PATCH','HEAD','OPTIONS'].includes(method) ? method : 'POST') as MCPTool['method'],
      parameters,
      input_schema: inputSchema,
      output_schema: undefined, // AI-plugin raramente define saída
      raw: tool,
    };
  });
}

function extractToolsFromOpenAPI(doc: any): MCPTool[] {
  const tools: MCPTool[] = [];
  const paths = doc?.paths;
  if (!paths || typeof paths !== 'object') return tools;

  for (const [path, pathItem] of Object.entries<any>(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue;

    for (const [method, op] of Object.entries<any>(pathItem)) {
      // pula campos que não são operações HTTP
      if (!['get','post','put','delete','patch','head','options','trace'].includes(method)) continue;

      const operation = op?.$ref ? (resolveRef(doc, op.$ref) || op) : op;
      if (!operation || typeof operation !== 'object') continue;

      const id = operation.operationId || `${upper(method)} ${path}`;
      const name = operation.summary || `${upper(method)} ${path}`;
      const description = operation.description || '';

      // input
      const input_schema = buildInputSchemaFromOpenAPI(doc, operation, pathItem);

      // parâmetros “amigáveis”
      const mergedParams = mergeParameters(doc, pathItem.parameters, operation.parameters);
      const parameters = mergedParams.map(p => ({
        [p.name]: p.schema?.type || 'string'
      }));

      // saída
      const output_schema = pickResponseSchema(doc, operation.responses) || undefined;

      tools.push({
        id,
        name,
        description,
        parameters,
        method: upper(method) as MCPTool['method'],
        input_schema,
        output_schema,
        raw: operation,
      });
    }
  }

  return tools;
}

function extractInputSchemaFromOpenAPIOperation(op: any): MCPTool['input_schema'] {
  const properties: Record<string, any> = {};
  const required: string[] = [];

  // parâmetros (query/path/header/cookie)
  if (Array.isArray(op.parameters)) {
    for (const p of op.parameters) {
      if (!p?.name) continue;
      const typ = p?.schema?.type || 'string';
      properties[p.name] = { type: typ, description: p?.description || '' };
      if (p.required) required.push(p.name);
    }
  }

  // corpo
  const content = op?.requestBody?.content || {};
  const mediaTypes = Object.keys(content);
  for (const mt of mediaTypes) {
    const sch = content[mt]?.schema;
    if (sch?.properties) {
      Object.assign(properties, sch.properties);
      if (Array.isArray(sch.required)) required.push(...sch.required);
      break; // pega o primeiro rico em schema
    }
  }

  // fallback
  return {
    type: 'object',
    properties,
    required: required.length ? Array.from(new Set(required)) : undefined,
  };
}

function extractToolsFromGenericManifest(json: any): MCPTool[] {
  if (!Array.isArray(json.tools)) return [];

  return json.tools.map((tool: any, idx: number) => {
    const name = tool?.name || `Tool ${idx}`;
    const id = tool?.id || name || `tool-generic-${idx}`;
    const description = tool?.description || '';
    const method = upper(tool?.method || 'POST');

    const input_schema = tool?.input_schema ?? tool?.inputSchema ?? undefined;
    const output_schema = tool?.output_schema ?? tool?.outputSchema ?? undefined;

    // Deriva parameters se houver JSON Schema
    let parameters: Record<string, any>[] = tool?.parameters || [];
    const props = input_schema?.properties;
    if ((!parameters || parameters.length === 0) && props && typeof props === 'object') {
      parameters = Object.keys(props).map(k => ({ [k]: props[k]?.type || 'string' }));
    }

    return {
      id,
      name,
      description,
      method: (['GET','POST','PUT','DELETE','PATCH','HEAD','OPTIONS'].includes(method) ? method : 'POST') as MCPTool['method'],
      parameters,
      input_schema,
      output_schema,
      raw: tool,
    };
  });
}

export function processManualManifest(json: any): DiscoveryResult {
  const manifestType = detectManifestType(json);
  const tools = extractToolsFromManifest(json, manifestType);

  return {
    tools,
    source: 'manual upload',
    manifestType,
  };
}
