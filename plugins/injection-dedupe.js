/**
 * 注入去重器（injection dedupe）——淘汰 surface 上重复的记忆注入。
 *
 * ## 为什么需要它
 *
 * dsh-evolve 的注入是**一次性快照，从不回收**。实测生产会话
 * `session-cca1d4be-d536-4d05-bae7-21b2522306c9`（9,509 事件）：
 *
 * ```
 * plugin:dsh-evolve 注入 124 条，137,624 字符
 *   被 compaction 影子化    39 条
 *   仍留在 surface 的       85 条  95,366 字符
 *   同一条记忆重复注入      17 次
 * ```
 *
 * compaction 只清掉 39 条，因为保留比 0.16 的近期尾部原样保留，
 * 而注入消息散落在整个会话长度上。
 *
 * 结果：模型在一个长会话里看到的是自己记忆的十几份拷贝，而不是一份
 * 当前有效的记忆。这就是"记忆管理平面化"的确切形态——不在存储层，
 * 在会话层。
 *
 * ## 做法
 *
 * 在 `agent/pre-step` 里扫描 `session.surface.nodes`，找出
 * `source.kind === 'plugin:dsh-evolve'` 的节点，按**内容指纹**分组，
 * 每组只保留**最后一条**（最近的），其余用 surface replace 替换掉——
 * 被替换的节点从 `session.surface.nodes` 消失，`deriveMessages()` 只从
 * surface 重建，于是它们不再进入下一次模型请求。
 *
 * ## 为什么安全
 *
 * - evolve 的全部注入都带 `source.kind='plugin:dsh-evolve'`、
 *   `form:'notice'`（`dsh-evolve/lib/message-source.js`），可精确定位。
 * - evolve 注入是 `user/message`，不受 `assertToolResultRewrite` 的
 *   "只能改 content"限制（那是给 `tool/result` 用的）。
 * - 但仍须满足 `assertSourceEventReferences`：`sourceEventSeqs` 必须覆盖
 *   **每一个**被影子化的 surface 节点。
 * - surface node 0（系统提示）受 `assertSystemHeadRewrite` 保护——
 *   本插件只处理 `user/message`，不碰 node 0。
 * - `startSeq`/`endSeq` 都必须在当前 surface 中存在；已被 compaction
 *   影子化的节点不在 surface 里，跳过。
 *
 * ## 边界（重要）
 *
 * 本插件只做**体积治理**，不做目标漂移判断。通用 agent 不使用体系 B，
 * 没有权威目标源，"目标漂移"那套判据对它无意义；那部分属于 CI 侧。
 */
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { freezeMessage } from "@deepseek-ai/dsh-llm";

/**
 * 深冻结（自实现，不 import）。
 *
 * 为什么不用现成的：`deepFreeze` 在 rc.3 的 `@deepseek-ai/dsh-util-values`，
 * 在 rc.8 的 `@deepseek-ai/dsh-llm`——**两版位置不同**。import 错的位置
 * 会让整个插件 import 失败，而 DSH 把这种失败收进 diagnostics 不打 stderr
 * ⇒ 插件静默不挂上（2026-12-07 踩过：连续 4 次重启都没生效才定位到）。
 *
 * 本插件只需要冻结一层配置对象，自己实现没有版本耦合。
 */
function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

/** 只处理这个来源的注入。 */
const TARGET_SOURCE_KIND = "plugin:dsh-evolve";

/** 每次 pre-step 最多处理多少条，避免单次改动过大。 */
const DEFAULTS = deepFreeze({
  enabled: true,
  maxReplacementsPerStep: 40,
  /** 只在 surface 里的节点数超过这个数时才动手（避免小会话无谓改动）。 */
  minDuplicateGroups: 1
});

const CONFIG_KEYS = new Set(["enabled", "maxReplacementsPerStep", "minDuplicateGroups"]);

function resolveConfig(config = {}) {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(
        `InjectionDedupeConfig: unknown key "${key}" ` +
        `(allowed: ${[...CONFIG_KEYS].join(", ")})`
      );
    }
  }
  const resolved = {
    enabled: config.enabled ?? DEFAULTS.enabled,
    maxReplacementsPerStep: config.maxReplacementsPerStep ?? DEFAULTS.maxReplacementsPerStep,
    minDuplicateGroups: config.minDuplicateGroups ?? DEFAULTS.minDuplicateGroups
  };
  if (!Number.isInteger(resolved.maxReplacementsPerStep) || resolved.maxReplacementsPerStep < 0) {
    throw new Error("InjectionDedupeConfig: maxReplacementsPerStep must be a non-negative integer");
  }
  if (!Number.isInteger(resolved.minDuplicateGroups) || resolved.minDuplicateGroups < 0) {
    throw new Error("InjectionDedupeConfig: minDuplicateGroups must be a non-negative integer");
  }
  return deepFreeze(structuredClone(resolved));
}

/** 从 message 里取纯文本，用作去重指纹。 */
function textOf(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && typeof block.text === "string") out += block.text;
  }
  return out;
}

/** 指纹：规范化空白后的文本。 */
function fingerprint(text) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 构造 surface replace 操作，**兼容 rc.3 与 rc.8 的字段名差异**。
 *
 * - rc.3（生产 0.2.1-rc.3）：`{ op:'replace', startSeq, endSeq }`
 * - rc.8（0.1.0-rc.8，桥本地依赖）：`{ op:'replace', start, end }`
 *
 * 两者都要求 `sourceEventSeqs` 覆盖**每一个**被影子化的 surface 节点。
 * 字段名给错会被 session 拒绝（"carries an invalid replace surfaceOp"）。
 */
function replaceOpFor(session, seq, message) {
  const kind = detectReplaceFields(session, seq, message);
  if (kind === "rc8") return { op: "replace", start: seq, end: seq };
  if (kind === "rc3") return { op: "replace", startSeq: seq, endSeq: seq };
  return null;                                   // 两套字段名都不接受
}

/**
 * 探测当前 session 用的是哪一套 replace 字段名。
 *
 * 探测方式：**试写一次**。用一条必定存在的 surface 节点，试 `startSeq/endSeq`，
 * 被拒就试 `start/end`。试写成功的那次就是真替换——所以探测顺带完成了
 * 一次真正的去重，不浪费。
 *
 * 为什么不能靠读现有事件的 surfaceOp：现有事件多半是 `'append'`，
 * 读不出字段名（rc.8 与 rc.3 的 append 形状完全一样）。
 */
const replaceFieldCache = new WeakMap();
function detectReplaceFields(session, seq, message) {
  const cached = replaceFieldCache.get(session);
  if (cached) return cached;
  // 顺序无所谓——哪个被接受就是哪个
  const candidates = [
    { kind: "rc3", op: { op: "replace", startSeq: seq, endSeq: seq } },
    { kind: "rc8", op: { op: "replace", start: seq, end: seq } }
  ];
  for (const candidate of candidates) {
    try {
      session.append(
        "user/message",
        freezeMessage({
          ...message,
          content: [{ type: "text", text: REPLACEMENT_TEXT }]
        }),
        {
          surfaceOp: candidate.op,
          sourceEventSeqs: [seq]
        }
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
 * 被替换掉的注入留下的占位文本。
 *
 * ⚠️ 这个文本**必须与任何真实记忆内容都不可能相同**——它是"已去重"的标记，
 * 不是记忆。而且它**不参与去重分组**（见 dedupeSession 里的排除），
 * 否则占位文本会互相"重复"，永不收敛。
 */
const REPLACEMENT_TEXT = "[重复的记忆注入已合并，见最近一次注入]";

/** 取单个事件（兼容两版）。 */
function eventOf(session, seq) {
  if (typeof session.eventAt === "function") return session.eventAt(seq);
  const events = session.events ?? [];
  for (const event of events) if (event?.seq === seq) return event;
  return null;
}

/**
 * 取一条 user/message 事件的 Message。
 *
 * 两版的形状相同：事件 `data` **就是** Message 本身（不是 `{message: ...}`）。
 */
function messageOf(session, event) {
  if (!event) return null;
  if (event.type !== "user/message") return null;
  const direct = event.data;
  if (direct && typeof direct === "object") {
    if (direct.source !== undefined || direct.content !== undefined) return direct;
  }
  // 兜底：某些版本把 Message 嵌在 data.message 里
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

export class InjectionDedupe extends Service {
  static Config = z.object({
    enabled: z.boolean().default(DEFAULTS.enabled),
    maxReplacementsPerStep: z.number().step(1).min(0).default(DEFAULTS.maxReplacementsPerStep),
    minDuplicateGroups: z.number().step(1).min(0).default(DEFAULTS.minDuplicateGroups)
  });

  config;

  constructor(ctx, config = {}) {
    // Service 基类的第二参数是**服务名**（不是 config）——漏掉它会让
    // ctx.reflect.provide(undefined, ...) 抛错，插件静默不挂上。
    // 参考 @deepseek-ai/dsh-compaction-tool-result-pruner 的写法。
    super(ctx, "injectionDedupe");
    this.config = resolveConfig(config);
    // 加载即打一条日志——确认插件真被挂上（生产验证的唯一凭据）。
    // 教训（2026-12-07）：插件 import 失败时 DSH 把错误收进 diagnostics，
    // 不打 stderr ⇒ 插件静默不挂上，连续 4 次重启都没生效才发现。
    // 所以这条日志是必须的：没有它就等于没挂。
    ctx.logger?.info?.(
      `injection-dedupe loaded (enabled=${this.config.enabled}, ` +
      `maxReplacementsPerStep=${this.config.maxReplacementsPerStep})`
    );
    // console.log 走 stdout → journald，是"插件确实挂上了"的决定性证据
    // （ctx.logger 的输出去向未验证，不能只靠它）。
    console.log("[injection-dedupe] plugin loaded");
    if (!this.config.enabled) return;
    // 挂在 agent/pre-step：evolve 也是 pre-step 注册，本插件在它之后跑，
    // 这样本轮新注入的重复项也能被看到。
    ctx.on("agent/pre-step", async (payload, next) => {
      const decision = await next();
      if (decision?.kind !== "enter") return decision;
      const session = payload?.agent?.session;
      if (!session) return decision;
      try {
        const result = dedupeSession(session, {
          maxReplacementsPerStep: this.config.maxReplacementsPerStep,
          minDuplicateGroups: this.config.minDuplicateGroups,
          onWarn: (message) => ctx.logger?.warn?.(message)
        });
        if (result.replaced > 0) {
          // 2026-12-07 修审阅 #5：验收指标要换。
          //
          // 旧指标是"replace 次数"——但**空转的 replace 也计数**（占位文本互相
          // 替换），实测 2461 次里有 2450 次是空转，真正消除重复的只有 11 次。
          // 所以现在报两个数：
          //   replaced  —— 本次真的消除了多少条重复注入（幂等后才有意义）
          //   charsRemoved —— 省下的字符数（≈ 省下的 token）
          // 而且**幂等**是第一前提：第二轮必须是 0。
          ctx.logger?.info?.(
            `injection-dedupe: replaced ${result.replaced} duplicate injections ` +
            `(groups=${result.groups}, charsRemoved=${result.charsRemoved})`
          );
          console.log(
            `[injection-dedupe] replaced=${result.replaced} groups=${result.groups} ` +
            `charsRemoved=${result.charsRemoved}`
          );
        }
      } catch (error) {
        // 去重是优化，不是正确性要求——失败不许影响回合。
        ctx.logger?.warn?.(`injection-dedupe: ${error?.message ?? error}`);
      }
      return decision;
    });
  }
}

/**
 * 把 surface 上重复的注入节点替换掉，每组只留最近一条。
 *
 * 独立函数（不依赖 Cordis ctx），便于离线测试。
 *
 * @param session - 要处理的会话
 * @param options - maxReplacementsPerStep / minDuplicateGroups / onWarn
 * @returns {{ groups: number, replaced: number, charsRemoved: number }}
 */
export function dedupeSession(session, options = {}) {
  const maxReplacements = options.maxReplacementsPerStep ?? DEFAULTS.maxReplacementsPerStep;
  const minDuplicateGroups = options.minDuplicateGroups ?? DEFAULTS.minDuplicateGroups;
  const onWarn = options.onWarn ?? (() => {});
  // 收集 surface 上的注入节点，按指纹分组
  const groups = new Map();
  for (const seq of [...session.surface.nodes]) {
    const event = eventOf(session, seq);
    const message = messageOf(session, event);
    if (!message) continue;
    const source = message.source ?? {};
    if (source.kind !== TARGET_SOURCE_KIND) continue;
    const text = textOf(message);
    if (!text) continue;
    // 2026-12-07 修审阅 #5（幂等）：**占位文本不参与分组**。
    //
    // 旧实现把占位文本也当普通内容，于是第二轮扫描时 N 条占位文本互相
    // "重复"，又被替换一轮——**永不收敛**（实测第二轮又替换 3 条）。
    // 生产数据更严重：2461 次 replace 里 2450 次是占位文本互相替换（空转），
    // 真正消除重复记忆的只有 11 次。
    //
    // 占位文本本身已经表达了"这里曾经有重复"，不需要再去重。
    if (text === REPLACEMENT_TEXT) continue;
    const key = fingerprint(text);
    if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ seq, message, chars: text.length });
    }

    // 只处理有重复的组
    const duplicated = [...groups.entries()].filter(([, items]) => items.length > 1);
    if (duplicated.length < minDuplicateGroups) {
      return { groups: 0, replaced: 0, charsRemoved: 0 };
    }

    let replaced = 0;
    let charsRemoved = 0;
    const surfaceNodes = new Set(session.surface.nodes);

    for (const [, items] of duplicated) {
      if (replaced >= maxReplacements) break;
      // surface 上按 seq 升序 → 最后一条是最近的，保留它
      items.sort((a, b) => a.seq - b.seq);
      const keep = items[items.length - 1];
      for (const item of items.slice(0, -1)) {
        // 上限检查放在内层：break 只跳出内层循环，外层还要再判一次
        if (replaced >= maxReplacements) break;
        // 该节点可能已被 compaction 影子化（不在 surface 里）→ 跳过
        if (!surfaceNodes.has(item.seq)) continue;
        if (item.seq === keep.seq) continue;
        try {
          // 用一条占位内容的替身替换掉旧注入：保留事件形状与 source，
          // 只把内容换成标记文本。这样 replay 仍然合法。
          //
          // 注意：首次调用 detectReplaceFields 时它会**试写一次**来探测字段名，
          // 那次试写若成功就已经完成了本次替换。所以这里只在"字段名已缓存"
          // 的情况下再写一次——否则会重复替换。
          const cached = replaceFieldCache.get(session);
          if (cached === undefined) {
            // 首次：探测即替换
            const kind = detectReplaceFields(session, item.seq, item.message);
            if (kind === "unknown") {
              onWarn(`injection-dedupe: seq ${item.seq}: 当前 session 不支持 surface replace`);
              continue;
            }
            replaced += 1;
            charsRemoved += Math.max(0, item.chars - 32);
            continue;
          }
          const op = replaceOpFor(session, item.seq, item.message);
          if (op === null) continue;             // 两套字段名都不被接受
          session.append(
            "user/message",
            freezeMessage({
              ...item.message,
              content: [{ type: "text", text: REPLACEMENT_TEXT }]
            }),
            {
              surfaceOp: op,
              sourceEventSeqs: [item.seq]
            }
          );
          replaced += 1;
          charsRemoved += Math.max(0, item.chars - 32);
        } catch (error) {
          // 守卫不满足（sourceEventSeqs 覆盖不足 / seq 不在 surface）→
          // 跳过这一条，不影响其余。
          onWarn(`injection-dedupe: skip seq ${item.seq}: ${error?.message ?? error}`);
        }
      }
    }

  return { groups: duplicated.length, replaced, charsRemoved };
}

export { DEFAULTS, InjectionDedupe as default, fingerprint, resolveConfig, TARGET_SOURCE_KIND };
