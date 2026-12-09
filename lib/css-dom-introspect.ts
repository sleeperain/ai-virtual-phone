// lib/css-dom-introspect.ts
// 小卷 CSS 能力的运行时探针，解决两个老问题：
//   1) 它只知道 css-examples 里手写的「精选 30-50 条」选择器 → 现在可以从浏览器已加载的
//      CSSOM 里检索**全量**选择器（styles/*.css 全打包在 document.styleSheets 里，同源可读），
//      不需要维护静态清单，版本升级也不会和真实样式漂移。
//   2) 它看不到 DOM 结构 → 现在可以抓当前页面的真实层级树 + 每个候选选择器在页面上的命中数。
// 另外提供写入后自检：把新 CSS 的选择器跑一遍 querySelectorAll，0 命中和未定义变量立刻抖出来。
// 全部只在浏览器端执行；服务端渲染或环境不支持时安全降级。

export type StyleSelectorEntry = {
    /** 单条选择器（已从逗号列表里拆开） */
    selector: string;
    /** 来源样式表文件名 / 内联 */
    source: string;
    /** 包裹它的 @media 条件（没有则 undefined） */
    media?: string;
    /** 声明块压缩成单行 */
    declarations: string;
};

export type StyleCatalog = {
    entries: StyleSelectorEntry[];
    /** 所有出现过的自定义属性名（--xxx） */
    customProps: Set<string>;
    /** CSSOM 里扫描到的规则条数 */
    ruleCount: number;
};

/** 状态/伪元素：这些东西挂在选择器上时 querySelectorAll 命不中，但规则本身仍然有效 */
const DYNAMIC_PSEUDO_RE = /::?(?:before|after|first-line|first-letter|selection|placeholder|marker|backdrop|file-selector-button|hover|active|focus|focus-visible|focus-within|visited|link|any-link|target|checked|disabled|enabled|placeholder-shown|autofill|default|indeterminate|read-only|read-write|required|optional|valid|invalid|in-range|out-of-range|user-invalid)(?![\w-])/gi;

function isBrowser(): boolean {
    return typeof window !== "undefined" && typeof document !== "undefined";
}

function compressWhitespace(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

/** 把逗号分隔的选择器列表切开，跳过 () [] "" 里的逗号（:is(a, b)、[x="a,b"] 不能切坏） */
export function splitSelectorList(raw: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let quote = "";
    let current = "";
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote) {
            current += ch;
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
        if (ch === "(" || ch === "[") { depth += 1; current += ch; continue; }
        if (ch === ")" || ch === "]") { depth = Math.max(0, depth - 1); current += ch; continue; }
        if (ch === "," && depth === 0) { out.push(current.trim()); current = ""; continue; }
        current += ch;
    }
    if (current.trim()) out.push(current.trim());
    return out.filter(Boolean);
}

/** 去掉状态伪类和伪元素，得到"这条规则指向的元素大概长什么样"的近似选择器 */
export function relaxSelector(selector: string): string {
    const relaxed = selector.replace(DYNAMIC_PSEUDO_RE, "").replace(/\s+/g, " ").trim();
    if (!relaxed || relaxed === selector) return "";
    // 去掉被掏空的尾随组合符，例如 ".a > :hover" → ".a"
    const cleaned = relaxed.replace(/\s*[>+~]\s*$/, "").trim();
    if (!cleaned || cleaned === "*") return "";
    return cleaned;
}

/** 统计某选择器在当前页面命中多少元素；状态伪类命不中时退回近似选择器再数一次 */
export function countSelectorMatches(selector: string, root?: ParentNode): number {
    if (!isBrowser()) return 0;
    const scope: ParentNode = root || document;
    try {
        const direct = scope.querySelectorAll(selector).length;
        if (direct > 0) return direct;
    } catch { /* 伪元素/非法选择器：走近似 */ }
    const relaxed = relaxSelector(selector);
    if (!relaxed) return 0;
    try {
        return scope.querySelectorAll(relaxed).length;
    } catch {
        return 0;
    }
}

function sheetLabel(sheet: CSSStyleSheet): string {
    try {
        const href = sheet.href || "";
        if (href) {
            const clean = href.split("?")[0].split("#")[0];
            return clean.split("/").pop() || clean;
        }
    } catch { /* ignore */ }
    const owner = sheet.ownerNode as Element | null;
    const id = owner?.getAttribute?.("id") || "";
    if (id) return `#${id}`;
    return "内联样式";
}

function styleSheetSignature(): string {
    if (!isBrowser()) return "";
    try {
        return Array.from(document.styleSheets).map((sheet, index) => {
            const owner = sheet.ownerNode as (Element & { textContent?: string | null }) | null;
            const textLength = owner?.tagName === "STYLE" ? (owner.textContent || "").length : 0;
            return `${index}:${sheet.href || ""}:${owner?.id || ""}:${textLength}`;
        }).join("|");
    } catch {
        return "";
    }
}

function collectCustomProps(declarations: string, into: Set<string>): void {
    const matches = declarations.match(/--[\w-]+\s*:/g);
    if (!matches) return;
    for (const raw of matches) into.add(raw.replace(/\s*:$/, "").trim());
}

function walkRules(
    rules: CSSRuleList,
    source: string,
    media: string,
    entries: StyleSelectorEntry[],
    vars: Set<string>,
    budget: { left: number },
): void {
    for (let i = 0; i < rules.length && budget.left > 0; i++) {
        const rule = rules[i] as unknown as {
            selectorText?: string;
            style?: CSSStyleDeclaration;
            cssRules?: CSSRuleList;
            conditionText?: string;
            media?: { mediaText?: string };
            keyText?: string;
        };
        const isKeyframeChild = typeof rule.keyText === "string";
        if (typeof rule.selectorText === "string" && rule.style && !isKeyframeChild) {
            budget.left -= 1;
            const declarations = compressWhitespace(rule.style.cssText || "");
            collectCustomProps(declarations, vars);
            for (const selector of splitSelectorList(rule.selectorText)) {
                entries.push({ selector, source, media: media || undefined, declarations });
            }
            continue;
        }
        if (rule.cssRules) {
            const condition = rule.conditionText || rule.media?.mediaText || "";
            const nested = condition
                ? (media ? `${media} 且 ${condition}` : condition)
                : media;
            walkRules(rule.cssRules, source, nested, entries, vars, budget);
        }
    }
}

/** 状态/伪元素判定（带 g 标志的正则用 test 有 lastIndex 状态，统一走这个包装） */
function hasDynamicPseudo(selector: string): boolean {
    DYNAMIC_PSEUDO_RE.lastIndex = 0;
    const hit = DYNAMIC_PSEUDO_RE.test(selector);
    DYNAMIC_PSEUDO_RE.lastIndex = 0;
    return hit;
}

let classCountCache: Map<string, number> | null = null;

/**
 * 全文档每个类名的出现次数。一次检索内只遍历一次 DOM（读工具时用，
 * 调用方在开头重置缓存，保证每次工具调用的数据都是新鲜的）。
 */
function documentClassCounts(): Map<string, number> {
    if (classCountCache) return classCountCache;
    const map = new Map<string, number>();
    if (!isBrowser()) { classCountCache = map; return map; }
    const all = document.getElementsByTagName("*");
    for (let i = 0; i < all.length; i++) {
        const classAttr = all[i].getAttribute("class");
        if (!classAttr) continue;
        for (const name of classAttr.split(/\s+/)) {
            if (!name) continue;
            map.set(name, (map.get(name) || 0) + 1);
        }
    }
    classCountCache = map;
    return map;
}

/**
 * 形如 `.foo` 的单类选择器，命中数可以直接从类名计数表读，不必 querySelectorAll。
 * 多类/带伪类的选择器一律返回 null（交给真查，保证数字准确）。
 */
function fastClassMatchCount(selector: string): number | null {
    const parts = selector.split(".");
    if (parts.length !== 2 || parts[0] !== "") return null;
    const name = parts[1];
    if (!/^[A-Za-z_][\w-]*$/.test(name)) return null;
    return documentClassCounts().get(name) || 0;
}

let catalogCache: { signature: string; catalog: StyleCatalog } | null = null;

/**
 * 扫描当前页面已加载的全部样式规则（含 @media 内部、含用户自定义 CSS）。
 * 结果按 styleSheets 快照做缓存，样式表变化（含 <style> 内容长度变化）时自动重建。
 */
export function collectStyleCatalog(): StyleCatalog {
    const empty: StyleCatalog = { entries: [], customProps: new Set(), ruleCount: 0 };
    if (!isBrowser()) return empty;
    const signature = styleSheetSignature();
    if (catalogCache && catalogCache.signature === signature) return catalogCache.catalog;

    const entries: StyleSelectorEntry[] = [];
    const customProps = new Set<string>();
    const budget = { left: 12000 };
    for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList | null = null;
        try {
            rules = sheet.cssRules;
        } catch {
            continue; // 跨域样式表读不到，跳过
        }
        if (!rules) continue;
        walkRules(rules, sheetLabel(sheet), "", entries, customProps, budget);
    }
    const catalog: StyleCatalog = { entries, customProps, ruleCount: entries.length };
    catalogCache = { signature, catalog };
    return catalog;
}

export type FindSelectorsOptions = {
    /** 关键词，空格分隔多个则要求全部命中；不传则返回命中数最高的规则 */
    keyword?: string;
    /** 只在这个选择器范围内统计命中数（例如 ".chat-room-wrapper"） */
    scopeSelector?: string;
    /** 返回条数，默认 30，最多 80 */
    limit?: number;
    /** 只看当前页面真有元素的 */
    onlyMatched?: boolean;
    /** 关键词匹配范围：只匹配选择器文本，或也匹配声明（属性值） */
    matchIn?: "selector" | "both";
};

export type FindSelectorsResult = {
    scanned: number;
    totalCandidates: number;
    lines: string[];
};

/** 全量选择器检索：返回可直接喂给小卷的文本（选择器 + 命中数 + 来源 + 声明摘要） */
export function findStyleSelectors(options: FindSelectorsOptions = {}): FindSelectorsResult {
    classCountCache = null; // 每次检索重建一次类名计数表
    const catalog = collectStyleCatalog();
    const limit = Math.min(Math.max(options.limit ?? 30, 1), 80);
    const matchIn = options.matchIn === "selector" ? "selector" : "both";
    const keywords = (options.keyword || "").toLowerCase().split(/\s+/).filter(Boolean);

    let scope: ParentNode | undefined;
    if (options.scopeSelector && isBrowser()) {
        try {
            scope = document.querySelector(options.scopeSelector) || undefined;
        } catch {
            scope = undefined;
        }
    }

    const candidates: { entry: StyleSelectorEntry; matched: number }[] = [];
    // 性能：类选择器走「页面类名计数表」快速通道（一次 DOM 遍历搞定上万条），
    // 其余复杂选择器才真查，且总量有预算——否则手机上一次检索要跑上万次 querySelectorAll。
    let queryBudget = 1500;
    for (const entry of catalog.entries) {
        if (keywords.length > 0) {
            const haystack = matchIn === "both"
                ? `${entry.selector} ${entry.declarations}`.toLowerCase()
                : entry.selector.toLowerCase();
            if (!keywords.every((word) => haystack.includes(word))) continue;
        }
        let matched: number;
        const fast = scope ? null : fastClassMatchCount(entry.selector);
        if (fast !== null) {
            matched = fast;
        } else if (queryBudget > 0) {
            queryBudget -= 1;
            matched = countSelectorMatches(entry.selector, scope);
        } else {
            matched = 0;
        }
        if (options.onlyMatched && matched === 0) continue;
        candidates.push({ entry, matched });
    }

    candidates.sort((a, b) => {
        if (b.matched !== a.matched) return b.matched - a.matched;
        const aState = hasDynamicPseudo(a.entry.selector) ? 1 : 0;
        const bState = hasDynamicPseudo(b.entry.selector) ? 1 : 0;
        if (aState !== bState) return aState - bState;
        return a.entry.selector.length - b.entry.selector.length;
    });

    const lines: string[] = [];
    for (const { entry, matched } of candidates.slice(0, limit)) {
        const media = entry.media ? `（${entry.media}）` : "";
        const decl = entry.declarations.length > 180
            ? `${entry.declarations.slice(0, 180)}…`
            : entry.declarations;
        lines.push(`· ${entry.selector}${media} — 命中 ${matched} 个元素 —— 来源 ${entry.source}`);
        if (decl) lines.push(`    ${decl}`);
    }
    return { scanned: catalog.ruleCount, totalCandidates: candidates.length, lines };
}

export type DomSnapshotOptions = {
    /** 从哪个元素开始抓，默认 .phone-shell（手机屏幕），没有则退回 body */
    rootSelector?: string;
    /** 递归深度，默认 5，最多 10 */
    maxDepth?: number;
    /** 节点预算，默认 220，最多 600 */
    maxNodes?: number;
};

export type DomSnapshotResult = {
    rootSelector: string;
    nodeCount: number;
    truncated: boolean;
    lines: string[];
};

function summarizeText(text: string): string {
    const clean = compressWhitespace(text);
    if (!clean) return "";
    return clean.length > 24 ? `"${clean.slice(0, 24)}…"` : `"${clean}"`;
}

function describeElement(el: Element): string {
    let out = el.tagName.toLowerCase();
    if (el.id) out += `#${el.id}`;
    const classes = (el.getAttribute("class") || "").split(/\s+/).filter(Boolean);
    if (classes.length > 0) {
        out += `.${classes.slice(0, 6).join(".")}`;
        if (classes.length > 6) out += `(+${classes.length - 6})`;
    }
    const dataAttrs = Array.from(el.attributes)
        .filter((attr) => attr.name.startsWith("data-"))
        .map((attr) => attr.name);
    if (dataAttrs.length > 0) {
        out += ` [${dataAttrs.slice(0, 4).join(" ")}${dataAttrs.length > 4 ? " +…" : ""}]`;
    }
    if (el.getAttribute("role")) out += ` role=${el.getAttribute("role")}`;
    return out;
}

/** 抓当前页面的真实 DOM 层级树（限深限量，文本节点只留摘要） */
export function snapshotDom(options: DomSnapshotOptions = {}): DomSnapshotResult {
    const defaultRoot = ".phone-shell";
    let rootSelector = options.rootSelector?.trim() || defaultRoot;
    if (!isBrowser()) return { rootSelector, nodeCount: 0, truncated: false, lines: ["（当前不在浏览器环境，读不到 DOM）"] };

    let root: Element | null = null;
    try {
        root = document.querySelector(rootSelector);
    } catch {
        root = null;
    }
    if (!root && !options.rootSelector) {
        root = document.body;
        rootSelector = "body";
    }
    if (!root) {
        return { rootSelector, nodeCount: 0, truncated: false, lines: [`（当前页面找不到元素：${rootSelector}）`] };
    }

    const maxDepth = Math.min(Math.max(options.maxDepth ?? 5, 1), 10);
    const maxNodes = Math.min(Math.max(options.maxNodes ?? 220, 10), 600);
    const lines: string[] = [];
    let nodeCount = 0;
    let truncated = false;

    const walk = (el: Element, depth: number, isLast: boolean) => {
        if (nodeCount >= maxNodes) { truncated = true; return; }
        nodeCount += 1;
        const indent = "  ".repeat(depth);
        const branch = depth === 0 ? "" : (isLast ? "└ " : "├ ");
        const text = el.children.length === 0 ? summarizeText(el.textContent || "") : "";
        lines.push(`${indent}${branch}${describeElement(el)}${text ? ` ${text}` : ""}`);
        if (depth >= maxDepth) {
            if (el.children.length > 0) {
                truncated = true;
                lines.push(`${indent}  …（第 ${depth + 1} 层有 ${el.children.length} 个子元素，已到深度上限）`);
            }
            return;
        }
        const children = Array.from(el.children);
        // 到节点预算边缘时，把剩下的兄弟一次性标注出来，避免逛不到
        for (let i = 0; i < children.length; i++) {
            if (nodeCount >= maxNodes) {
                const rest = children.length - i;
                if (rest > 0) {
                    truncated = true;
                    lines.push(`${indent}  …（还有 ${rest} 个子元素未展开）`);
                }
                return;
            }
            walk(children[i], depth + 1, i === children.length - 1);
        }
    };

    walk(root, 0, true);
    return { rootSelector, nodeCount, truncated, lines };
}

// ── CSS 文本解析（用于写入后自检：文本还没进样式表，读不了 CSSOM，只能自己切） ──

/** 这些 @ 规则里面的内容还是普通规则，要递归进去 */
const NESTED_AT_RULES = new Set(["media", "supports", "layer", "container", "scope", "document"]);

function matchBrace(text: string, openIndex: number): number {
    let depth = 0;
    let quote = "";
    for (let i = openIndex; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

export type ParsedCss = {
    rules: { selector: string; declarations: string }[];
    definedVars: Set<string>;
};

/** 把一段 CSS 文本切成「选择器 + 声明块」，@media 等条件规则递归展开，@keyframes/@font-face 跳过不统计 */
export function parseCssText(raw: string): ParsedCss {
    const rules: ParsedCss["rules"] = [];
    const definedVars = new Set<string>();
    if (!raw) return { rules, definedVars };
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, "");
    let i = 0;
    while (i < css.length) {
        const brace = css.indexOf("{", i);
        if (brace === -1) break;
        const prelude = css.slice(i, brace).trim();
        const close = matchBrace(css, brace);
        if (close === -1) break;
        const body = css.slice(brace + 1, close);
        if (prelude.startsWith("@")) {
            const name = (prelude.match(/^@([\w-]+)/)?.[1] || "").toLowerCase();
            if (NESTED_AT_RULES.has(name)) {
                const inner = parseCssText(body);
                rules.push(...inner.rules);
                inner.definedVars.forEach((item) => definedVars.add(item));
            } else {
                // @keyframes / @font-face / @property：里面的 --x 也算已定义
                collectCustomProps(body, definedVars);
            }
            i = close + 1;
            continue;
        }
        if (prelude) {
            collectCustomProps(body, definedVars);
            const declarations = compressWhitespace(body);
            for (const selector of splitSelectorList(prelude)) rules.push({ selector, declarations });
        }
        i = close + 1;
    }
    return { rules, definedVars };
}

function levenshtein(a: string, b: string, cap: number): number {
    if (a === b) return 0;
    const prev = new Array<number>(b.length + 1);
    const curr = new Array<number>(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
        curr[0] = i;
        let rowMin = curr[0];
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            if (curr[j] < rowMin) rowMin = curr[j];
        }
        if (rowMin > cap) return cap + 1;
        for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
    }
    return prev[b.length];
}

/** 在已知名字里找最像的几个，用于「你是不是想写 --c-bubble-self」这类提示 */
function nearestNames(target: string, pool: Iterable<string>, max = 3): string[] {
    const scored: { name: string; score: number }[] = [];
    for (const name of pool) {
        if (Math.abs(name.length - target.length) > 8) continue;
        const distance = levenshtein(target, name, 6);
        if (distance <= 6) scored.push({ name, score: distance });
    }
    scored.sort((a, b) => a.score - b.score || a.name.length - b.name.length);
    return scored.slice(0, max).map((item) => item.name);
}

export type CssSelfCheckResult = {
    /** 解析出的规则条数（@media 内的也算） */
    ruleCount: number;
    /** 解析出的选择器条数（逗号列表已拆开） */
    selectorCount: number;
    /** 在当前页面上一个元素都命不中的选择器 */
    zeroMatch: { selector: string; approximated: number }[];
    /** 引用了但找不到定义的变量 */
    missingVars: { name: string; suggestions: string[] }[];
    /** 校验所用的根元素选择器 */
    checkedScope: string;
    /** 页面上已知的变量总数 */
    knownVarCount: number;
};

/**
 * 写入后自检：把这段 CSS 的选择器在当前页面上跑一遍，并核对 var() 引用是否存在。
 * 这不是拦截——CSS 已经写进去了，自检结果只是让模型当场发现写错的选择器/变量名。
 */
export function inspectCssText(css: string, options: { scopeSelector?: string } = {}): CssSelfCheckResult {
    const parsed = parseCssText(css);
    if (!isBrowser()) {
        return {
            ruleCount: parsed.rules.length,
            selectorCount: parsed.rules.length,
            zeroMatch: [],
            missingVars: [],
            checkedScope: options.scopeSelector || "",
            knownVarCount: 0,
        };
    }

    const checkedScope = options.scopeSelector?.trim() || "当前页面";
    let scopeEl: Element | null = null;
    try {
        scopeEl = options.scopeSelector ? document.querySelector(checkedScope) : null;
    } catch {
        scopeEl = null;
    }
    // 注意：校验基准必须是整份文档而不是某个容器——`:root { --x: y }` 这类规则
    // 从 body 往下查会命中 0 个元素，属于假警报。容器只用于取计算样式。
    const scope: ParentNode = document;

    const zeroMatch: CssSelfCheckResult["zeroMatch"] = [];
    for (const rule of parsed.rules) {
        const selector = rule.selector;
        if (selector.includes("{{")) continue; // 提示词模板残留，不是真选择器
        let direct = 0;
        try {
            direct = scope.querySelectorAll(selector).length;
        } catch {
            direct = 0;
        }
        if (direct > 0) continue;
        const relaxed = relaxSelector(selector);
        let approximated = 0;
        if (relaxed) {
            try {
                approximated = scope.querySelectorAll(relaxed).length;
            } catch {
                approximated = 0;
            }
        }
        if (approximated > 0) continue; // 状态伪类规则，元素是存在的
        zeroMatch.push({ selector, approximated });
    }

    const catalog = collectStyleCatalog();
    const known = new Set<string>(catalog.customProps);
    parsed.definedVars.forEach((name) => known.add(name));

    let computed: CSSStyleDeclaration | null = null;
    try {
        computed = getComputedStyle(scopeEl || document.documentElement);
    } catch {
        computed = null;
    }

    const missingVars: CssSelfCheckResult["missingVars"] = [];
    const seen = new Set<string>();
    const refs = css.matchAll(/var\(\s*(--[\w-]+)/g);
    for (const ref of refs) {
        const name = ref[1];
        if (seen.has(name)) continue;
        seen.add(name);
        if (known.has(name)) continue;
        if (computed) {
            let live = "";
            try {
                live = computed.getPropertyValue(name).trim();
            } catch {
                live = "";
            }
            if (live) continue; // 页面上确实有这个变量（可能由内联样式或祖先节点提供）
        }
        missingVars.push({ name, suggestions: nearestNames(name, known) });
    }

    return {
        ruleCount: parsed.rules.length,
        selectorCount: parsed.rules.length,
        zeroMatch,
        missingVars,
        checkedScope,
        knownVarCount: known.size,
    };
}

/** 把自检结果排版成给小卷看的几行文本（没有问题时返回空数组） */
export function formatCssSelfCheck(result: CssSelfCheckResult): string[] {
    const lines: string[] = [];
    if (result.selectorCount === 0) {
        lines.push("· 这段 CSS 里没解析出任何规则（可能只写了变量定义或注释）");
        return lines;
    }
    if (result.zeroMatch.length === 0 && result.missingVars.length === 0) {
        lines.push(`· ${result.selectorCount} 条选择器在 ${result.checkedScope} 内都能命中元素，变量引用也都有效`);
        return lines;
    }
    if (result.zeroMatch.length > 0) {
        const shown = result.zeroMatch.slice(0, 8).map((item) => item.selector).join("、");
        const more = result.zeroMatch.length > 8 ? ` 等 ${result.zeroMatch.length} 条` : "";
        lines.push(`· 有 ${result.zeroMatch.length} 条选择器在 ${result.checkedScope} 内一个元素都命不中：${shown}${more}`);
        lines.push("  → 可能是选择器名写错，或目标元素不在这个页面；用「查找选择器」核对真实类名，用「查看页面结构」看层级");
    }
    if (result.missingVars.length > 0) {
        for (const item of result.missingVars.slice(0, 6)) {
            const hint = item.suggestions.length > 0 ? `（相近的：${item.suggestions.join("、")}）` : "（没有相近名字）";
            lines.push(`· 变量 ${item.name} 找不到定义${hint}`);
        }
        if (result.missingVars.length > 6) lines.push(`· 另有 ${result.missingVars.length - 6} 个变量找不到定义`);
    }
    return lines;
}
