#!/usr/bin/env node
// claude-design-mcp — local design studio, zero dependencies.
//
// Engine: shells out to your local `claude -p` (uses your existing Claude
// subscription). No API key, no reverse engineering of any private endpoint.
// Every model call is appended to .state/.requests.log so you can audit
// exactly what was sent.
//
// Aesthetic harness (mirrors Claude Design's behaviour, re-authored, not copied):
//  - a built-in anti-slop design discipline is injected into every generation;
//  - if a brief is vague and no art direction is given, design_create returns
//    aesthetic QUESTIONS instead of generating, so the caller can ask first.
//
// Output location: generated files land in your WORKING folder (cwd) by
// default; design_iterate saves next to the source file. Pass `dir` to override.
//
// Two modes:
//   node server.mjs                 -> MCP stdio server (for Claude Code)
//   node server.mjs create "brief"  -> direct CLI (use it right now)

import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(ROOT, '.state');            // tool internals only
const LOG = path.join(STATE, '.requests.log');
const SYS_FILE = path.join(STATE, '.system-prompt.txt');
const CLAUDE_BIN = process.env.CLAUDE_DESIGN_BIN || 'claude';
const PLAYWRIGHT_BIN = process.env.CLAUDE_DESIGN_PLAYWRIGHT || 'playwright';

const outDir = (dir) => (dir ? path.resolve(dir) : process.cwd());

// Built-in design discipline, injected on every generation. Re-authored to
// capture the same intent as Claude Design's aesthetic system instructions
// (not a verbatim copy of Anthropic's proprietary prompt).
const SYSTEM_PROMPT = [
  'You are a senior product/web designer and front-end engineer.',
  'When asked to produce a design, output a SINGLE complete, self-contained HTML',
  'document and NOTHING ELSE — no explanation, no markdown code fences.',
  'Start at <!doctype html> and end at </html>.',
  '',
  'Structure rules:',
  '- Inline all CSS in a <style> tag. You may load Google Fonts via <link>.',
  '- No other external JS/CSS dependencies unless the brief explicitly asks.',
  '- Mobile-first responsive, semantic HTML, visible keyboard focus states.',
  '- Respect prefers-reduced-motion. Maintain strong color contrast (WCAG AA).',
  '',
  'Typography:',
  '- Use 1–3 fonts only, from web-safe families or Google Fonts. Helvetica/Inter',
  '  are good defaults. Avoid hard-to-read or overly stylized display faces.',
  '- Set a clear type scale with intentional weights and spacing.',
  '',
  'Color:',
  '- Choose one tone (warm, cool, or neutral) and commit to it.',
  '- Whites and blacks should be subtly tinted, never pure; keep their chroma',
  '  very low (treat ~0.02 as a ceiling). Express colors in oklch where practical.',
  '- Use 0–2 accent colors. Accents share the same chroma and lightness; vary',
  '  only the hue.',
  '',
  'Imagery & SVG:',
  '- Never hand-draw SVGs more complex than basic shapes (square, circle, diamond).',
  '- For photos/illustrations, drop a subtly-striped placeholder box with a small',
  '  monospace label of what belongs there (e.g. "product shot").',
  '',
  'Taste / anti-slop:',
  '- Be distinctive and intentional. Avoid the generic AI-default looks:',
  '  cream+serif+terracotta, near-black+acid-green, and the templated SaaS hero.',
  '- Make deliberate choices that fit the subject. Copy must be specific and human.',
  '- Create original work. Do not reproduce copyrighted or branded UI.',
].join('\n');

// Aesthetic questions surfaced when a brief is too vague to design responsibly.
const AESTHETIC_QUESTIONS = [
  { key: 'vibe', question: 'Overall vibe?', options: ['Minimal & clean', 'Bold & expressive', 'Warm & friendly', 'Editorial / serious'] },
  { key: 'palette', question: 'Color tone?', options: ['Neutral', 'Warm', 'Cool', 'Dark mode'] },
  { key: 'type', question: 'Type feel?', options: ['Modern sans (Helvetica/Inter)', 'Elegant serif', 'Geometric', 'Mono accents'] },
  { key: 'audience', question: 'Who is it for / what mood should it leave?', options: [] },
];

const TOOLS = [
  {
    name: 'design_create',
    description: 'Generate a complete self-contained HTML design from a brief. If the brief is vague and no `aesthetic` is given, returns aesthetic QUESTIONS instead of generating (pass `force:true` to skip). Saves to the working folder (or `dir`).',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'What to design (subject, audience, mood, must-haves).' },
        aesthetic: { type: 'string', description: 'Art direction (vibe, palette, fonts, mood). Providing this skips the question gate.' },
        force: { type: 'boolean', description: 'Generate even if the brief is vague (skip the aesthetic questions).' },
        name: { type: 'string', description: 'Optional output file slug (no extension).' },
        dir: { type: 'string', description: 'Output folder (default: current working folder).' },
        model: { type: 'string', description: 'Optional model override, e.g. claude-opus-4-8.' },
      },
      required: ['brief'],
    },
  },
  {
    name: 'design_iterate',
    description: 'Refine an existing design. Applies your instruction, saves a new versioned file NEXT TO the source (or `dir`). Original untouched.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Existing design file name or path.' },
        instruction: { type: 'string', description: 'The change to apply.' },
        aesthetic: { type: 'string', description: 'Optional art direction to steer the refinement.' },
        dir: { type: 'string', description: 'Output folder (default: the source file\'s folder).' },
        model: { type: 'string' },
      },
      required: ['file', 'instruction'],
    },
  },
  {
    name: 'design_variants',
    description: 'Generate several distinct alternatives for one brief, in parallel. Saves to the working folder (or `dir`).',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string' },
        count: { type: 'integer', description: 'How many variants (default 3).' },
        axis: { type: 'string', description: 'Optional dimension to vary (mood, layout, palette, density...).' },
        aesthetic: { type: 'string', description: 'Optional shared art direction.' },
        dir: { type: 'string', description: 'Output folder (default: current working folder).' },
        model: { type: 'string' },
      },
      required: ['brief'],
    },
  },
  {
    name: 'design_render',
    description: 'Render an HTML design to a PNG screenshot (saved next to the HTML) using Playwright.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Design file name or path.' },
        viewport: { type: 'string', description: 'WIDTH,HEIGHT (default 1280,800).' },
        fullPage: { type: 'boolean', description: 'Capture full scroll height (default true).' },
      },
      required: ['file'],
    },
  },
  {
    name: 'design_questions',
    description: 'Return the aesthetic questions to ask before designing (vibe, palette, type, audience). Mirrors Claude Design asking for direction on an empty brief.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'design_list',
    description: 'List .html designs in a folder (default: current working folder).',
    inputSchema: { type: 'object', properties: { dir: { type: 'string', description: 'Folder to list (default: cwd).' } } },
  },
  {
    name: 'design_get',
    description: 'Return the HTML source of a design file.',
    inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
  },
];

// ---- helpers ----------------------------------------------------------------

async function ensureSetup() {
  await mkdir(STATE, { recursive: true });
  await writeFile(SYS_FILE, SYSTEM_PROMPT);
}

function slugify(s) {
  return String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9가-힣]+/gi, '-')
    .replace(/^-+|-+$/g, '').slice(0, 48) || 'design';
}

function extractHtml(raw) {
  let s = String(raw).replace(/\r/g, '');
  const fence = s.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1];
  const lower = s.toLowerCase();
  let start = lower.indexOf('<!doctype');
  if (start < 0) start = lower.indexOf('<html');
  const end = lower.lastIndexOf('</html>');
  if (start >= 0 && end >= 0) return s.slice(start, end + 7).trim();
  return s.trim();
}

function aestheticClause(a) {
  if (!a) return '';
  return `\n\nArt direction to follow:\n${String(a).trim()}`;
}

// True when the brief gives the model nothing to anchor an aesthetic on.
function isVague(brief) {
  const text = String(brief).trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  const mentionsStyle = /\b(modern|minimal|clean|dark|light|playful|bold|brutalis|glass|neumorph|retro|vintage|elegant|editorial|luxe|luxury|colou?r|palette|font|serif|sans|mono|vibe|mood|warm|cool|neon|pastel|gradient|monochrome|theme)\b/i.test(text)
    || /[가-힣]*(모던|미니멀|심플|다크|밝|화려|따뜻|차분|색|폰트|느낌|무드|팔레트|톤)/.test(text);
  return words < 8 && !mentionsStyle;
}

async function logRequest(tool, meta, prompt) {
  const line = [
    `\n[${new Date().toISOString()}] ${tool} ${meta}`,
    `  system-prompt-file: ${SYS_FILE}`,
    `  prompt:`,
    prompt.split('\n').map((l) => '    ' + l).join('\n'),
    '  ---',
  ].join('\n');
  await appendFile(LOG, line + '\n');
}

function runClaude(prompt, { model } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'text', '--append-system-prompt-file', SYS_FILE];
    if (model) args.push('--model', model);
    args.push('--disallowed-tools', 'Skill', 'Task', 'Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch');
    // big files (full-app rewrites) need a high output-token ceiling or they truncate mid-HTML
    const env = { ...process.env };
    if (!env.CLAUDE_CODE_MAX_OUTPUT_TOKENS) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = process.env.CLAUDE_DESIGN_MAX_TOKENS || '32000';
    const child = spawn(CLAUDE_BIN, args, { shell: true, windowsHide: true, env });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`claude exited ${code}: ${err.slice(0, 600)}`)));
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

function resolveDesign(file) {
  const candidates = [path.resolve(file), path.resolve(process.cwd(), file)];
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(`design not found: ${file}`);
}

// ---- tool implementations ---------------------------------------------------

async function design_create({ brief, aesthetic, force, name, model, dir }) {
  // mirror Claude Design: don't design blind — ask for aesthetic first
  if (!aesthetic && !force && isVague(brief)) {
    return {
      needsAesthetic: true,
      questions: AESTHETIC_QUESTIONS,
      note: 'Brief is vague and no art direction was given. Ask the user these, then call design_create again with `aesthetic` set — or pass force:true to generate anyway.',
    };
  }
  await ensureSetup();
  const prompt = `Design brief:\n${brief}${aestheticClause(aesthetic)}\n\nProduce the complete HTML document now.`;
  const slug = slugify(name || brief);
  const file = path.join(outDir(dir), `${slug}.html`);
  await logRequest('design_create', `-> ${file} model=${model || 'default'}`, prompt);
  const html = extractHtml(await runClaude(prompt, { model }));
  if (!/<html|<!doctype/i.test(html)) throw new Error(`no HTML produced; head: ${html.slice(0, 200)}`);
  await writeFile(file, html);
  return { file, bytes: html.length };
}

async function design_iterate({ file, instruction, aesthetic, model, dir }) {
  await ensureSetup();
  const src = resolveDesign(file);
  const existing = await readFile(src, 'utf8');
  const prompt =
    `Here is an existing HTML design:\n\n${existing}\n\n` +
    `Apply this change: ${instruction}${aestheticClause(aesthetic)}\n\n` +
    `Return the COMPLETE updated HTML document (the whole file), nothing else.`;
  const base = path.basename(src).replace(/\.html$/i, '');
  const m = base.match(/^(.*)-v(\d+)$/);
  const next = m ? `${m[1]}-v${Number(m[2]) + 1}` : `${base}-v2`;
  const out = path.join(dir ? path.resolve(dir) : path.dirname(src), `${next}.html`);
  await logRequest('design_iterate', `${path.basename(src)} -> ${out} model=${model || 'default'}`, `change: ${instruction}`);
  const html = extractHtml(await runClaude(prompt, { model }));
  if (!/<html|<!doctype/i.test(html)) throw new Error(`no HTML produced; head: ${html.slice(0, 200)}`);
  await writeFile(out, html);
  return { file: out, from: src, bytes: html.length };
}

async function design_variants({ brief, count = 3, axis, aesthetic, model, dir }) {
  await ensureSetup();
  const n = Math.max(1, Math.min(6, Number(count) || 3));
  const slug = slugify(brief);
  const base = outDir(dir);
  const jobs = Array.from({ length: n }, (_, i) => {
    const lens = axis
      ? `Vary along this axis: ${axis}.`
      : `Use a clearly different mood, layout, and palette from the other variants.`;
    const prompt = `Design brief:\n${brief}${aestheticClause(aesthetic)}\n\nThis is variant ${i + 1} of ${n}. ${lens}\n\nProduce the complete HTML document now.`;
    const out = path.join(base, `${slug}-var${i + 1}.html`);
    return logRequest('design_variants', `-> ${out}`, prompt)
      .then(() => runClaude(prompt, { model }))
      .then(async (raw) => {
        const html = extractHtml(raw);
        if (!/<html|<!doctype/i.test(html)) throw new Error(`variant ${i + 1}: no HTML`);
        await writeFile(out, html);
        return { file: out, bytes: html.length };
      });
  });
  return { variants: await Promise.all(jobs) };
}

function design_render({ file, viewport = '1280,800', fullPage = true }) {
  const src = resolveDesign(file);
  const png = src.replace(/\.html$/i, '') + '.png';
  const url = 'file:///' + src.replace(/\\/g, '/');
  const args = ['screenshot', '--viewport-size', viewport];
  if (fullPage) args.push('--full-page');
  args.push(url, png);
  return new Promise((resolve, reject) => {
    const env = { ...process.env, NODE_OPTIONS: '' }; // playwright's node rejects --use-system-ca
    const child = spawn(PLAYWRIGHT_BIN, args, { shell: true, windowsHide: true, env });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new Error(`playwright failed: ${e.message}`)));
    child.on('close', (code) =>
      code === 0 ? resolve({ image: png }) : reject(new Error(`playwright exited ${code}: ${err.slice(0, 400)}`)));
  });
}

async function design_questions() {
  return { questions: AESTHETIC_QUESTIONS };
}

async function design_list({ dir } = {}) {
  const target = dir ? path.resolve(dir) : process.cwd();
  const files = (await readdir(target)).filter((f) => f.endsWith('.html'));
  return { dir: target, designs: files };
}

async function design_get({ file }) {
  const src = resolveDesign(file);
  return { file: src, html: await readFile(src, 'utf8') };
}

const IMPL = { design_create, design_iterate, design_variants, design_render, design_questions, design_list, design_get };

// ---- MCP stdio server (newline-delimited JSON-RPC 2.0) ----------------------

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'claude-design-mcp', version: '0.3.0' },
    }});
  }
  if (method === 'notifications/initialized') return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    const fn = IMPL[params?.name];
    if (!fn) return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown tool ${params?.name}` } });
    try {
      const result = await fn(params.arguments || {});
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } });
    } catch (e) {
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `error: ${e.message}` }], isError: true } });
    }
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
}

function runMcp() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) Promise.resolve().then(() => handle(JSON.parse(line))).catch((e) => process.stderr.write(`parse/handle error: ${e.message}\n`));
    }
  });
  process.stderr.write('claude-design-mcp ready (stdio)\n');
}

// ---- direct CLI -------------------------------------------------------------

async function runCli(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'create') console.log(JSON.stringify(await design_create({ brief: rest.join(' '), force: true }), null, 2));
    else if (cmd === 'iterate') console.log(JSON.stringify(await design_iterate({ file: rest[0], instruction: rest.slice(1).join(' ') }), null, 2));
    else if (cmd === 'variants') console.log(JSON.stringify(await design_variants({ brief: rest.slice(1).join(' ') || rest[0], count: Number(rest[0]) || 3 }), null, 2));
    else if (cmd === 'render') console.log(JSON.stringify(await design_render({ file: rest[0], viewport: rest[1] || '1280,800' }), null, 2));
    else if (cmd === 'questions') console.log(JSON.stringify(await design_questions(), null, 2));
    else if (cmd === 'list') console.log(JSON.stringify(await design_list({ dir: rest[0] }), null, 2));
    else if (cmd === 'get') console.log((await design_get({ file: rest[0] })).html);
    else {
      console.log('usage: node server.mjs <create|iterate|variants|render|questions|list|get> ...');
      console.log('  create "<brief>"            -> writes to current folder (CLI skips the question gate)');
      console.log('  iterate <file> "<change>"   -> writes next to <file>');
      console.log('  variants <count> "<brief>"  -> writes to current folder');
      console.log('  render <file> [W,H]         -> PNG next to <file>');
      console.log('  questions | list [dir] | get <file>');
    }
  } catch (e) {
    console.error('error:', e.message);
    process.exit(1);
  }
}

if (process.argv.slice(2).length) runCli(process.argv.slice(2));
else runMcp();
