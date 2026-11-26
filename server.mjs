import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');

// Small .env reader (no dependency needed).
try {
  const envText = await fs.readFile(path.join(__dirname, '.env'), 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
    if (!process.env[key]) process.env[key] = value;
  }
} catch {}

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4173);
const MCP_URL = process.env.FIVERR_MCP_URL || 'https://mcp.fiverr.com/mcp';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1/chat/completions';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

class FiverrMcpClient {
  constructor(url) {
    this.url = url;
    this.sessionId = null;
    this.protocolVersion = '2025-03-26';
    this.nextId = 1;
    this.initialized = false;
    this.tools = null;
    this.pendingInit = null;
  }

  async parseResponse(response) {
    const raw = await response.text();
    if (!raw) return null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream') || raw.startsWith('event:') || raw.startsWith('data:')) {
      const blocks = raw.split(/\r?\n\r?\n/);
      for (const block of blocks) {
        const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
        if (!data || data === '[DONE]') continue;
        try { return JSON.parse(data); } catch {}
      }
      throw new Error(`MCP returned an unrecognized event-stream response: ${raw.slice(0, 500)}`);
    }
    try { return JSON.parse(raw); }
    catch { throw new Error(`MCP returned non-JSON data: ${raw.slice(0, 500)}`); }
  }

  async post(payload, { notification = false, initializing = false } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream'
    };
    if (this.sessionId && !initializing) headers['Mcp-Session-Id'] = this.sessionId;
    if (this.sessionId && !initializing) headers['MCP-Protocol-Version'] = this.protocolVersion;

    const response = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(35000)
    });
    const newSession = response.headers.get('mcp-session-id');
    if (newSession) this.sessionId = newSession;

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Fiverr MCP HTTP ${response.status}: ${detail.slice(0, 700) || response.statusText}`);
    }
    if (notification || response.status === 202) return null;
    const parsed = await this.parseResponse(response);
    if (parsed?.error) {
      const message = parsed.error.message || JSON.stringify(parsed.error);
      throw new Error(`Fiverr MCP: ${message}`);
    }
    return parsed?.result ?? parsed;
  }

  async initialize() {
    if (this.initialized) return;
    if (this.pendingInit) return this.pendingInit;
    this.pendingInit = (async () => {
      const initPayload = {
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'initialize',
        params: {
          protocolVersion: this.protocolVersion,
          capabilities: {},
          clientInfo: { name: 'fiverr-freelancer-discovery-dashboard', version: '1.0.0' }
        }
      };
      const initResult = await this.post(initPayload, { initializing: true });
      if (initResult?.protocolVersion) this.protocolVersion = initResult.protocolVersion;
      await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { notification: true });
      this.initialized = true;
      this.tools = null;
    })();
    try { await this.pendingInit; }
    finally { this.pendingInit = null; }
  }

  async request(method, params = {}) {
    await this.initialize();
    const payload = { jsonrpc: '2.0', id: this.nextId++, method, params };
    try {
      return await this.post(payload);
    } catch (error) {
      // A remote MCP session can expire. Re-initialize once, then retry the request.
      if (/session|404|410/i.test(error.message)) {
        this.initialized = false;
        this.sessionId = null;
        await this.initialize();
        const retry = { jsonrpc: '2.0', id: this.nextId++, method, params };
        return await this.post(retry);
      }
      throw error;
    }
  }

  async listTools() {
    if (!this.tools) {
      const result = await this.request('tools/list', {});
      this.tools = result?.tools || [];
    }
    return this.tools;
  }

  async callTool(name, args) {
    const result = await this.request('tools/call', { name, arguments: args });
    if (result?.isError) {
      const text = (result.content || []).map(x => x.text || '').join('\n');
      throw new Error(text || `Fiverr MCP tool ${name} failed.`);
    }
    return result;
  }
}

const mcp = new FiverrMcpClient(MCP_URL);

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

async function readBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Request body is too large.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function getProperties(tool) {
  return tool?.inputSchema?.properties || tool?.input_schema?.properties || {};
}
function typeOf(prop) {
  return Array.isArray(prop?.type) ? prop.type[0] : (prop?.type || 'string');
}
function enumValue(prop, requested) {
  if (!Array.isArray(prop?.enum) || !prop.enum.length) return requested;
  const normalize = value => String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
  const wanted = normalize(requested);
  const exact = prop.enum.find(value => normalize(value) === wanted);
  if (exact !== undefined) return exact;
  const partial = prop.enum.find(value => {
    const option = normalize(value);
    return option.includes(wanted) || wanted.includes(option);
  });
  return partial;
}

function valueForProperty(name, prop, search) {
  const key = name.toLowerCase();
  const type = typeOf(prop);
  if (/project|brief|description|query|request|work|service/.test(key)) return search.projectBrief;
  if (/seller_location|location|country/.test(key)) return search.country && search.country !== 'All countries' ? (type === 'array' ? [search.country] : search.country) : undefined;
  if (/seller_level|level/.test(key)) return search.sellerLevel && search.sellerLevel !== 'Any level' ? enumValue(prop, search.sellerLevel) : undefined;
  if (/seller_language|language/.test(key)) return search.language && search.language !== 'Any language' ? enumValue(prop, search.language) : undefined;
  if (/delivery_time|delivery/.test(key)) return search.deliveryTime && search.deliveryTime !== 'Any delivery time' ? enumValue(prop, search.deliveryTime) : undefined;
  if (/budget|price_range|price/.test(key)) {
    const hasMin = search.searchBudgetMin !== '' && search.searchBudgetMin != null;
    const hasMax = search.searchBudgetMax !== '' && search.searchBudgetMax != null;
    if (!hasMin && !hasMax) return undefined;
    const minimum = hasMin ? Number(search.searchBudgetMin) : 0;
    const maximum = hasMax ? Number(search.searchBudgetMax) : null;
    if (type === 'object') return { min: minimum, ...(maximum != null ? { max: maximum } : {}) };
    if (type === 'number' || type === 'integer') return maximum ?? minimum;
    if (type === 'array') return [minimum, ...(maximum != null ? [maximum] : [])];
    return `${hasMin ? `$${minimum}` : 'No minimum'} to ${hasMax ? `$${maximum}` : 'no maximum'} USD`;
  }
  return undefined;
}

function buildFindArgs(tool, search) {
  const properties = getProperties(tool);
  const args = {};
  for (const [name, prop] of Object.entries(properties)) {
    const value = valueForProperty(name, prop, search);
    if (value !== undefined) args[name] = value;
  }
  const required = tool?.inputSchema?.required || tool?.input_schema?.required || [];
  for (const name of required) {
    if (args[name] !== undefined) continue;
    const prop = properties[name] || {};
    const type = typeOf(prop);
    if (type === 'string') args[name] = search.projectBrief;
    else if (type === 'object') args[name] = {};
    else if (type === 'array') args[name] = [];
  }
  if (!Object.keys(args).length) args.project_description = search.projectBrief;
  return args;
}

function buildUsernameArgs(tool, username) {
  const properties = getProperties(tool);
  const args = {};
  for (const [name, prop] of Object.entries(properties)) {
    if (/username|user_name|seller|handle/i.test(name)) {
      args[name] = typeOf(prop) === 'array' ? [username] : username;
    } else if (/limit/i.test(name)) {
      args[name] = 50;
    }
  }
  const required = tool?.inputSchema?.required || tool?.input_schema?.required || [];
  for (const name of required) {
    if (args[name] === undefined && /user|seller|name|handle/i.test(name)) args[name] = username;
  }
  if (!Object.keys(args).length) args.username = username;
  return args;
}

function parseTextJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  for (const candidate of [trimmed, trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')]) {
    try { return JSON.parse(candidate); } catch {}
  }
  const firstObject = trimmed.indexOf('{');
  const firstArray = trimmed.indexOf('[');
  const start = [firstObject, firstArray].filter(x => x >= 0).sort((a,b) => a-b)[0];
  if (start != null) {
    for (let end = trimmed.length; end > start; end--) {
      const piece = trimmed.slice(start, end).trim().replace(/```$/, '').trim();
      try { return JSON.parse(piece); } catch {}
    }
  }
  return null;
}

function payloadsFromMcp(result) {
  const payloads = [];
  if (result?.structuredContent) payloads.push(result.structuredContent);
  if (result?.data) payloads.push(result.data);
  if (result?.result) payloads.push(result.result);
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (item?.json) payloads.push(item.json);
      if (item?.text) {
        const parsed = parseTextJson(item.text);
        if (parsed) payloads.push(parsed);
        else {
          const urls = [...item.text.matchAll(/https?:\/\/(?:www\.)?fiverr\.com\/([a-zA-Z0-9_-]+)/gi)];
          for (const match of urls) payloads.push({ username: match[1], profile_url: match[0], name: match[1].replace(/[-_]/g, ' ') });
        }
      }
    }
  }
  if (!payloads.length) payloads.push(result);
  return payloads;
}

function walkObjects(value, visit, depth = 0) {
  if (depth > 12 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) walkObjects(item, visit, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    visit(value);
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') walkObjects(child, visit, depth + 1);
    }
  }
}

function first(obj, keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (value != null && value !== '') return value;
  }
  return undefined;
}

function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const clean = value.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (clean) return Number(clean[0]);
  }
  if (value && typeof value === 'object') {
    return toNumber(first(value, ['amount', 'value', 'price', 'min', 'starting_at']));
  }
  return null;
}

function normalizeCandidates(result) {
  const candidates = [];
  const seen = new Set();
  for (const payload of payloadsFromMcp(result)) {
    walkObjects(payload, obj => {
      const username = first(obj, ['username', 'seller_username', 'sellerUsername', 'user_name', 'userName', 'handle', 'seller_handle']);
      const rawProfileUrl = first(obj, ['profile_url', 'profileUrl', 'seller_url', 'sellerUrl']);
      const rawUrl = first(obj, ['url', 'link', 'href']);
      const profileUrl = [rawProfileUrl, rawUrl].find(v => typeof v === 'string' && /fiverr\.com\//i.test(v));
      const name = first(obj, ['seller_name', 'sellerName', 'display_name', 'displayName', 'name', 'full_name', 'fullName']);
      if (!username && !profileUrl) return;
      const key = String(username || profileUrl).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const locationValue = first(obj, ['seller_location', 'location', 'country', 'seller_country', 'country_name']);
      const rating = toNumber(first(obj, ['rating', 'seller_rating', 'average_rating', 'score']));
      const reviewCount = toNumber(first(obj, ['review_count', 'reviews_count', 'reviews', 'total_reviews']));
      const profile = profileUrl || (username ? `https://www.fiverr.com/${encodeURIComponent(String(username))}` : '');
      candidates.push({
        id: key,
        username: username ? String(username) : '',
        name: String(name || username || 'Fiverr seller'),
        profileUrl: profile,
        location: typeof locationValue === 'object' ? (first(locationValue, ['country', 'name', 'label']) || JSON.stringify(locationValue)) : String(locationValue || 'Not returned'),
        rating,
        reviewCount,
        minGigPrice: toNumber(first(obj, ['min_gig_price', 'minimum_gig_price', 'starting_price', 'startingPrice', 'min_price'])),
        maxGigPrice: null,
        gigTitles: [],
        raw: obj
      });
    });
  }
  return candidates;
}

function extractGigs(result) {
  const gigs = [];
  const seen = new Set();
  for (const payload of payloadsFromMcp(result)) {
    walkObjects(payload, obj => {
      const title = first(obj, ['gig_title', 'gigTitle', 'title', 'name', 'service_title', 'serviceTitle']);
      const price = toNumber(first(obj, ['price', 'starting_price', 'startingPrice', 'amount', 'starting_at', 'min_price']));
      const currency = first(obj, ['currency', 'currency_code', 'currencyCode']) || 'USD';
      const gigUrl = first(obj, ['gig_url', 'gigUrl', 'url', 'link', 'href']);
      if (!title && price == null) return;
      const key = `${String(title || '')}|${String(price ?? '')}|${String(gigUrl || '')}`;
      if (seen.has(key)) return;
      seen.add(key);
      gigs.push({ title: String(title || 'Published Gig'), price, currency: String(currency), url: typeof gigUrl === 'string' ? gigUrl : '' });
    });
  }
  return gigs;
}

function extractText(result) {
  if (!result) return '';
  if (Array.isArray(result.content)) return result.content.map(x => x.text || '').filter(Boolean).join('\n');
  return JSON.stringify(result, null, 2);
}

async function searchFiverr(search) {
  const tools = await mcp.listTools();
  const findTool = tools.find(t => t.name === 'find_freelancers');
  if (!findTool) throw new Error('The connected Fiverr MCP server did not advertise find_freelancers.');
  const args = buildFindArgs(findTool, search);
  const result = await mcp.callTool('find_freelancers', args);
  const candidates = normalizeCandidates(result);
  const enrichmentNotes = [];

  const gigsTool = tools.find(t => t.name === 'list_seller_gigs');
  if (gigsTool && candidates.length) {
    // Fiverr MCP returns at most five candidates for one search. Enrich only these returned sellers.
    for (const candidate of candidates.slice(0, 5)) {
      if (!candidate.username) continue;
      try {
        const gigResult = await mcp.callTool('list_seller_gigs', buildUsernameArgs(gigsTool, candidate.username));
        const gigs = extractGigs(gigResult);
        candidate.gigTitles = gigs.map(g => g.title).filter(Boolean).slice(0, 8);
        let prices = gigs.map(g => g.price).filter(p => p != null && Number.isFinite(p));
        if (!prices.length) {
          const plainText = extractText(gigResult);
          prices = [...plainText.matchAll(/\$\s?([\d,]+(?:\.\d+)?)/g)].map(match => Number(match[1].replace(/,/g, ''))).filter(Number.isFinite);
        }
        if (prices.length) {
          candidate.minGigPrice = Math.min(...prices);
          candidate.maxGigPrice = Math.max(...prices);
        }
      } catch (error) {
        enrichmentNotes.push(`${candidate.username}: Gig price enrichment failed (${error.message})`);
      }
    }
  }

  const min = search.minGigPrice === '' || search.minGigPrice == null ? null : Number(search.minGigPrice);
  const max = search.maxGigPrice === '' || search.maxGigPrice == null ? null : Number(search.maxGigPrice);
  let filtered = candidates;
  let uncertainCount = 0;
  if (min != null || max != null) {
    filtered = candidates.filter(candidate => {
      if (candidate.minGigPrice == null) { uncertainCount++; return true; }
      if (min != null && candidate.minGigPrice < min) return false;
      if (max != null && candidate.minGigPrice > max) return false;
      return true;
    });
  }

  return {
    candidates: filtered,
    totalReturned: candidates.length,
    filteredOut: candidates.length - filtered.length,
    unknownPriceCount: uncertainCount,
    enrichmentNotes,
    rawText: extractText(result),
    argsSent: args,
    toolsAvailable: tools.map(t => t.name)
  };
}

async function createDraft({ candidate, projectBrief, customInstruction = '' }) {
  const sellerName = candidate?.name || candidate?.username || 'there';
  const services = Array.isArray(candidate?.gigTitles) ? candidate.gigTitles.join(', ') : '';
  const basePrompt = `Write one concise, professional Fiverr inquiry to this freelancer. Be honest and relevant; do not imply they advertised a service they did not. Ask whether they can take on the described adjacent/custom work. Do not use deceptive wording or pretend this is a previous conversation.\n\nFreelancer: ${sellerName}\nListed services: ${services || 'Not available'}\nProject requirement: ${projectBrief}\nAdditional instruction: ${customInstruction || 'None'}\n\nReturn only the message, 70-120 words maximum.`;

  if (OPENAI_API_KEY) {
    const response = await fetch(OPENAI_BASE_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: OPENAI_MODEL, temperature: 0.7, messages: [
        { role: 'system', content: 'You write clear, honest, individually relevant service inquiries. Never help conceal bulk automation or evade a platform anti-spam system.' },
        { role: 'user', content: basePrompt }
      ] }),
      signal: AbortSignal.timeout(30000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error?.message || `AI provider returned HTTP ${response.status}`);
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('The AI provider returned an empty draft.');
    return { draft: text, provider: OPENAI_MODEL };
  }

  const draft = `Hi ${sellerName},\n\nI came across your Fiverr profile and noticed your work in ${services || 'your listed services'}. I’m looking for help with a related project: ${projectBrief}\n\nIs this something you would be comfortable taking on, even if it is a little different from your current Gig packages? If so, could you let me know what information you would need and whether you would be open to discussing the scope here on Fiverr?\n\nThank you!`;
  return { draft, provider: 'Built-in draft (no AI key configured)' };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon'
};

async function serveStatic(urlPath, res) {
  const safePath = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath);
  const normalized = path.normalize(safePath).replace(/^([.][.][/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, normalized);
  if (!filePath.startsWith(PUBLIC_DIR)) return json(res, 403, { error: 'Forbidden' });
  try {
    const data = await fs.readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  } catch {
    json(res, 404, { error: 'Not found' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, { ok: true, app: 'Fiverr Finder', mcpEndpoint: MCP_URL, aiConfigured: Boolean(OPENAI_API_KEY), host: HOST, port: PORT });
    }
    if (req.method === 'GET' && url.pathname === '/api/taxonomy') {
      const [taxonomyRaw, countriesRaw] = await Promise.all([
        fs.readFile(path.join(DATA_DIR, 'taxonomy.json'), 'utf8'), fs.readFile(path.join(DATA_DIR, 'countries.json'), 'utf8')
      ]);
      return json(res, 200, { taxonomy: JSON.parse(taxonomyRaw), countries: JSON.parse(countriesRaw) });
    }
    if (req.method === 'GET' && url.pathname === '/api/mcp-status') {
      const tools = await mcp.listTools();
      return json(res, 200, { connected: true, endpoint: MCP_URL, tools: tools.map(t => t.name), note: 'Search is read-only and returns up to five freelancers per search.' });
    }
    if (req.method === 'POST' && url.pathname === '/api/search') {
      const body = await readBody(req);
      if (!body.projectBrief || typeof body.projectBrief !== 'string' || body.projectBrief.trim().length < 8) {
        return json(res, 400, { error: 'Describe the project in at least 8 characters so Fiverr MCP can find relevant matches.' });
      }
      const result = await searchFiverr(body);
      return json(res, 200, result);
    }
    if (req.method === 'POST' && url.pathname === '/api/draft') {
      const body = await readBody(req);
      if (!body.projectBrief || !body.candidate) return json(res, 400, { error: 'A freelancer and project description are required.' });
      const result = await createDraft(body);
      return json(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/')) return json(res, 404, { error: 'API route not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
    return await serveStatic(url.pathname, res);
  } catch (error) {
    console.error(`[${new Date().toISOString()}]`, error);
    return json(res, 502, { error: error.message || 'Unexpected server error', hint: 'Check internet access and the official Fiverr MCP endpoint. The dashboard does not scrape Fiverr pages.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Fiverr Freelancer Discovery Dashboard running at http://${HOST}:${PORT}`);
  console.log(`Fiverr MCP endpoint: ${MCP_URL}`);
  console.log('No Fiverr login or API key is needed for official MCP search.');
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
