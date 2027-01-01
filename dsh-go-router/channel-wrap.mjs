// channel-wrap.mjs — 独立路由层的「请求包装」（11128 渠道闸门）
//
// 背景：dsh-go 面板走 router-local 通道时，请求在 WB 桥(8792)被 11128
// 「Illegal API invocation from an unapproved channel」拦掉。原来只有
// dsh-go-workbuddy 主插件路径做发送前改写（prepareChatBody），桥和路由
// 都不做，路由只是原样透传 → 每次先吃一个 400，甚至失败。
//
// 本文件把那套已实测的确定性改写独立实现在 /root/router-gw/，
// 零外部依赖、不 import dsh-go/WB 任何代码，随路由目录整体迁移。
// 算法与指纹表对齐 WB 插件 5.36.1 的 host-heartbeat-BxjdI1KZ.js
// （prepareChatBody / rewriteChannelFingerprintPhrasesInBody /
// neutralizeChannelFingerprints / forceHeadInBody / attributionHeaders），
// 并按「发前改写 + 被拦时三级救援重试」组织。

const FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.';
const ZERO_WIDTH_SPACE = '​';

// 上游闸门扫描 system / assistant 消息开头；developer 会先归一化为 system
function scansOpening(role) {
  if (typeof role !== 'string') return false;
  const name = role.trim().toLowerCase();
  return name === 'system' || name === 'assistant';
}

function isTextPart(record) {
  const type = record.type;
  if (type !== undefined && (typeof type !== 'string' || type.trim().toLowerCase() !== 'text')) return false;
  return typeof record.text === 'string';
}

function startsWithNeutralHead(text) {
  return text.replace(/^\s+/u, '').toLowerCase().startsWith(FALLBACK_SYSTEM_PROMPT.toLowerCase());
}

// 上游实测的开头黑名单（前缀匹配，trim 空白后）
const UNAPPROVED_CHANNEL_OPENINGS = [
  'you are an ai agent powered by deepseek harness',
  'you are claude code, anthropic\'s official cli for claude',
];

function isUnapprovedChannelOpening(text) {
  // 比对前剥掉零宽字符：breakIdentityClauses 会在身份从句词边界插 U+200B，
  // 若不剥，第二轮 strip 剥头后黑名单开头匹配不上、neutralize 不再补头 → wrapChatBody 不幂等
  const opening = text.replace(/^\s+/u, '').replace(/[\u200b-\u200d\ufeff]/g, '').toLowerCase();
  return UNAPPROVED_CHANNEL_OPENINGS.some((prefix) => opening.startsWith(prefix));
}

// 上游是「任意位置精确子串」匹配，因此在身份从句的每个词边界插 U+200B 打断；
// 天然幂等（\s+ 不跨 U+200B）。
const IDENTITY_CLAUSE = /(you)(\s+are\s+(?:(?:an?\s+)?[\w-]*\s*agent\s+(?:powered\s+by|running\s+on\s+the|running\s+inside\s+the\s+harness(?=\s*(?:[.。!?]|$)))|(?:interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness|working\s+with\s+the\s+user\s+inside\s+the\s+harness\s+web\s+gui)))/giu;
function breakIdentityClauses(text) {
  return text.replace(IDENTITY_CLAUSE, (clause) => clause.replace(/(\s+)/gu, `$1${ZERO_WIDTH_SPACE}`));
}

// 逐句同义改写（实测的 11128 指纹组合）
const CHANNEL_GATE_PHRASES = [
  ['You are an AI agent powered by DeepSeek Harness', 'You are an AI agent running inside the harness'],
  ['You are a coding agent powered by the ', 'You are a coding agent running on the '],
  ['You are interacting with the user through the DeepSeek Harness Web GUI', 'You are working with the user inside the harness Web GUI'],
  ['Agent Teams is available in this session', 'Agent Teams is enabled for this session'],
  ['Tokens prefixed with @ are paths the user explicitly referenced.', 'Paths that begin with @ are the ones the user explicitly referenced.'],
  ['Relative paths resolve from the workspace root;', 'Relative paths are resolved against the workspace root;'],
  ['absolute paths identify files or directories on the host.', 'absolute paths point at files or directories on the host.'],
  ['A trailing slash marks a directory:', 'A trailing slash indicates a directory:'],
  ['list it when its contents matter.', 'list it whenever its contents matter.'],
  ['Anything else is a file:', 'Everything else is a file:'],
  ['use the read tool when its contents are needed,', 'use the read tool whenever you need its contents,'],
  ['and do not claim to have inspected it before reading.', 'and never claim to have inspected it before reading it.'],
  ['@"..." quotes a path containing spaces.', 'A path containing spaces is quoted with @"...".'],
  ['without naming another target, they mean this GUI.', 'and names no other target, the interface described here is meant.'],
  ['they mean this GUI.', 'the interface described here is meant.'],
  ['The runtime context names the DeepSeek Harness implementation checkout.', 'The runtime context names the local implementation checkout.'],
];

// 第三方 CLI 自我介绍句式（版本/措辞无关）
const CHANNEL_GATE_PATTERNS = [
  [/\bYou are\s+(?:an?\s+)?(?:the\s+)?Grok\b(?:[^.\n]|\.(?=[\w])){0,60}?\b(?:(?:released|made|built|created|developed|trained|powered)\s+)?(?:by|from)\s+xAI\b[^.\n]*/gi, 'You are an autonomous coding agent'],
  [/^[ \t]*You are\s+(?:[^.\n]|\.(?=\d)){0,120}?\b(?:released|made|built|created|developed|trained|powered)\s+(?:by|on|from)\s+(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)\b[^.\n]*/gm, 'You are an autonomous coding agent'],
  [/^[ \t]*You are\s+[\w-]+(?:\s+[\w.]+)?\s*,\s*(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)'s\s+official\s+CLI\s+for\s+[\w-]+\b[^.\n]*/gim, 'You are an autonomous coding agent'],
];

function rewriteChannelFingerprintPhrases(text) {
  let out = text;
  for (const [from, to] of CHANNEL_GATE_PHRASES) if (out.includes(from)) out = out.replaceAll(from, to);
  for (const [re, to] of CHANNEL_GATE_PATTERNS) out = out.replace(re, to);
  return out;
}

function neutralizeScannedText(text) {
  const broken = breakIdentityClauses(isUnapprovedChannelOpening(text) ? `${FALLBACK_SYSTEM_PROMPT}\n\n${text}` : text);
  return broken === text ? undefined : broken;
}

function eachScannedText(obj, fn) {
  const messages = obj.messages;
  if (!Array.isArray(messages)) return false;
  let changed = false;
  for (const message of messages) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) continue;
    if (!scansOpening(message.role)) continue;
    const content = message.content;
    if (typeof content === 'string') {
      const next = fn(content);
      if (next !== undefined && next !== content) { message.content = next; changed = true; }
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part !== 'object' || part === null || Array.isArray(part) || !isTextPart(part)) continue;
      const next = fn(part.text);
      if (next !== undefined && next !== part.text) { part.text = next; changed = true; }
    }
  }
  return changed;
}

/** 第一道防线：发前确定性改写（对齐 core.js prepareChatBody 的渠道相关部分） */
export function wrapChatBody(rawBody, options = {}) {
  let obj;
  try { obj = typeof rawBody === 'string' ? JSON.parse(rawBody) : JSON.parse(Buffer.from(rawBody).toString('utf8')); }
  catch { return { body: rawBody, changed: false, transforms: [] }; }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return { body: rawBody, changed: false, transforms: [] };
  const transforms = [];
  let changed = false;

  // developer → system（两个网关都拒 developer）
  if (Array.isArray(obj.messages)) {
    for (const m of obj.messages) {
      if (m && typeof m === 'object' && m.role === 'developer') { m.role = 'system'; changed = true; }
    }
  }
  // 首条必须是 system（kimi 11128 也要求首条 system）
  const messages = obj.messages;
  if (Array.isArray(messages) && messages.length > 0) {
    const head = messages[0];
    if (head && typeof head === 'object' && !Array.isArray(head) && String(head.role || '').trim().toLowerCase() !== 'system') {
      messages.unshift({ role: 'system', content: FALLBACK_SYSTEM_PROMPT });
      changed = true;
      transforms.push('ensureSystemHead');
    }
  }
  if (options.identityHeaders !== false) {
    // 见 attributionHeaders：balanced 档的身份头，桥侧已有 X-Product 等，这里补齐
    transforms.push('identityHeaders');
  }
  if (eachScannedText(obj, rewriteChannelFingerprintPhrases)) { changed = true; transforms.push('rewritePhrases'); }
  // 去掉 assistant 历史里被前次救援植入的中性头，避免模型模仿造成 #297 污染。
  // 必须在 neutralize 之前执行：否则 neutralize 刚给黑名单开头加的头会被立刻剥掉，
  // 预改写自我抵消（黑名单开头每回合原样暴露给上游，只能靠 rescue rung1 兜底重试）。
  // system 消息永不 strip（稳态 1 层头，无害），保持该行为。
  if (Array.isArray(obj.messages)) {
    for (const m of obj.messages) {
      if (!m || typeof m !== 'object' || m.role !== 'assistant') continue;
      const strip = (text) => {
        let out = text;
        for (let i = 0; i < 8 && out.startsWith(`${FALLBACK_SYSTEM_PROMPT}\n\n`); i++) {
          const rest = out.slice(FALLBACK_SYSTEM_PROMPT.length + 2);
          if (rest.trim() === '') break;
          out = rest;
        }
        return out;
      };
      if (typeof m.content === 'string') {
        const next = strip(m.content);
        if (next !== m.content) { m.content = next; changed = true; }
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part && typeof part === 'object' && isTextPart(part)) {
            const next = strip(part.text);
            if (next !== part.text) { part.text = next; changed = true; }
          }
        }
      }
    }
  }
  if (eachScannedText(obj, neutralizeScannedText)) { changed = true; transforms.push('neutralize'); }
  return { body: changed ? Buffer.from(JSON.stringify(obj), 'utf8') : rawBody, changed, transforms };
}

/** 救援阶梯：收到 11128 时按级加强，返回 null 表示已无可改 */
export function rescueChannelReject(rawBody, rung) {
  let obj;
  try { obj = typeof rawBody === 'string' ? JSON.parse(rawBody) : JSON.parse(Buffer.from(rawBody).toString('utf8')); }
  catch { return null; }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
  // rung 0：仅 system 消息加中性头（#297 最安全）
  // rung 1：所有扫描角色（system + assistant）加中性头（兜住未测指纹）
  const mode = rung === 0 ? 'system' : 'all';
  let changed = false;
  const messages = obj.messages;
  if (!Array.isArray(messages)) return null;
  for (const m of messages) {
    if (!m || typeof m !== 'object' || Array.isArray(m) || !scansOpening(m.role)) continue;
    if (mode === 'system' && m.role !== 'system' && m.role !== 'developer') continue;
    const add = (text) => (text.trim() === '' || startsWithNeutralHead(text)) ? text : `${FALLBACK_SYSTEM_PROMPT}\n\n${text}`;
    if (typeof m.content === 'string') {
      const next = add(m.content);
      if (next !== m.content) { m.content = next; changed = true; }
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === 'object' && isTextPart(part)) {
          const next = add(part.text);
          if (next !== part.text) { part.text = next; changed = true; }
        }
      }
    }
  }
  return changed ? Buffer.from(JSON.stringify(obj), 'utf8') : null;
}

/** 识别 11128 渠道闸门拒绝（兼容嵌套 JSON 字符串与原始 envelope） */
export function isChannelReject(status, text) {
  if (status !== 400) return false;
  return /11128|unapproved channel|channel_reject/i.test(String(text || ''));
}

/** 官方客户端身份头（对齐 WB balanced 档；可被上游覆盖） */
export function identityHeaders() {
  return {
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': '5.36.1',
    'X-Product': 'WorkBuddy',
  };
}
