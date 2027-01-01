/**
 * sanitize-tools.mjs — 清洗 OpenAI Chat Completions 消息中的 tool_calls / tool 配对
 *
 * 背景（项目：agent适配）：
 * 反重力（agy）走 Gemini 协议，经 dsh-go 网关（40123）翻译成 OpenAI 格式后发到本地路由（40124）。
 * 当模型并行发起多个工具调用（含同名工具），或客户端把多条 tool 结果拆成相邻消息、
 * 或工具被取消/参数校验失败导致结果缺失时，上游严格校验会返回：
 *   code 11148 "tool calls and tool results do not match" (tool_call_sequence_broken / messages[i].tool_calls)
 *
 * 本模块在路由转发前保证：
 *   1. 每个带非空 tool_calls 的 assistant 消息后，紧跟其全部 tool 结果（且仅属于这组调用）；
 *      若中间夹了普通 user/system/assistant 消息，把这些非 tool 消息顺延到该组 tool 结果之后（内容不丢）。
 *   2. 按 tool_call_id 精确匹配、去重、按 tool_calls 声明顺序排列；
 *      缺失的结果补一条明确标注失败/缺失的 tool 错误消息（不伪造成功）。
 *   3. 无法对应任何调用的孤儿 tool 消息转为普通 user 文本，保留内容不静默丢弃。
 *   4. 合并相邻的同 role 消息仅针对 user 文本（避免 tool 块与 user 文本粘连产生新的断序）。
 *      本来完全合法的消息序列原样返回，不做任何改动。
 */

const MISSING_TOOL_RESULT_TEXT =
  '[Tool execution interrupted or result unavailable: this call did not return a result before the next turn. Do not assume it succeeded; retry if still needed.]';

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toolCallIds(msg) {
  if (!isObj(msg) || msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) return [];
  return msg.tool_calls.map((tc) => (isObj(tc) ? String(tc.id ?? '') : '')).filter(Boolean);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => {
      if (typeof p === 'string') return p;
      if (isObj(p) && typeof p.text === 'string') return p.text;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (content === null || content === undefined) return '';
  return String(content);
}

/** 检查当前 messages 是否已经满足严格配对顺序（无需清洗则不动） */
function isWellFormed(messages) {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!isObj(m)) return false;
    if (m.role === 'tool') {
      // 只有紧跟在 tool 块里的合法 tool 消息才不会走到这里
      return false;
    }
    const ids = toolCallIds(m);
    if (ids.length > 0) {
      const expected = new Set(ids);
      if (expected.size !== ids.length) return false; // 重复 id
      for (let j = 0; j < ids.length; j++) {
        const next = messages[i + 1 + j];
        if (!isObj(next) || next.role !== 'tool') return false;
        if (String(next.tool_call_id ?? '') !== ids[j]) return false;
      }
      i += ids.length;
    }
  }
  return true;
}

/** 规范化单个 assistant 消息（content:null -> ""；剔除空 id 的畸形 tool_call） */
function normalizeAssistant(msg) {
  const out = { ...msg };
  if (out.content === null || out.content === undefined) out.content = '';
  if (Array.isArray(out.tool_calls)) {
    out.tool_calls = out.tool_calls.filter((tc) => isObj(tc) && typeof tc.id === 'string' && tc.id.length > 0);
    if (out.tool_calls.length === 0) delete out.tool_calls;
  }
  return out;
}

/**
 * 清洗 messages；返回 { messages, changed, fixes: string[] }
 */
export function sanitizeToolMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages, changed: false, fixes: [] };
  }
  if (isWellFormed(messages)) {
    // 仅顺手把 assistant content:null 规范化（不触发整体重排则不改，保持零副作用）
    return { messages, changed: false, fixes: [] };
  }

  const out = [];
  const fixes = [];
  const deferred = []; // 在 tool 块中途遇到的非 tool 消息，顺延到该 tool 块结束后

  const pushNonTool = (msg) => {
    // 合并相邻的普通文本 user 消息，避免碎成多段
    const prev = out[out.length - 1];
    if (prev && prev.role === 'user' && msg.role === 'user' && typeof prev.content === 'string' && typeof msg.content === 'string') {
      prev.content = prev.content + '\n\n' + msg.content;
    } else {
      out.push(msg);
    }
  };

  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (!isObj(m)) { i += 1; continue; }

    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const norm = normalizeAssistant(m);
      if (!Array.isArray(norm.tool_calls) || norm.tool_calls.length === 0) {
        pushNonTool({ role: 'assistant', content: textOf(m.content) || '[Tool call omitted]' });
        fixes.push('drop_empty_tool_calls');
        i += 1;
        continue;
      }

      // 收集紧跟其后的 tool 消息；遇到非 tool 消息则记入 deferred 并继续往后找漏位的 tool 结果
      const pool = new Map();
      let j = i + 1;
      // 只要后面还有属于本批 tool_call 的 tool 结果，就跨过中间的非 tool 消息（如被插队的一条 user 消息）
      const wanted = new Set(norm.tool_calls.map((tc) => tc.id));
      let lastMatchedIdx = i;
      for (let k = i + 1; k < messages.length; k++) {
        const cand = messages[k];
        if (!isObj(cand)) continue;
        if (cand.role === 'tool') {
          const cid = String(cand.tool_call_id ?? '');
          if (wanted.has(cid)) { lastMatchedIdx = k; continue; }
          // 不属于本批的 tool 消息：属于孤儿或下一批，停在它前面（除非它后面还有本批结果）
          if (!wanted.has(cid)) continue;
        } else if (cand.role === 'assistant' && toolCallIds(cand).length > 0) {
          break; // 下一条工具调用 assistant，绝不可跨越合并
        }
      }

      // 在 [i+1, lastMatchedIdx] 区间收集本批 tool 结果，其余非本批消息顺延
      const localDeferred = [];
      for (let k = i + 1; k <= lastMatchedIdx; k++) {
        const cand = messages[k];
        if (isObj(cand) && cand.role === 'tool') {
          const cid = String(cand.tool_call_id ?? '');
          if (wanted.has(cid)) {
            if (!pool.has(cid)) pool.set(cid, cand);
            else fixes.push('dedup_tool_result');
          } else {
            localDeferred.push(cand);
          }
        } else {
          localDeferred.push(cand);
        }
      }

      out.push(norm);
      let missingCount = 0;
      for (const tc of norm.tool_calls) {
        const found = pool.get(tc.id);
        if (found) {
          out.push({ ...found, tool_call_id: tc.id });
        } else {
          out.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: MISSING_TOOL_RESULT_TEXT,
          });
          missingCount += 1;
        }
      }
      if (missingCount > 0) fixes.push(`fill_missing_tool_results:${missingCount}`);
      if (localDeferred.length > 0) {
        fixes.push(`reorder_interleaved_messages:${localDeferred.length}`);
        deferred.push(...localDeferred);
      }
      i = lastMatchedIdx + 1;

      // 把顺延的非 tool 消息放在这组 tool 结果之后（但若紧跟下一批 assistant.tool_calls，也安全，因为 tool 块已闭合）
      for (const d of deferred.splice(0)) {
        if (isObj(d) && d.role === 'tool') {
          pushNonTool({ role: 'user', content: `[Late tool result for ${d.tool_call_id || 'unknown'}]: ${textOf(d.content)}` });
        } else {
          pushNonTool(d);
        }
      }
      continue;
    }

    if (m.role === 'tool') {
      // 孤儿 tool 消息：没有对应的 assistant.tool_calls 紧邻在前，转为 user 文本保留内容
      pushNonTool({ role: 'user', content: `[Tool result for ${m.tool_call_id || 'unknown'}]: ${textOf(m.content)}` });
      fixes.push('orphan_tool_to_user');
      i += 1;
      continue;
    }

    if (m.role === 'assistant') {
      out.push(normalizeAssistant(m));
    } else {
      pushNonTool(m);
    }
    i += 1;
  }

  const finalMsgs = out.length > 0 ? out : messages;
  // 若清洗后仍不满足（理论上不会），回退为原消息以免意外破坏
  if (!isWellFormed(finalMsgs)) {
    return { messages, changed: false, fixes: ['sanitize_failed_fallback_original'] };
  }
  return { messages: finalMsgs, changed: true, fixes };
}
