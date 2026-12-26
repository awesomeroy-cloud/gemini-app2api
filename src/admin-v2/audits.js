'use strict';

import { L, t } from './i18n.js';
import {
  $,
  DEMO,
  S,
  el,
  icon,
  btn,
  badge,
  notice,
  mono,
  num,
  finite,
  date,
  duration,
  empty,
  table,
  panel,
  select,
  formatBytes,
  toast,
  copy,
  download,
  safeError,
  api,
  confirmDialog,
  hooks,
} from './state.js';

let auditsSearchTimer = null;
let auditInspectSeq = 0;
let auditLoadSeq = 0;
function syncAuditRouteActions() {
  const refreshBtn = $('refresh-audits');
  if (refreshBtn) refreshBtn.disabled = S.audits.loading;
  const clearBtn = $('clear-audits');
  if (clearBtn) clearBtn.disabled = S.audits.loading || !S.audits.total;
}
async function loadAudits({ reset = false, loadFacets = false, beforeId = '', afterId = '' } = {}) {
  if (!S.authenticated || DEMO) return;
  const a = S.audits;
  const seq = ++auditLoadSeq;
  const epoch = S.epoch;
  if (reset) { a.beforeId = ''; a.afterId = ''; }
  else { a.beforeId = beforeId; a.afterId = afterId; }
  a.loading = true; a.error = ''; a.loadedOnce = true;
  if (S.route === 'audits') { hooks.updateContent(); syncAuditRouteActions(); }
  try {
    const params = new URLSearchParams();
    params.set('limit', String(a.limit || 50));
    if (a.q) params.set('q', a.q);
    if (a.status) params.set('status', a.status);
    if (a.model) params.set('model', a.model);
    if (a.account) params.set('account', a.account);
    if (a.issue) params.set('issue', a.issue);
    if (a.tools) params.set('tools', a.tools);
    if (a.path) params.set('path', a.path);
    if (a.beforeId) params.set('before_id', String(a.beforeId));
    if (a.afterId) params.set('after_id', String(a.afterId));
    const reqs = [api(`/audits?${params.toString()}`)];
    if (loadFacets || !a.facets) reqs.push(api('/audits?models=1'));
    const [listRes, facetsRes] = await Promise.all(reqs);
    if (seq !== auditLoadSeq || epoch !== S.epoch || !S.authenticated) return;
    a.items = Array.isArray(listRes.items) ? listRes.items : [];
    a.total = Number(listRes.total || 0);
    a.hasMore = Boolean(listRes.has_older ?? listRes.has_more);
    a.hasNewer = Boolean(listRes.has_newer);
    if (facetsRes) a.facets = facetsRes;
  } catch (error) {
    if (seq !== auditLoadSeq || epoch !== S.epoch) return;
    a.error = safeError(error);
  } finally {
    if (seq === auditLoadSeq && epoch === S.epoch) {
      a.loading = false;
      if (S.route === 'audits') { hooks.updateContent(); syncAuditRouteActions(); }
    }
  }
}
function closeAuditDrawer() {
  auditInspectSeq++;
  const a = S.audits;
  a.selectedId = null; a.detail = null; a.detailLoading = false;
  const drawer = $('audit-drawer'), backdrop = $('audit-drawer-backdrop');
  if (drawer) { drawer.hidden = true; drawer.replaceChildren(); }
  if (backdrop) backdrop.hidden = true;
  document.querySelectorAll('.audit-table-wrap tbody tr.is-selected').forEach(tr => tr.classList.remove('is-selected'));
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && S.audits.selectedId !== null && !$('action-dialog')?.open) closeAuditDrawer();
});
function auditKvGrid(pairs) {
  return el('div', { class: 'audit-kv-grid' }, pairs.map(([k, v]) =>
    el('div', { class: 'audit-kv-card' }, el('div', { class: 'audit-kv-key' }, k), el('div', { class: 'audit-kv-val' }, v ?? '-'))));
}
function renderInlineMd(text) {
  const frag = document.createDocumentFragment();
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) frag.append(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('`')) frag.append(el('code', {}, tok.slice(1, -1)));
    else if (tok.startsWith('**')) frag.append(el('strong', {}, tok.slice(2, -2)));
    else frag.append(el('em', {}, tok.slice(1, -1)));
    last = m.index + tok.length;
  }
  if (last < text.length) frag.append(document.createTextNode(text.slice(last)));
  return frag;
}
function prettyJsonText(raw) {
  if (!raw) return '';
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; }
}
function renderHighlightedJson(raw) {
  const pre = el('pre', { tabindex: '0' });
  const formatted = prettyJsonText(raw);
  if (!formatted || formatted.length > 120000) { pre.textContent = formatted || ''; return pre; }
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let last = 0, m;
  while ((m = re.exec(formatted)) !== null) {
    if (m.index > last) pre.append(document.createTextNode(formatted.slice(last, m.index)));
    if (m[1] !== undefined) pre.append(el('span', { class: m[2] ? 'json-key' : 'json-str' }, m[1]), ...(m[2] ? [document.createTextNode(m[2])] : []));
    else if (m[3] !== undefined) pre.append(el('span', { class: m[3] === 'null' ? 'json-null' : 'json-bool' }, m[3]));
    else pre.append(el('span', { class: 'json-num' }, m[0]));
    last = m.index + m[0].length;
  }
  if (last < formatted.length) pre.append(document.createTextNode(formatted.slice(last)));
  return pre;
}
function renderSafeMarkdown(text) {
  const str = String(text || '');
  const trimmed = str.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try { JSON.parse(trimmed); return renderHighlightedJson(trimmed); } catch {}
  }
  if (str.length > 100000) return el('div', { class: 'text-prewrap' }, str);
  const root = el('div', { class: 'md-prose' });
  const lines = str.replace(/\r\n/g, '\n').split('\n');
  const isBlockStart = (l) => /^`{3,}|^#{1,6}\s+\S|^\s*[-*]\s+/.test(l) || /^\s*\d+\.\s+/.test(l) || /^>\s?/.test(l);
  let i = 0;
  while (i < lines.length) {
    const startIdx = i;
    const line = lines[i];
    const fence = line.match(/^(`{3,})([^\n]*)$/);
    if (fence) {
      const fenceLen = fence[1].length;
      const lang = fence[2].trim().split(/\s+/)[0] || 'text';
      const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`);
      const codeLines = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) { codeLines.push(lines[i]); i++; }
      if (i < lines.length) i++;
      const codeText = codeLines.join('\n');
      root.append(el('div', { class: 'md-code-wrap' },
        el('div', { class: 'md-code-head' }, el('span', {}, lang), btn(t('copy'), () => copy(codeText), { class: 'compact quiet' })),
        el('pre', { tabindex: '0' }, el('code', {}, codeText)),
      ));
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.+)$/);
    if (h) { root.append(el(`h${Math.min(4, h[1].length)}`, {}, renderInlineMd(h[2]))); i++; continue; }
    if (/^\s*[-*]\s+/.test(line)) {
      const ul = el('ul', {});
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        ul.append(el('li', {}, renderInlineMd(lines[i].replace(/^\s*[-*]\s+/, ''))));
        i++;
      }
      root.append(ul); continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = el('ol', {});
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        ol.append(el('li', {}, renderInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ''))));
        i++;
      }
      root.append(ol); continue;
    }
    if (/^>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { qLines.push(lines[i].replace(/^>\s?/, '')); i++; }
      root.append(el('blockquote', {}, renderInlineMd(qLines.join('\n')))); continue;
    }
    if (!line.trim()) { i++; continue; }
    const pLines = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      pLines.push(lines[i]); i++;
    }
    if (!pLines.length && i === startIdx) { pLines.push(lines[i]); i++; }
    root.append(el('p', {}, renderInlineMd(pLines.join('\n'))));
  }
  return root;
}
function auditBlockCard(block) {
  const bType = block.type || 'text';
  const roleCls = bType === 'tool_call' || bType === 'tool_result'
    ? 'chat-block--tool'
    : block.role === 'assistant' ? 'chat-block--assistant'
    : block.role === 'system' || block.role === 'developer' ? 'chat-block--system'
    : 'chat-block--user';
  const metaNodes = [badge(bType, '')];
  if (block.role) metaNodes.push(badge(block.role, block.role === 'assistant' ? 'teal' : block.role === 'system' || block.role === 'developer' ? 'amber' : ''));
  if (block.name) metaNodes.push(mono(block.name));
  const rawSource = block.text || block.args || '';
  if (rawSource) {
    const single = String(rawSource).replace(/\s+/g, ' ').trim();
    const preview = single.length > 96 ? `${single.slice(0, 96)}…` : single;
    if (preview) metaNodes.push(el('span', { class: 'chat-block__preview' }, preview));
    metaNodes.push(el('span', { class: 'chat-block__len' }, `${num(rawSource.length)} chars`));
  }
  const bodyEl = el('div', { class: 'chat-block__body' });
  let rendered = false;
  let showRaw = false;
  const paintBody = () => {
    const nodes = [];
    const toolbar = el('div', { class: 'chat-block__toolbar' });
    if (block.text) {
      toolbar.append(btn(showRaw ? L('Formatted', '格式化') : L('Raw', '純文字'), () => { showRaw = !showRaw; paintBody(); }, { class: 'compact quiet' }));
    }
    toolbar.append(btn([icon('copy'), t('copy')], () => copy(rawSource), { class: 'compact quiet' }));
    nodes.push(toolbar);
    const contentWrap = el('div', { class: 'chat-block__content' });
    if (block.args) contentWrap.append(renderHighlightedJson(block.args));
    if (block.text) contentWrap.append(showRaw ? el('div', { class: 'text-prewrap' }, block.text) : renderSafeMarkdown(block.text));
    nodes.push(contentWrap);
    bodyEl.replaceChildren(...nodes);
  };
  const details = el('details', { class: `chat-block ${roleCls}` },
    el('summary', { class: 'chat-block__summary' }, ...metaNodes),
    bodyEl,
  );
  details.addEventListener('toggle', () => {
    if (details.open && !rendered) { rendered = true; paintBody(); }
  });
  return details;
}
function auditCodePanel(title, text) {
  const content = text == null || text === '' ? '' : String(text);
  const trimmed = content.trim();
  const isJson = (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'));
  const bodyNode = !content
    ? el('pre', { tabindex: '0' }, L('(empty)', '（空）'))
    : isJson ? renderHighlightedJson(content) : el('pre', { tabindex: '0' }, content);
  return el('section', { class: 'code-panel' },
    el('header', { class: 'code-panel__head' },
      el('h3', {}, title),
      btn(t('copy'), () => copy(content), { class: 'compact quiet', disabled: !content }),
    ),
    el('div', { class: 'code-panel__body' }, bodyNode),
  );
}
function extractAuditBlocks(d) {
  const resBlocks = [];
  if (d.reply) resBlocks.push({ type: 'text', role: 'assistant', text: d.reply });
  if (d.tool_calls) {
    try {
      const calls = JSON.parse(d.tool_calls);
      if (Array.isArray(calls)) {
        for (const c of calls) {
          const name = c?.name || c?.function?.name || 'tool_call';
          const args = c?.arguments ?? c?.function?.arguments ?? JSON.stringify(c, null, 2);
          resBlocks.push({ type: 'tool_call', role: 'assistant', name, args: typeof args === 'string' ? args : JSON.stringify(args, null, 2) });
        }
      }
    } catch {
      resBlocks.push({ type: 'tool_call', role: 'assistant', text: d.tool_calls });
    }
  }
  const reqBlocks = [];
  let systemPrompt = '';
  let compacted = null;
  if (d.request_body) {
    try {
      const body = JSON.parse(d.request_body);
      if (body && typeof body._audit_compacted === 'object') compacted = body._audit_compacted;
      if (typeof body.instructions === 'string' && body.instructions.trim()) systemPrompt = body.instructions;
      else if (typeof body.system === 'string' && body.system.trim()) systemPrompt = body.system;
      else if (Array.isArray(body.system)) {
        const sysText = body.system.map(p => typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '').filter(Boolean).join('\n');
        if (sysText.trim()) systemPrompt = sysText;
      } else {
        const sysObj = body.systemInstruction || body.system_instruction;
        if (Array.isArray(sysObj?.parts)) {
          const sysText = sysObj.parts.map(p => typeof p?.text === 'string' ? p.text : '').filter(Boolean).join('\n');
          if (sysText.trim()) systemPrompt = sysText;
        }
      }
      if (Array.isArray(body.messages)) {
        for (const m of body.messages) {
          const role = m?.role || 'user';
          const hasCalls = Array.isArray(m?.tool_calls) && m.tool_calls.length > 0;
          let text = '';
          const blockExtras = [];
          if (typeof m?.content === 'string') {
            text = m.content;
          } else if (Array.isArray(m?.content)) {
            const parts = [];
            for (const p of m.content) {
              if (typeof p === 'string') parts.push(p);
              else if (typeof p?.text === 'string') parts.push(p.text);
              else if (p?.type === 'image_url' || p?.type === 'input_image' || p?.type === 'image') parts.push('[image]');
              else if (p?.type === 'document') parts.push('[document]');
              else if (p?.type === 'input_audio' || p?.type === 'audio') parts.push(`[audio${p?.input_audio?.format ? `:${p.input_audio.format}` : ''}]`);
              else if (p?.type === 'video_url' || p?.type === 'input_video' || p?.type === 'video') parts.push('[video]');
              else if (p?.type === 'tool_use') blockExtras.push({ type: 'tool_call', role: 'assistant', name: p.name || 'tool_use', args: JSON.stringify(p.input ?? {}, null, 2) });
              else if (p?.type === 'tool_result') {
                const trText = typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? p.content.map(sp => typeof sp === 'string' ? sp : typeof sp?.text === 'string' ? sp.text : sp?.type === 'image' ? '[image]' : sp?.type === 'document' ? '[document]' : JSON.stringify(sp)).join('\n') : JSON.stringify(p.content ?? '', null, 2);
                blockExtras.push({ type: 'tool_result', role: 'tool', name: p.tool_use_id || '', text: trText });
              } else parts.push(JSON.stringify(p));
            }
            text = parts.join('\n');
          } else if (m?.content != null && !hasCalls) {
            text = JSON.stringify(m.content, null, 2);
          }
          if (text || (!hasCalls && !blockExtras.length)) {
            reqBlocks.push({ type: role === 'tool' ? 'tool_result' : 'text', role, name: m?.name || '', text });
          }
          for (const extra of blockExtras) reqBlocks.push(extra);
          if (hasCalls) {
            for (const c of m.tool_calls) {
              const name = c?.name || c?.function?.name || 'tool_call';
              const args = c?.arguments ?? c?.function?.arguments ?? JSON.stringify(c, null, 2);
              reqBlocks.push({ type: 'tool_call', role: 'assistant', name, args: typeof args === 'string' ? args : JSON.stringify(args, null, 2) });
            }
          }
        }
      } else if (typeof body.input === 'string') {
        reqBlocks.push({ type: 'text', role: 'user', text: body.input });
      } else if (Array.isArray(body.input)) {
        for (const item of body.input) {
          if (item?.type === 'function_call') {
            reqBlocks.push({ type: 'tool_call', role: 'assistant', name: item.name || '', args: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}, null, 2) });
          } else if (item?.type === 'function_call_output') {
            reqBlocks.push({ type: 'tool_result', role: 'tool', name: item.call_id || '', text: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '', null, 2) });
          } else {
            const role = item?.role || item?.type || 'user';
            const text = typeof item?.content === 'string' ? item.content
              : Array.isArray(item?.content) ? item.content.map(p => {
                if (typeof p === 'string') return p;
                if (typeof p?.text === 'string') return p.text;
                if (p?.type === 'image_url' || p?.type === 'input_image') return '[image]';
                if (p?.type === 'input_audio' || p?.type === 'audio') return `[audio${p?.input_audio?.format ? `:${p.input_audio.format}` : ''}]`;
                if (p?.type === 'video_url' || p?.type === 'input_video' || p?.type === 'video') return '[video]';
                return JSON.stringify(p);
              }).join('\n')
              : typeof item?.text === 'string' ? item.text
              : JSON.stringify(item, null, 2);
            reqBlocks.push({ type: 'text', role, text });
          }
        }
      } else if (Array.isArray(body.contents)) {
        for (const c of body.contents) {
          const role = c?.role === 'model' ? 'assistant' : (c?.role || 'user');
          const parts = Array.isArray(c?.parts) ? c.parts : [];
          const textParts = [];
          const extras = [];
          for (const p of parts) {
            if (typeof p?.text === 'string') textParts.push(p.text);
            else if (p?.inlineData || p?.inline_data) {
              const inline = p.inlineData || p.inline_data;
              textParts.push(`[${String(inline?.mimeType || inline?.mime_type || 'media').toLowerCase()}]`);
            } else if (p?.functionCall || p?.function_call) {
              const fc = p.functionCall || p.function_call;
              extras.push({ type: 'tool_call', role: 'assistant', name: fc.name || 'functionCall', args: JSON.stringify(fc.args ?? {}, null, 2) });
            } else if (p?.functionResponse || p?.function_response) {
              const fr = p.functionResponse || p.function_response;
              extras.push({ type: 'tool_result', role: 'tool', name: fr.name || fr.id || '', text: JSON.stringify(fr.response ?? {}, null, 2) });
            } else if (p != null) {
              textParts.push(JSON.stringify(p));
            }
          }
          if (textParts.length || !extras.length) reqBlocks.push({ type: 'text', role, text: textParts.join('\n') });
          for (const extra of extras) reqBlocks.push(extra);
        }
      } else if (typeof body.prompt === 'string' && body.prompt.trim()) {
        reqBlocks.push({ type: 'text', role: 'user', text: body.prompt });
      }
      if (!reqBlocks.length && !systemPrompt) reqBlocks.push({ type: 'text', role: 'request', text: JSON.stringify(body, null, 2) });
    } catch {
      reqBlocks.push({ type: 'text', role: 'request', text: d.request_body });
    }
  }
  return { resBlocks, reqBlocks, systemPrompt, compacted };
}
function extractAuditCitations(raw) {
  if (!raw) return [];
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return []; }
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const rawList = [];
  if (Array.isArray(parsed)) rawList.push(...parsed);
  else {
    if (Array.isArray(parsed.annotations)) rawList.push(...parsed.annotations);
    if (Array.isArray(parsed.nativeSearch?.sources)) rawList.push(...parsed.nativeSearch.sources);
  }
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const src = item.url_citation || item.web || item;
    const rawUrl = typeof src.url === 'string' ? src.url : typeof src.uri === 'string' ? src.uri : '';
    if (!rawUrl) continue;
    let safeUrl = '';
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') safeUrl = u.href;
    } catch { continue; }
    if (!safeUrl || seen.has(safeUrl)) continue;
    seen.add(safeUrl);
    const title = typeof src.title === 'string' && src.title.trim() ? src.title.trim() : safeUrl;
    out.push({ title, url: safeUrl });
  }
  return out;
}
function extractAuditFailoverChain(raw) {
  if (!raw) return [];
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return []; }
  }
  return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object') : [];
}
function renderAuditDrawer() {
  const drawer = $('audit-drawer'), backdrop = $('audit-drawer-backdrop');
  if (!drawer || !backdrop) return;
  const a = S.audits;
  if (a.selectedId === null) { drawer.hidden = true; backdrop.hidden = true; return; }
  backdrop.hidden = false;
  backdrop.onclick = closeAuditDrawer;
  drawer.hidden = false;
  if (a.detailLoading || !a.detail) {
    drawer.replaceChildren(
      el('div', { class: 'drawer-head' },
        el('div', {}, el('h2', { id: 'audit-drawer-title' }, L(`Audit #${a.selectedId}`, `審計紀錄 #${a.selectedId}`)), el('p', { class: 'muted', style: 'font-size:12px' }, t('loading'))),
        btn(t('close'), closeAuditDrawer, { class: 'compact quiet' }),
      ),
      el('div', { class: 'drawer-body' }, el('p', { class: 'muted' }, t('loading'))),
    );
    return;
  }
  const d = a.detail;
  const modelText = d.served_model && d.served_model !== d.model ? `${d.model} → ${d.served_model}` : (d.model || '-');
  const { resBlocks, reqBlocks, systemPrompt, compacted } = extractAuditBlocks(d);
  const toolsFormatted = prettyJsonText(d.tool_calls);
  const errFormatted = prettyJsonText(d.error);
  const reqFormatted = prettyJsonText(d.request_body);
  const paramsFormatted = prettyJsonText(d.params);
  const headersFormatted = prettyJsonText(d.req_headers);
  const resHeadersFormatted = prettyJsonText(d.res_headers);
  const annotationsFormatted = prettyJsonText(d.annotations);
  const failoverChainFormatted = prettyJsonText(d.failover_chain);
  const nativeEvidenceFormatted = prettyJsonText(d.native_evidence);
  const renderedPromptText = typeof d.rendered_prompt === 'string' ? d.rendered_prompt : '';
  let parsedParams = {};
  if (d.params) { try { parsedParams = JSON.parse(d.params) || {}; } catch {} }
  const mcpCall = parsedParams.mcp && typeof parsedParams.mcp === 'object' ? parsedParams.mcp : null;
  const mcpFormatted = mcpCall ? JSON.stringify(mcpCall, null, 2) : '';
  const generatedImg = parsedParams.generatedImage && typeof parsedParams.generatedImage === 'object' ? parsedParams.generatedImage : null;
  const generatedMusic = parsedParams.generatedMusic && typeof parsedParams.generatedMusic === 'object' ? parsedParams.generatedMusic : null;
  const generatedVideo = parsedParams.generatedVideo && typeof parsedParams.generatedVideo === 'object' ? parsedParams.generatedVideo : null;
  const mediaDiagnostics = parsedParams.mediaDiagnostics && typeof parsedParams.mediaDiagnostics === 'object' ? parsedParams.mediaDiagnostics : null;
  const hasMedia = Boolean(d.has_media);
  const mediaMime = typeof d.media_mime === 'string' && d.media_mime
    ? d.media_mime
    : (generatedImg?.mimeType || generatedMusic?.mimeType || generatedVideo?.mimeType || '');
  const hasMediaBlock = hasMedia || Boolean(generatedImg || generatedMusic || generatedVideo);
  const citations = extractAuditCitations(d.annotations);
  const failoverChain = extractAuditFailoverChain(d.failover_chain);

  const tabBar = el('div', { class: 'audit-tabs', role: 'tablist' }, [
    ['blocks', L(`Blocks (${resBlocks.length + reqBlocks.length + (hasMediaBlock ? 1 : 0)})`, `內容塊 (${resBlocks.length + reqBlocks.length + (hasMediaBlock ? 1 : 0)})`, `内容块 (${resBlocks.length + reqBlocks.length + (hasMediaBlock ? 1 : 0)})`)],
    ['tools', (mcpFormatted || toolsFormatted) ? 'MCP / Tools •' : 'MCP / Tools'],
    ['raw', L('Raw', '原始報文', '原始报文')],
  ].map(([key, label]) => btn(label, () => { a.detailTab = key; renderAuditDrawer(); }, {
    role: 'tab', 'aria-selected': String(a.detailTab === key), class: 'compact',
  })));

  const tabContent = [];
  if (a.detailTab === 'blocks') {
    const toggleGroup = (groupEl, open) => groupEl.querySelectorAll('details.chat-block').forEach(node => { node.open = open; });
    const mediaCard = hasMediaBlock ? (() => {
      const mediaUrl = `/admin/api/audits/${encodeURIComponent(d.id)}/media`;
      const isAudio = mediaMime.startsWith('audio/') || Boolean(generatedMusic && !generatedImg && !generatedVideo);
      const isVideo = mediaMime.startsWith('video/') || Boolean(generatedVideo && mediaMime !== 'image/gif');
      const metaParts = [];
      if (generatedImg) {
        if (generatedImg.width && generatedImg.height) metaParts.push(`${generatedImg.width}×${generatedImg.height}`);
        if (generatedImg.mimeType) metaParts.push(generatedImg.mimeType);
        if (finite(generatedImg.bytes) && generatedImg.bytes > 0) metaParts.push(formatBytes(generatedImg.bytes));
      } else if (generatedMusic) {
        if (generatedMusic.filename) metaParts.push(generatedMusic.filename);
        if (generatedMusic.mimeType) metaParts.push(generatedMusic.mimeType);
        if (finite(generatedMusic.durationMs) && generatedMusic.durationMs > 0) metaParts.push(`${(generatedMusic.durationMs / 1000).toFixed(1)}s`);
        if (finite(generatedMusic.bytes) && generatedMusic.bytes > 0) metaParts.push(formatBytes(generatedMusic.bytes));
      } else if (generatedVideo) {
        if (generatedVideo.filename) metaParts.push(generatedVideo.filename);
        if (generatedVideo.width && generatedVideo.height) metaParts.push(`${generatedVideo.width}×${generatedVideo.height}`);
        if (generatedVideo.mimeType) metaParts.push(generatedVideo.mimeType);
        if (finite(generatedVideo.durationMs) && generatedVideo.durationMs > 0) metaParts.push(`${(generatedVideo.durationMs / 1000).toFixed(1)}s`);
        if (finite(generatedVideo.bytes) && generatedVideo.bytes > 0) metaParts.push(formatBytes(generatedVideo.bytes));
      }
      if (parsedParams.aspectRatio) metaParts.push(parsedParams.aspectRatio);
      if (parsedParams.attribution) metaParts.push(parsedParams.attribution);
      const previewEl = !hasMedia
        ? el('div', { class: 'audit-media-missing muted' }, L('Media binary not stored for this record (older record, over budget, or media storage disabled).', '此紀錄未保存媒體檔案（歷史紀錄、超出上限或已停用媒體存儲）。', '此记录未保存媒体文件（历史记录、超出上限或已停用媒体存储）。'))
        : isAudio
          ? el('div', { class: 'audit-media-player' },
              el('audio', { class: 'audit-media-audio', controls: 'controls', preload: 'metadata', src: mediaUrl }),
            )
          : isVideo
            ? el('div', { class: 'audit-media-player' },
                el('video', { class: 'audit-media-video', controls: 'controls', preload: 'metadata', playsinline: 'playsinline', src: mediaUrl }),
              )
            : el('a', { href: mediaUrl, target: '_blank', rel: 'noopener noreferrer', class: 'audit-media-link' },
                el('img', { class: 'audit-media-img', src: mediaUrl, alt: L(`Generated media for audit #${d.id}`, `審計紀錄 #${d.id} 生成媒體`, `审计记录 #${d.id} 生成媒体`), loading: 'lazy' }),
              );
      const fallbackLabel = isAudio
        ? L('Generated music', '生成音樂', '生成音乐')
        : isVideo
          ? L('Generated video', '生成影片', '生成视频')
          : L('Generated image', '生成圖片', '生成图片');
      return el('div', { class: 'audit-media-card' },
        previewEl,
        el('div', { class: 'audit-media-foot' },
          el('span', { class: 'audit-media-meta mono' }, metaParts.join(' · ') || fallbackLabel),
          hasMedia && el('div', { class: 'audit-media-actions' },
            el('a', { class: 'button compact quiet', href: mediaUrl, target: '_blank', rel: 'noopener noreferrer' }, L('Open', '新分頁檢視', '新标签查看')),
            el('a', { class: 'button compact', href: `${mediaUrl}?download=1`, download: '' }, L('Download', '下載檔案', '下载文件')),
          ),
        ),
      );
    })() : null;
    const resGroup = el('div', { class: 'audit-blocks-group' },
      ...(mediaCard ? [mediaCard] : []),
      ...(resBlocks.length ? resBlocks.map(auditBlockCard) : (!mediaCard ? [el('p', { class: 'muted', style: 'font-size:12px' }, L('No response blocks extracted', '未提取到回應塊'))] : [])),
    );
    tabContent.push(
      el('div', { class: 'audit-section-head' },
        el('h3', { class: 'audit-subhead' }, L(`Response Blocks (${resBlocks.length})`, `回應內容塊 (${resBlocks.length})`)),
        resBlocks.length > 0 && el('div', { class: 'audit-section-actions' },
          btn(L('Expand all', '全部展開'), () => toggleGroup(resGroup, true), { class: 'compact quiet' }),
          btn(L('Collapse all', '全部摺疊'), () => toggleGroup(resGroup, false), { class: 'compact quiet' }),
        ),
      ),
      resGroup,
    );

    if (citations.length) {
      tabContent.push(
        el('div', { class: 'audit-section-head' }, el('h3', { class: 'audit-subhead' }, L(`Citations (${citations.length})`, `聯網引用 (${citations.length})`))),
        el('div', { class: 'audit-citations' }, ...citations.map((c, idx) =>
          el('a', { class: 'audit-citation', href: c.url, target: '_blank', rel: 'noopener noreferrer' },
            el('span', { class: 'audit-citation__idx mono' }, `[${idx + 1}]`),
            el('span', { class: 'audit-citation__body' },
              el('span', { class: 'audit-citation__title' }, c.title),
              el('span', { class: 'audit-citation__url mono' }, c.url),
            ),
          ),
        )),
      );
    }

    if (failoverChain.length) {
      tabContent.push(
        el('div', { class: 'audit-section-head' }, el('h3', { class: 'audit-subhead' }, L(`Failover Chain (${failoverChain.length})`, `故障轉移鏈路 (${failoverChain.length})`))),
        el('div', { class: 'audit-failover-list' }, ...failoverChain.map((step, idx) => {
          const parts = [step.accountId || '-'];
          if (step.status !== undefined && step.status !== null && step.status !== '') parts.push(`HTTP ${step.status}`);
          if (step.code) parts.push(String(step.code));
          return el('span', { class: 'audit-failover-chip mono' },
            el('span', { class: 'audit-failover-chip__step' }, `#${idx + 1}`),
            parts.join(' · '),
          );
        })),
      );
    }

    if (mediaDiagnostics) {
      const diagParts = [];
      if (mediaDiagnostics.phase) diagParts.push(`phase=${mediaDiagnostics.phase}`);
      if (parsedParams.generationCommitted || mediaDiagnostics.generationCommitted) diagParts.push('committed=true');
      if (finite(mediaDiagnostics.frames)) diagParts.push(`frames=${mediaDiagnostics.frames}`);
      if (finite(mediaDiagnostics.pollAttempts)) diagParts.push(`polls=${mediaDiagnostics.pollAttempts}`);
      if (diagParts.length) {
        tabContent.push(
          el('div', { class: 'audit-section-head' }, el('h3', { class: 'audit-subhead' }, L('Media Diagnostics', '媒體診斷資訊', '媒体诊断信息'))),
          el('div', { class: 'audit-failover-list' },
            ...diagParts.map((part) => el('span', { class: 'audit-failover-chip mono' }, part)),
          ),
        );
      }
    }

    const reqGroup = el('div', { class: 'audit-blocks-group' }, ...(reqBlocks.length ? reqBlocks.map(auditBlockCard) : [el('p', { class: 'muted', style: 'font-size:12px' }, L('No request blocks extracted', '未提取到請求塊'))]));
    tabContent.push(
      el('div', { class: 'audit-section-head' },
        el('h3', { class: 'audit-subhead' }, L(`Request Blocks (${reqBlocks.length})`, `請求內容塊 (${reqBlocks.length})`)),
        reqBlocks.length > 0 && el('div', { class: 'audit-section-actions' },
          btn(L('Expand all', '全部展開'), () => toggleGroup(reqGroup, true), { class: 'compact quiet' }),
          btn(L('Collapse all', '全部摺疊'), () => toggleGroup(reqGroup, false), { class: 'compact quiet' }),
        ),
      ),
      ...(compacted ? [notice(L(
        `Request compacted to valid JSON (${formatBytes(compacted.original_bytes || 0)}${finite(compacted.kept_items) && finite(compacted.total_items) ? ` · kept ${compacted.kept_items}/${compacted.total_items} items` : ''}${finite(compacted.tools_summarized) && compacted.tools_summarized > 0 ? ` · ${compacted.tools_summarized} tools summarized` : ''}).`,
        `請求已結構化裁剪為有效 JSON（原始 ${formatBytes(compacted.original_bytes || 0)}${finite(compacted.kept_items) && finite(compacted.total_items) ? ` · 保留 ${compacted.kept_items}/${compacted.total_items} 條` : ''}${finite(compacted.tools_summarized) && compacted.tools_summarized > 0 ? ` · ${compacted.tools_summarized} 個工具已摘要` : ''}）。`,
        `请求已结构化裁剪为有效 JSON（原始 ${formatBytes(compacted.original_bytes || 0)}${finite(compacted.kept_items) && finite(compacted.total_items) ? ` · 保留 ${compacted.kept_items}/${compacted.total_items} 条` : ''}${finite(compacted.tools_summarized) && compacted.tools_summarized > 0 ? ` · ${compacted.tools_summarized} 个工具已摘要` : ''}）。`,
      ), 'amber')] : []),
      reqGroup,
    );

    if (systemPrompt) {
      tabContent.push(el('div', { class: 'audit-section-head' }, el('h3', { class: 'audit-subhead' }, 'System Prompt')));
      tabContent.push(auditBlockCard({ type: 'text', role: 'system', text: systemPrompt }));
    }
  } else if (a.detailTab === 'tools') {
    if (mcpFormatted) tabContent.push(auditCodePanel(`mcp: ${mcpCall.tool || mcpCall.method || 'tools/call'}`, mcpFormatted));
    if (toolsFormatted) tabContent.push(auditCodePanel('tool_calls', toolsFormatted));
    if (!mcpFormatted && !toolsFormatted) tabContent.push(el('p', { class: 'muted', style: 'font-size:12px' }, L('No MCP or tool call metadata', '本次請求無 MCP 或工具呼叫數據', '本次请求无 MCP 或工具调用数据')));
  } else {
    if (d.raw_truncated) {
      tabContent.push(notice(L(`Note: payload was truncated (${formatBytes(d.raw_bytes)})`, `注意：部分報文已被截斷存儲（raw_bytes=${formatBytes(d.raw_bytes)}）`), 'amber'));
    }
    tabContent.push(
      ...(resHeadersFormatted ? [auditCodePanel('res_headers', resHeadersFormatted)] : []),
      auditCodePanel('req_headers', headersFormatted),
      auditCodePanel('params', paramsFormatted),
      auditCodePanel('request_body', reqFormatted),
      ...(renderedPromptText ? [auditCodePanel('rendered_prompt', renderedPromptText)] : []),
      auditCodePanel('reply', d.reply || ''),
      ...(annotationsFormatted ? [auditCodePanel('annotations', annotationsFormatted)] : []),
      ...(failoverChainFormatted ? [auditCodePanel('failover_chain', failoverChainFormatted)] : []),
      ...(nativeEvidenceFormatted ? [auditCodePanel('native_evidence', nativeEvidenceFormatted)] : []),
      ...(errFormatted ? [auditCodePanel('error', errFormatted)] : []),
    );
  }

  const dStatusNum = Number(d.status);
  const isSoftIdleTimeoutDetail = dStatusNum >= 200 && dStatusNum < 300 && d.issue === 'NATIVE_TURN_TIMEOUT';
  const isHardFailed = dStatusNum >= 400 || (Boolean(d.failed) && d.finish_reason !== 'incomplete' && (dStatusNum < 200 || dStatusNum >= 300));
  const errNoticeTone = isHardFailed ? 'rose' : 'amber';
  const errNoticeSuffix = parsedParams.idleStall === 'post_tool'
    ? L(' — post-tool idle close (delivered with HTTP 200)', ' — 工具呼叫完成後上游閒置收口（已以 HTTP 200 交付）', ' — 工具调用完成后上游空闲收口（已以 HTTP 200 交付）')
    : parsedParams.idleStall === 'post_output'
      ? L(' — post-output idle close (delivered with HTTP 200)', ' — 輸出完成後上游閒置收口（已以 HTTP 200 交付）', ' — 输出完成后上游空闲收口（已以 HTTP 200 交付）')
      : (!isHardFailed && d.finish_reason === 'incomplete'
        ? L(' — delivered with HTTP 200 incomplete', ' — 已以 HTTP 200 不完整狀態交付', ' — 已以 HTTP 200 不完整状态交付')
        : '');

  drawer.replaceChildren(
    el('div', { class: 'drawer-head' },
      el('div', { style: 'min-width:0' },
        el('h2', { id: 'audit-drawer-title', style: 'font-size:16px;word-break:break-all' }, `#${d.id} ${d.method || 'POST'} ${d.path || ''}`),
        el('p', { class: 'muted mono', style: 'font-size:11.5px;margin-top:3px' }, `${date(d.ts)} · ${d.client_ip || '-'} · ${modelText}`),
      ),
      el('div', { class: 'row', style: 'flex-shrink:0' },
        btn(L('Export JSON', '匯出 JSON', '导出 JSON'), () => download(`audit-${d.id}`, d, L('Audit record exported locally. Contains full prompt, reply, and headers — handle carefully.', '已在本機匯出審計紀錄 JSON。內含完整提示詞、回覆與標頭，請妥善保管。', '已在本地导出审计记录 JSON。内含完整提示词、回复与请求头，请妥善保管。')), { class: 'compact' }),
        btn(L('Delete Record', '刪除紀錄', '删除记录'), () => void deleteAudit(d.id), { class: 'compact danger' }),
        btn('×', closeAuditDrawer, { class: 'compact quiet', 'aria-label': t('close') }),
      ),
    ),
    el('div', { class: 'drawer-body' },
      auditKvGrid([
        ['Status', String(d.status ?? 0)],
        ['Model', modelText],
        ['Account / Proxy', `${d.account || '-'} / ${parsedParams.proxy || 'direct'}`],
        ['TTFB / 1st / Total', `${duration(d.ttfb_ms)} / ${duration(d.first_data_ms)} / ${duration(d.total_ms)}${finite(parsedParams.queueWaitMs) && parsedParams.queueWaitMs > 0 ? ` (queue ${duration(parsedParams.queueWaitMs)})` : ''}`],
        ['Tokens (P/O/Total)', `${num(d.prompt_tokens)}${finite(parsedParams.cachedTokens) && parsedParams.cachedTokens > 0 ? ` (${num(parsedParams.cachedTokens)} cached)` : ''} / ${num(d.output_tokens)} / ${num(d.total_tokens)}`],
        ['Attempts / Frames / Chunks', `${num(d.attempts)} / ${num(d.frames)} / ${num(d.chunks)}`],
        ['Thinking / Tools', `${finite(d.thinking_level) && d.thinking_level >= 0 ? d.thinking_level : '-'} / ${num(d.tool_call_count)}`],
        ['Issue / Finish', `${isSoftIdleTimeoutDetail ? '-' : (d.issue || '-')} / ${isSoftIdleTimeoutDetail ? (d.tool_call_count > 0 ? 'tool_calls' : 'stop') : (d.finish_reason || '-')}`],
        ['Cache / Session', `${parsedParams.prefixCache || '-'} / ${parsedParams.sessionSource || '-'}`],
        ['Resp ID / Key FP', `${d.req_id || '-'} / ${d.key_fp || '-'}`],
        ['User-Agent', d.user_agent || '-'],
      ]),
      !isSoftIdleTimeoutDetail && errFormatted && notice(`${d.error_preview || d.issue || errFormatted}${errNoticeSuffix}`, errNoticeTone),
      tabBar,
      ...tabContent,
    ),
  );
}
async function openAuditDrawer(id) {
  const a = S.audits;
  const seq = ++auditInspectSeq;
  a.selectedId = id; a.detail = null; a.detailLoading = true; a.detailTab = 'blocks';
  document.querySelectorAll('.audit-table-wrap tbody tr').forEach(tr => tr.classList.toggle('is-selected', tr.dataset.auditId === String(id)));
  renderAuditDrawer();
  try {
    const d = await api(`/audits/${encodeURIComponent(id)}`);
    if (seq !== auditInspectSeq) return;
    a.detail = d; a.detailLoading = false;
    renderAuditDrawer();
  } catch (error) {
    if (seq !== auditInspectSeq) return;
    closeAuditDrawer();
    toast(safeError(error));
  }
}
async function deleteAudit(id) {
  confirmDialog(
    L(`Delete audit #${id}?`, `刪除審計紀錄 #${id}？`),
    L('This permanently removes the stored request and reply body from SQLite.', '此操作會從 SQLite 永久刪除此筆請求與回覆內容。'),
    L(`Audit #${id}`, `審計紀錄 #${id}`),
    async () => {
      await api(`/audits/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (S.audits.selectedId === id) closeAuditDrawer();
      toast(L('Audit record deleted.', '已刪除審計紀錄。'));
      await loadAudits({ reset: true, loadFacets: true });
    },
    L('Delete', '刪除'),
  );
}
async function clearAllAudits() {
  confirmDialog(
    L('Clear all audit logs?', '清空全部審計日誌？'),
    L('All stored request/response audit records will be permanently removed.', '所有已保存的請求／回應審計紀錄將被永久清空。'),
    L(`${num(S.audits.total)} records`, `${num(S.audits.total)} 筆紀錄`),
    async () => {
      await api('/audits', { method: 'DELETE' });
      closeAuditDrawer();
      toast(L('Audit log cleared.', '已清空審計日誌。'));
      await loadAudits({ reset: true, loadFacets: true });
    },
    L('Clear all', '清空全部'),
  );
}
function auditsPage() {
  const a = S.audits;
  if (!a.loadedOnce && !a.loading && !DEMO) { void loadAudits({ reset: true, loadFacets: true }); }
  const f = a.facets || { models: [], accounts: [], issues: [], paths: [], retention_days: 30, size_bytes: 0, total_count: 0 };
  const setFilter = (key, val) => { a[key] = val; void loadAudits({ reset: true }); };
  const clearFilters = () => { a.q = ''; a.status = ''; a.model = ''; a.account = ''; a.issue = ''; a.tools = ''; a.path = ''; void loadAudits({ reset: true }); };
  const firstId = a.items.length ? a.items[0].id : null;
  const lastId = a.items.length ? a.items[a.items.length - 1].id : null;
  const headers = [
    'ID',
    t('time'),
    L('Method & Path', '方法與路徑'),
    L('Model / Served', '模型／實際服務'),
    L('Status / Finish', '狀態／結束'),
    t('account'),
    L('Issue', '診斷問題'),
    L('TTFB / Total', 'TTFB／總耗時'),
    L('Tokens (In/Out)', '令牌 (In/Out)'),
  ];
  const tableEl = a.items.length
    ? el('div', { class: 'table-wrap audit-table-wrap', tabindex: '0', role: 'region', 'aria-label': L('Audit log table', '審計日誌列表') },
      el('table', {},
        el('thead', {}, el('tr', {}, headers.map(h => el('th', { scope: 'col' }, h)))),
        el('tbody', {}, a.items.map(it => {
          const statusNum = Number(it.status);
          const isSoftIdleTimeout = statusNum >= 200 && statusNum < 300 && it.issue === 'NATIVE_TURN_TIMEOUT';
          const displayIssue = isSoftIdleTimeout ? '' : (it.issue || '');
          const displayFinish = isSoftIdleTimeout ? (it.tool_call_count > 0 ? 'tool_calls' : 'stop') : (it.finish_reason || '');
          const hardFailed = statusNum >= 400 || (Boolean(it.failed) && !isSoftIdleTimeout && it.finish_reason !== 'incomplete' && (statusNum < 200 || statusNum >= 300));
          const softWarn = !hardFailed && !isSoftIdleTimeout && (it.finish_reason === 'incomplete' || Boolean(displayIssue) || Boolean(it.failed));
          const ok = statusNum >= 200 && statusNum < 300 && !hardFailed && !softWarn;
          const statusTone = hardFailed ? 'rose' : softWarn ? 'amber' : ok ? 'teal' : '';
          const finishTone = displayFinish === 'incomplete' ? 'amber' : displayFinish === 'error' ? 'rose' : '';
          const modelLabel = it.served_model && it.served_model !== it.model ? `${it.model} → ${it.served_model}` : (it.model || '-');
          return el('tr', {
            'data-audit-id': String(it.id),
            class: a.selectedId === it.id ? 'is-selected' : '',
            onClick: () => void openAuditDrawer(it.id),
          },
            el('td', {}, el('div', { class: 'row', style: 'gap:4px;justify-content:flex-start;flex-wrap:nowrap' }, mono(`#${it.id}`), it.stream ? badge('SSE') : null)),
            el('td', {}, el('span', { class: 'mono', style: 'white-space:nowrap' }, date(it.ts))),
            el('td', {}, el('div', { class: 'row', style: 'gap:5px;justify-content:flex-start;flex-wrap:nowrap' }, badge(it.method || 'POST'), el('span', { class: 'mono cell-trunc', title: it.path || '' }, it.path || '/'))),
            el('td', {}, el('span', { class: 'mono cell-trunc', title: modelLabel }, modelLabel)),
            el('td', {}, el('div', { class: 'row', style: 'gap:4px;justify-content:flex-start;flex-wrap:nowrap' }, badge(String(it.status ?? 0), statusTone), displayFinish ? badge(displayFinish, finishTone) : null)),
            el('td', {}, el('span', { class: 'mono cell-trunc', title: it.account || '-' }, it.account || '-')),
            el('td', {}, displayIssue ? badge(displayIssue, hardFailed ? 'rose' : 'amber', false, { title: it.error_preview || displayIssue }) : el('span', { class: 'muted' }, '-')),
            el('td', {}, el('span', { class: 'mono', style: 'white-space:nowrap' }, `${duration(it.ttfb_ms)} / ${duration(it.total_ms)}`)),
            el('td', {}, el('div', { class: 'row', style: 'gap:4px;justify-content:flex-end;flex-wrap:nowrap' }, el('span', { class: 'mono' }, `${num(it.prompt_tokens)} / ${num(it.output_tokens)}`), it.tool_call_count > 0 ? badge(`T:${it.tool_call_count}`) : null)),
          );
        })),
      ))
    : empty();
  const mediaSub = finite(f.media_bytes) && f.media_bytes > 0 ? ` + media ${formatBytes(f.media_bytes)}` : '';
  const sub = L(
    `${num(a.total)} matching · DB ${formatBytes(f.size_bytes)}${mediaSub} · retention ${f.retention_days}d · click row to inspect`,
    `符合 ${num(a.total)} 筆 · 資料庫 ${formatBytes(f.size_bytes)}${mediaSub} · 保留 ${f.retention_days} 天 · 點擊列開啟右側抽屜`,
    `符合 ${num(a.total)} 条 · 数据库 ${formatBytes(f.size_bytes)}${mediaSub} · 保留 ${f.retention_days} 天 · 点击行打开右侧抽屉`,
  );
  return [
    f.enabled === false && notice(L('Persistent audit logging is disabled (GATEWAY_AUDIT_ENABLED=0 or GATEWAY_AUDIT_RETENTION_DAYS=0).', '持久化審計日誌已停用（GATEWAY_AUDIT_ENABLED=0 或 GATEWAY_AUDIT_RETENTION_DAYS=0）。', '持久化审计日志已停用（GATEWAY_AUDIT_ENABLED=0 或 GATEWAY_AUDIT_RETENTION_DAYS=0）。'), 'amber'),
    a.error && notice(a.error, 'rose'),
    panel(L('Full audit log', '全量審計日誌'), sub, [
      el('div', { class: 'filterbar' },
        el('label', { class: 'search' }, L('Search', '搜尋'), el('input', {
          type: 'search', id: 'audit-search', value: a.q,
          placeholder: L('Prompt, reply, model, IP, req ID…', '提示詞、回覆、模型、IP、請求 ID…'),
          onInput: e => { a.q = e.target.value; clearTimeout(auditsSearchTimer); auditsSearchTimer = setTimeout(() => loadAudits({ reset: true }), 300); },
        })),
        el('label', {}, t('status'), select('audit-status', [['', L('All', '全部', '全部')], ['ok', '2xx OK'], ['incomplete', L('200 Incomplete', '200 軟收口', '200 软收口')], ['4xx', '4xx'], ['5xx', '5xx'], ['failed', L('Failed (4xx/5xx)', '失敗 (4xx/5xx)', '失败 (4xx/5xx)')]], a.status, v => setFilter('status', v))),
        el('label', {}, t('model'), select('audit-model', [['', L('All models', '所有模型')], ...(f.models || []).map(m => [m, m])], a.model, v => setFilter('model', v))),
        el('label', {}, t('account'), select('audit-account', [['', L('All accounts', '所有帳戶')], ...(f.accounts || []).map(acc => [acc, acc])], a.account, v => setFilter('account', v))),
        el('label', {}, L('Issue', '診斷問題'), select('audit-issue', [['', L('All', '全部')], ['any', L('Any issue', '有異常')], ['none', L('No issue', '無異常')], ...(f.issues || []).map(i => [i, i])], a.issue, v => setFilter('issue', v))),
        el('label', {}, L('Path', '路徑', '路径'), select('audit-path', [['', L('All paths', '所有路徑', '所有路径')], ...(f.paths || []).map(p => [p, p])], a.path, v => setFilter('path', v))),
        el('label', {}, L('Tools', '工具', '工具'), select('audit-tools', [['', L('All', '全部', '全部')], ['1', L('With tools', '含工具呼叫', '含工具调用')], ['0', L('No tools', '無工具呼叫', '无工具调用')]], a.tools, v => setFilter('tools', v))),
        btn(L('Reset', '重設', '重置'), clearFilters, { id: 'audit-reset', class: 'quiet' }),
      ),
      a.loading && !a.items.length ? el('div', { class: 'panel-body muted' }, t('loading')) : tableEl,
      el('div', { class: 'table-foot' },
        el('span', { role: 'status' }, a.items.length
          ? L(`${a.items.length} of ${num(a.total)} (#${firstId}..#${lastId})`, `顯示 ${a.items.length}／共 ${num(a.total)} 筆 (#${firstId}..#${lastId})`)
          : L(`0 of ${num(a.total)}`, `0／共 ${num(a.total)} 筆`)),
        el('div', { class: 'actions' },
          el('label', { class: 'row' }, L('Rows', '每頁'), select('audit-limit', [20, 50, 100].map(n => [n, n]), a.limit, v => { a.limit = Number(v); void loadAudits({ reset: true }); })),
          btn(t('previous'), () => firstId && loadAudits({ afterId: firstId }), { id: 'audit-prev', disabled: a.loading || !a.hasNewer || !firstId }),
          btn(t('next'), () => lastId && loadAudits({ beforeId: lastId }), { id: 'audit-next', disabled: a.loading || !a.hasMore || !lastId }),
        ),
      ),
    ]),
  ];
}
function modelOptions() { return (S.overview.models || []).map(model => [model, model]); }
// gemini-auto lets upstream Auto decide thinking (caller hints are omitted).
function playgroundThinkingLevel(model) { return model === 'gemini-auto' ? null : 2; }
function snippet() {
  const base = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>/v1' : `${location.origin}/v1`;
  const origin = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>' : location.origin;
  const mcpUrl = `${origin}/mcp`;
  const model = S.clientModel || '<MODEL_ID>';
  const thinkingLevel = playgroundThinkingLevel(model);
  if (S.snippet === 'python') return `import os\nfrom openai import OpenAI\n\nclient = OpenAI(\n    base_url=${JSON.stringify(base)},\n    api_key=os.environ["GEMINI_GATEWAY_KEY"],\n)\nresponse = client.chat.completions.create(\n    model=${JSON.stringify(model)},\n    messages=[{"role": "user", "content": "Hello"}],${thinkingLevel !== null ? `\n    extra_body={"thinking_level": ${thinkingLevel}},` : ''}\n)\nprint(response.choices[0].message.content)`;
  if (S.snippet === 'javascript') return `import OpenAI from "openai";\n\nconst client = new OpenAI({\n  baseURL: ${JSON.stringify(base)},\n  apiKey: process.env.GEMINI_GATEWAY_KEY,\n});\nconst response = await client.chat.completions.create({\n  model: ${JSON.stringify(model)},\n  messages: [{ role: "user", content: "Hello" }],${thinkingLevel !== null ? `\n  thinking_level: ${thinkingLevel},` : ''}\n});\nconsole.log(response.choices[0].message.content);`;
  if (S.snippet === 'mcp-http') return JSON.stringify({
    mcpServers: {
      'gemini-app': {
        type: 'http',
        url: mcpUrl,
        headers: {
          Authorization: 'Bearer ${GEMINI_GATEWAY_KEY}',
        },
      },
    },
  }, null, 2);
  if (S.snippet === 'mcp-stdio') return JSON.stringify({
    mcpServers: {
      'gemini-app': {
        command: 'node',
        args: ['/absolute/path/to/gemini-app2api/bin/gemini-gateway', 'mcp'],
        env: {
          GEMINI_GATEWAY_URL: origin,
          GEMINI_GATEWAY_API_KEY: '${GEMINI_GATEWAY_KEY}',
        },
      },
    },
  }, null, 2);
  return `curl ${JSON.stringify(`${base}/chat/completions`)} \\\n  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }], ...(thinkingLevel !== null ? { thinking_level: thinkingLevel } : {}) }, null, 2).replace(/'/g, "'\\''")}'`;
}
async function copyClientExample() {
  if (await copy(snippet(), L('Example copied. Run it in your client; no connection was tested.', '已複製範例。請在客戶端執行；尚未進行連線測試。'))) { S.configCopied = true; hooks.updateContent(); }
}

function resetAuditsState() {
  clearTimeout(auditsSearchTimer);
  auditsSearchTimer = null;
  auditLoadSeq++;
  Object.assign(S.audits, {
    items: [], total: 0, hasMore: false, hasNewer: false, facets: null,
    loading: false, error: '', q: '', status: '', model: '', account: '',
    issue: '', tools: '', path: '', beforeId: '', afterId: '',
    loadedOnce: false, selectedId: null, detail: null, detailLoading: false, detailTab: 'blocks',
  });
}

export {
  auditsPage,
  loadAudits,
  clearAllAudits,
  closeAuditDrawer,
  renderAuditDrawer,
  resetAuditsState,
};
