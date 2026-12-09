/**
 * A1 工作集退出器 —— 让"当前有效的记忆"随任务变化而更新。
 *
 * ## 问题（用户 2026-12-10 评审 P0 第 1 条）
 *
 * `decision.messages` **会**被 append 成持久的 `user/message`
 * （`dsh-agent-loop/lib/index.js:1067-1072`）。所以 A1 注入的记忆：
 *
 *   - 第一次注入时进入 surface ⇒ 之后每一步都能从历史里看到它
 *     （这解决了"记忆只活一步"的问题）
 *   - 但**任务切换后它不会自己退出**。上一段任务的相关记忆仍然占着上下文，
 *     而它对当前任务可能已经无关。
 *
 * 现状：同一查询的重复注入由 `injection-dedupe.js` 控制住了，
 * 但**不同任务之间的旧记忆退出**没有解决。
 *
 * ## 做法
 *
 * 用 DSH **已经支持**的 surface replace 机制：
 *
 *   判定为新任务 ⇒ 把上一组 A1 注入节点替换成一条极短的占位消息。
 *
 * 被替换的节点从 `session.surface.nodes` 消失，而 `deriveMessages()`
 * 只从 surface 重建 ⇒ 它们不再进入后续模型请求。
 * **会话日志仍然完整**（replace 是 append-only 日志里的一次影子化），
 * 所以审计、回放、离线学习都还能看到原始注入。
 *
 * ## 与去重器的分工
 *
 * | 插件 | 解决的问题 |
 * |---|---|
 * | `injection-dedupe.js` | 同一条记忆被注入**多次** |
 * | 本模块 | **不再相关**的记忆仍然占着上下文 |
 *
 * 两件事都需要。
 *
 * ## 保守设计
 *
 * - 只处理**本插件自己**的注入（`source.kind === A1_SOURCE_KIND`），
 *   绝不碰别的插件的消息。
 * - 替换失败（session 不支持 replace / 守卫不满足）只跳过，不影响回合。
 * - **新召回为空时绝不退**（调用方保证）：退旧与注入新之间必须有新东西顶上，
 *   否则两头落空。
 * - 没有认知 id 的注入（旧版本注入）**不参与退出** —— 宁可漏退，不可误退。
 *
 * ## "新任务"的判据（换过两次实现）
 *
 * ### 第一版：词面重叠 —— **实测不成立，已换掉**
 *
 * 最初用"新旧查询有没有共同 bigram"判断。实测两个反例：
 *
 *   "课件排版怎么做" vs "那排版呢"      ⇒ 有交集 ⇒ 同一任务 ✓
 *   "课件排版怎么做" vs "股票回测怎么跑"  ⇒ **"怎么"是共同 bigram** ⇒
 *                                            被判成同一任务 ✗（应该退出）
 *
 * 中文里"怎么/如何/为什么"这类高频词几乎出现在每个问题里，
 * 零交集几乎不可能。**判据失效。**
 *
 * ### 第二版：召回结果本身说了什么（现行）
 *
 * 换一个更可靠的角度：**不需要猜"是不是新任务"，直接问"旧记忆还对
 * 当前查询有用吗"** —— 而这个答案检索器已经算出来了。
 *
 * 新召回会带回一组认知 id。把它与旧注入携带的 id 求交集：
 *
 *   - 交集非空 ⇒ 新查询召回了旧认知 ⇒ **还是同一个认知需求**，旧注入
 *     仍然有用，不退。
 *   - 交集为空 ⇒ 新查询召回的全是别的东西 ⇒ **旧的已经失去相关性**，退。
 *
 * 这个判据的好处：
 *   - 它问的是**相关性**这个真问题，不是"用户换题了吗"这个代理问题；
 *   - 追问一定会有交集（追问的答案就在旧认知里）⇒ 不误退；
 *   - 换题常常仍有交集（同一个项目的事实）⇒ 可能漏退，但漏退无害。
 *
 * 旧注入携带的 id 放在 `source.summary` 里 —— **那是持久日志字段，
 * 不发给模型**（provider 只拿 `role` + `content`，见
 * `dsh-llm/lib/index.js` 的 `messages.map`），所以：
 *   - 不污染模型的上下文；
 *   - 但离线学习、审计、回放都能看到"这次注入带的是哪些认知"。
 *
 * ### ⚠️ 按批判断，不是整体判断
 *
 * surface 上可能同时存在**几批不同任务期**的注入。按批独立判断：
 * 有交集的留、无交集的退。整体判断会把仍然相关的那批也误退。
 *
 * ### ⚠️ 不能靠位置判断"哪一批是当前的"
 *
 * 退出发生在**新注入落盘之前** ⇒ 那一刻 surface 上只有旧组。
 * "最后一组是当前组"这个假设根本不成立（第一版就是这么错的）。
 *
 * ## 分组依据：认知 id 集合（不是"连续"）
 *
 * ⚠️ 第一版按"surface 上**连续**的 A1 节点算一组"，**在真实会话里是错的**。
 *
 * 实测：真实会话里两次注入之间**必然**夹着助手回复、工具结果等别的消息。
 * 所以按"连续"分组 ⇒ **永远只有一组** ⇒ 永远没有"旧组"可退 ⇒
 * 机制在真实会话里完全不工作。
 *
 * 而单测没发现，因为单测用**同样的错误形状**构造会话 ——
 * **错误一致就互相抵消了**。这是"用 mock 验证自己"的典型陷阱。
 *
 * 现在按 `source.summary` 里携带的认知 id 集合分桶（顺序无关）。
 *
 * @module dsh-feishu/plugins/a1-workset
 */
import { freezeMessage } from "@deepseek-ai/dsh-llm";

/** 只处理这个来源的注入。 */
export const A1_SOURCE_KIND = "plugin:dsh-feishu-a1";

/**
 * 被替换掉的注入留下的占位文本。
 *
 * ⚠️ 必须与任何真实记忆内容都不可能相同，且**极短**——
 * 它的作用是"这里曾经有过一段记忆，现在已退出工作上下文"，
 * 同时**不能**占太多上下文。
 */
export const RETIRED_TEXT = "[已退出工作上下文的记忆]";

/**
 * 中文 bigram 切分（与 `dsh-learning/lib/bigram.mjs` 同源）。
 *
 * 为什么自己写而不用 dsh-learning 的：那个模块在**另一个仓库**，
 * 而这个插件要能单独挂在任何 profile 上。15 行，纯函数，零依赖。
 *
 * 为什么需要它：中文没有空格，按空格切分会把整句当一个词，
 * "课件排版" 和 "排版问题" 就毫无交集 ⇒ 判不出"这是追问还是新任务"。
 */
const CJK_RUN_RE = /[㐀-䶿一-鿿豈-﫿]+/g;
const ASCII_RUN_RE = /[a-z0-9_]+/g;

export function tokenizeBigram(text) {
  const lower = String(text ?? "").toLowerCase();
  const tokens = [];
  for (const match of lower.match(ASCII_RUN_RE) ?? []) tokens.push(match);
  for (const run of lower.match(CJK_RUN_RE) ?? []) {
    if (run.length === 1) tokens.push(run);
    else for (let i = 0; i < run.length - 1; i += 1) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

/**
 * 两段文本的词面重叠度（bigram Jaccard）。
 *
 * ⚠️ **不要用它判断"是不是新任务"** —— 中文高频词（"怎么/如何"）
 * 会让不相关的查询也"有交集"。见模块注释里的第一版教训。
 * 它现在的用途只有一个：**调试时看两次召回的相似度**。
 *
 * @returns {number} 0..1；两组词元完全不相交时为 0
 */
export function overlapOf(a, b) {
  const ta = new Set(tokenizeBigram(a));
  const tb = new Set(tokenizeBigram(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  return inter / (ta.size + tb.size - inter);
}

/**
 * 把认知 id 集合编码进 `source.summary`。
 *
 * 为什么放 summary：它是**持久日志字段，不发给模型**
 * （provider 只拿 role + content）。所以它既能跨 step 传递
 * "这次注入了哪些认知"，又不占模型上下文。
 *
 * 格式：`a1:<id1>,<id2>`。用逗号分隔（id 形如 `cog_xxx`，
 * 不含逗号）。空集合编码成 `a1:`（长度 3，与"没有"可区分：
 * `summary` 缺失 ⇒ 不是我们的注入或旧版本没有这个字段）。
 */
export function encodeIds(ids) {
  return `a1:${[...ids].join(",")}`;
}

/** 从 `source.summary` 解出认知 id 集合；不是我们的格式 ⇒ 空集。 */
export function decodeIds(summary) {
  const text = String(summary ?? "");
  if (!text.startsWith("a1:")) return new Set();
  const body = text.slice(3);
  if (!body) return new Set();
  return new Set(body.split(",").map((s) => s.trim()).filter(Boolean));
}

/**
 * 旧工作集是否仍然相关。
 *
 * 判据：**新召回的认知 id 与旧注入携带的 id 有交集** ⇒ 仍然相关。
 *
 * - 交集非空 ⇒ 新查询又要用到旧认知 ⇒ 不退。
 * - 交集为空 ⇒ 旧认知对当前查询不再相关 ⇒ 退。
 *
 * ⚠️ 保守偏向：交集为空时**才**退。宁可多留一点上下文，
 * 也不要让模型看不见刚召回的记忆。
 *
 * @param {Set<string>} previousIds - 旧注入携带的认知 id
 * @param {Set<string>} currentIds  - 新召回的认知 id
 * @returns {boolean} true = 仍然相关（保留）
 */
export function stillRelevant(previousIds, currentIds) {
  if (!previousIds || previousIds.size === 0) return true;   // 没有信息 ⇒ 不动
  if (!currentIds || currentIds.size === 0) return true;       // 新召回为空 ⇒ 不动
  for (const id of currentIds) if (previousIds.has(id)) return true;
  return false;
}

/** 取单个事件（兼容两版）。 */
function eventOf(session, seq) {
  if (typeof session.eventAt === "function") return session.eventAt(seq);
  const events = session.events ?? [];
  for (const event of events) if (event?.seq === seq) return event;
  return null;
}

/** 取一条 user/message 事件的 Message。 */
function messageOf(session, event) {
  if (!event) return null;
  if (event.type !== "user/message") return null;
  const direct = event.data;
  if (direct && typeof direct === "object") {
    if (direct.source !== undefined || direct.content !== undefined) return direct;
  }
  const nested = event.data?.message;
  if (nested && typeof nested === "object") return nested;
  if (typeof session.deriveEventMessage === "function") {
    try {
      return session.deriveEventMessage(event);
    } catch {
      return null;
    }
  }
  return null;
}

/** 从 message 里取纯文本。 */
export function textOf(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && typeof block.text === "string") out += block.text;
  }
  return out;
}

/**
 * 找出 surface 上属于本插件的注入节点，按**注入批次**分组。
 *
 * ## 分组依据：注入携带的认知 id 集合（不是"连续"）
 *
 * ⚠️ 第一版按"surface 上**连续**的 A1 节点算一组"，**在真实会话里是错的**。
 *
 * 实测（2026-12-10 真实 session 验证）：真实会话里两次注入之间**必然**夹着
 * 助手回复、工具结果等别的消息。所以按"连续"分组 ⇒ **永远只有一组** ⇒
 * 永远没有"旧组"可退 ⇒ 机制在真实会话里完全不工作。
 *
 * 而单测没发现，因为单测用同样的错误形状构造会话 —— **错误一致就互相抵消了**。
 * 这是"用 mock 验证自己"的典型陷阱。
 *
 * 现在按 **`source.summary` 里携带的认知 id 集合**分组：
 * 同一次召回注入的节点带**同一组 id** ⇒ 归为一批。
 * 批次之间自然就是任务边界。
 *
 * ⚠️ 没有 id 的注入（老版本注入，或 summary 格式不对）**单独成组**，
 * 且视为"当前组"（不参与退出）—— 宁可漏退，不可误退。
 *
 * @returns {Array<{items:Array, ids:Set<string>}>}
 */
export function collectInjectionGroups(session, { sourceKind = A1_SOURCE_KIND } = {}) {
  // 按 id 集合的**指纹**分桶（顺序无关）。
  const buckets = new Map();
  const order = [];
  for (const seq of [...session.surface.nodes]) {
    const event = eventOf(session, seq);
    const message = messageOf(session, event);
    if (!message) continue;
    const source = message.source ?? {};
    if (source.kind !== sourceKind) continue;
    const text = textOf(message);
    if (!text || text === RETIRED_TEXT) continue;
    const ids = decodeIds(source.summary);
    const key = ids.size ? [...ids].sort().join(',') : `__no_ids__${seq}`;
    if (!buckets.has(key)) {
      buckets.set(key, { items: [], ids: new Set(ids) });
      order.push(key);
    }
    const bucket = buckets.get(key);
    bucket.items.push({ seq, message, chars: text.length });
    for (const id of ids) bucket.ids.add(id);
  }
  // 按**首次出现顺序**返回（而不是 id 排序）—— 顺序决定"哪一组是当前的"。
  return order.map((k) => buckets.get(k));
}

/**
 * replace 操作字段名的两套形状。
 *
 * - rc.3（生产 0.2.1-rc.3）：`{ op:'replace', startSeq, endSeq }`
 * - rc.8：`{ op:'replace', start, end }`
 *
 * 与 `injection-dedupe.js` 同样的处理：**试写一次来探测**，
 * 被接受的那次顺带完成了替换。
 */
const replaceFieldCache = new WeakMap();

function replaceOpFor(session, seq) {
  const cached = replaceFieldCache.get(session);
  if (cached === "rc3") return { op: "replace", startSeq: seq, endSeq: seq };
  if (cached === "rc8") return { op: "replace", start: seq, end: seq };
  return null;
}

function detectReplaceFields(session, seq, message) {
  const candidates = [
    { kind: "rc3", op: { op: "replace", startSeq: seq, endSeq: seq } },
    { kind: "rc8", op: { op: "replace", start: seq, end: seq } },
  ];
  for (const candidate of candidates) {
    try {
      session.append(
        "user/message",
        freezeMessage({
          ...message,
          content: [{ type: "text", text: RETIRED_TEXT }],
        }),
        { surfaceOp: candidate.op, sourceEventSeqs: [seq] },
      );
      replaceFieldCache.set(session, candidate.kind);
      return candidate.kind;
    } catch {
      // 这个字段名不被这版接受，试下一个
    }
  }
  replaceFieldCache.set(session, "unknown");
  return "unknown";
}

/**
 * 把给定的注入组替换成占位消息，让它们退出工作上下文。
 *
 * @param session
 * @param {Array<{items:Array}>} groups - collectInjectionGroups 的结果
 * @param {object} [options]
 * @param {number} [options.maxReplacements]
 * @param {(m:string)=>void} [options.onWarn]
 * @returns {{retired:number, charsRemoved:number}}
 */
export function retireGroups(session, groups, options = {}) {
  const maxReplacements = options.maxReplacements ?? 20;
  const onWarn = options.onWarn ?? (() => {});
  let retired = 0;
  let charsRemoved = 0;
  const surfaceNodes = new Set(session.surface.nodes);

  for (const group of groups) {
    for (const item of group.items) {
      if (retired >= maxReplacements) break;
      if (!surfaceNodes.has(item.seq)) continue;   // 已被 compaction 影子化
      try {
        const cached = replaceFieldCache.get(session);
        if (cached === undefined) {
          const kind = detectReplaceFields(session, item.seq, item.message);
          if (kind === "unknown") {
            onWarn(`a1-workset: seq ${item.seq}: 当前 session 不支持 surface replace`);
            continue;
          }
          retired += 1;
          charsRemoved += Math.max(0, item.chars - RETIRED_TEXT.length);
          continue;
        }
        const op = replaceOpFor(session, item.seq);
        if (op === null) continue;
        session.append(
          "user/message",
          freezeMessage({
            ...item.message,
            content: [{ type: "text", text: RETIRED_TEXT }],
          }),
          { surfaceOp: op, sourceEventSeqs: [item.seq] },
        );
        retired += 1;
        charsRemoved += Math.max(0, item.chars - RETIRED_TEXT.length);
      } catch (error) {
        onWarn(`a1-workset: skip seq ${item.seq}: ${error?.message ?? error}`);
      }
    }
  }
  return { retired, charsRemoved };
}

/**
 * 旧工作集是否已经失去相关性。
 *
 * @param {object} session
 * @param {object} options
 * @param {Iterable<string>} options.currentIds - 新召回的认知 id
 * @returns {{stale:boolean, previousIds:Set<string>, reason:string}}
 */
export function assessWorkset(session, { currentIds = [] } = {}) {
  const groups = collectInjectionGroups(session);
  if (!groups.length) {
    return { stale: false, previousIds: new Set(), reason: 'no_injections' };
  }
  const cur = new Set(currentIds);

  // ⚠️ **不能靠位置判断"哪一组是当前的"**（第一版的错）。
  //
  // 退出发生在**新注入落盘之前** ⇒ 那一刻 surface 上只有旧组，
  // "最后一组是当前组"这个假设根本不成立。
  //
  // 正确判据：**按批判断** —— 每一批独立看它与新召回有没有 id 重叠：
  //   - 有重叠 ⇒ 这批仍然有用 ⇒ 留
  //   - 无重叠 ⇒ 这批已经失去相关性 ⇒ 退
  //
  // 按批（而不是整体）是关键：surface 上可能同时存在几批不同任务期的注入，
  // 其中一批仍然相关、另一批不相关 —— 整体判断会把仍然相关的那批也误退。
  //
  // 没有 id 的组（老版本注入）：**不参与退出**（宁可漏退，不可误退）。
  const overlapping = groups.filter((g) => stillRelevant(g.ids, cur));
  const staleGroups = groups.filter((g) => g.ids.size && !stillRelevant(g.ids, cur));

  if (!staleGroups.length) {
    // reason 要**准确反映情况** —— 排查时靠它判断"为什么没退"。
    //   无注入            → 没有可退的
    //   有批次且全部重叠   → 都还相关，不该退
    //   有批次但都没 id     → 老版本注入，判不了，不动
    const noIdGroups = groups.filter((g) => !g.ids.size);
    let reason = 'all_groups_still_relevant';
    if (noIdGroups.length === groups.length) reason = 'no_ids_cannot_judge';
    else if (noIdGroups.length > 0) reason = 'some_groups_have_no_ids';
    return {
      stale: false,
      previousIds: new Set(),
      reason,
      kept: overlapping.length,
    };
  }
  const previousIds = new Set();
  for (const g of staleGroups) for (const id of g.ids) previousIds.add(id);
  return {
    stale: true,
    previousIds,
    reason: 'no_overlap_with_new_recall',
    groups: staleGroups,
    kept: overlapping.length,
  };
}

/**
 * 任务切换时退出旧工作集。
 *
 * @param session
 * @param {object} options
 * @param {Iterable<string>} options.currentIds - 新召回的认知 id
 * @param {number} [options.maxReplacements]
 * @param {(m:string)=>void} [options.onWarn]
 * @returns {{retired:number, charsRemoved:number, boundary:boolean, reason:string}}
 */
export function exitStaleWorkset(session, options = {}) {
  const { currentIds = [], maxReplacements = 20, onWarn = () => {} } = options;
  const assess = assessWorkset(session, { currentIds });
  if (!assess.stale) {
    return { retired: 0, charsRemoved: 0, boundary: false, reason: assess.reason };
  }
  const { retired, charsRemoved } = retireGroups(session, assess.groups, { maxReplacements, onWarn });
  return { retired, charsRemoved, boundary: true, reason: assess.reason };
}
