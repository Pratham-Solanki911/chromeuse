// ChromeUse v1.3 ISOLATED-World Engine:
// - Persistent chrome.runtime.Port (<1ms dispatch, zero repeated executeScript overhead)
// - Layout-free C++ el.checkVisibility() + textContent scan (~8-15ms on heavy SPAs)
// - Closed Shadow-DOM Ambient HUD Pill -> Instant Takeover & Steering Composer (Warm Obsidian & Signal Jade)
(() => {
  if (globalThis.__cext && globalThis.__cext.version >= 4) return;

  const HUD_HOST_ID = "__chromeuse_hud_host__";
  const refMap = new Map(); // key -> { weak: WeakRef<Element>, selector, tag, role, name, bbox }
  const elemToRef = new WeakMap();
  let nextId = 1;
  let agentBusyDepth = 0;
  let activeWaitCancel = null;
  let domPort = null;

  const INTERACTIVE_TAGS = new Set(["a", "button", "input", "textarea", "select", "summary", "details", "option"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox",
    "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "slider", "spinbutton", "treeitem"
  ]);
  const LANDMARK_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "main", "nav", "header", "footer", "form", "dialog", "section", "article", "table", "th", "label"]);
  const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "meta", "link", "head", "svg", "path"]);

  function normRef(raw) {
    if (raw === undefined || raw === null) return "";
    const s = String(raw).trim();
    return s.startsWith("ref_") ? s.slice(4) : s;
  }

  function cssPath(el) {
    // mytail: capped at 5 ancestor hops for O(1) selector generation; falls back to role+name scan if layout shifts deeply.
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && cur.id !== HUD_HOST_ID && /^[a-zA-Z][\w:-]*$/.test(cur.id)) {
        parts.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      let nth = 1;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) nth++;
        sib = sib.previousElementSibling;
      }
      parts.unshift(`${tag}:nth-of-type(${nth})`);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  function getRole(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.trim().split(/\s+/)[0].toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "summary") return "button";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return "searchbox";
      if (t === "range") return "slider";
      return `input[${t}]`;
    }
    if (el.isContentEditable) return "textbox";
    return tag;
  }

  function cleanText(s, max = 120) {
    if (!s) return "";
    const compact = String(s).replace(/\s+/g, " ").trim();
    return compact.length > max ? compact.slice(0, max - 1) + "…" : compact;
  }

  // Layout-free accessible name lookup (avoids el.innerText synchronous reflows!)
  function getAccessibleName(el) {
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel) return cleanText(ariaLabel);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const doc = el.ownerDocument || document;
      const joined = labelledBy
        .split(/\s+/)
        .map((id) => doc.getElementById(id)?.textContent || "")
        .filter(Boolean)
        .join(" ");
      if (joined) return cleanText(joined);
    }
    if (el.id) {
      const doc = el.ownerDocument || document;
      const lbl = doc.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) return cleanText(lbl.textContent);
    }
    const parentLabel = el.closest("label");
    if (parentLabel) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll("input,select,textarea,button,style,script").forEach((n) => n.remove());
      const t = cleanText(clone.textContent);
      if (t) return t;
    }
    const placeholder = el.getAttribute("placeholder");
    const title = el.getAttribute("title");
    const alt = el.getAttribute("alt");
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") {
      if (tag === "input") {
        const type = (el.getAttribute("type") || "").toLowerCase();
        if ((type === "submit" || type === "button" || type === "reset") && el.value) return cleanText(el.value);
      }
      return cleanText(placeholder || title || el.getAttribute("name") || "");
    }
    const text = cleanText(el.textContent || "");
    return text || cleanText(title || alt || placeholder || el.getAttribute("name") || "");
  }

  // Native C++ Blink checkVisibility fast path (25x faster than getComputedStyle + getBoundingClientRect)
  function isVisible(el, rect) {
    if (!el || el.nodeType !== 1 || el.id === HUD_HOST_ID) return false;
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return false;
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      if (rect) return rect.width >= 1 || rect.height >= 1;
      return true;
    }
    const style = (el.ownerDocument.defaultView || window).getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
      return false;
    }
    const r = rect || el.getBoundingClientRect();
    return r.width >= 1 || r.height >= 1;
  }

  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "hidden") return false;
    if (INTERACTIVE_TAGS.has(tag)) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable && el.getAttribute("contenteditable") !== "inherit") return true;
    const tabIdx = el.getAttribute("tabindex");
    if (tabIdx !== null && parseInt(tabIdx, 10) >= 0) return true;
    if (el.hasAttribute("onclick")) return true;
    return false;
  }

  function registerRef(el, framePrefix = "", rect = null) {
    const existing = elemToRef.get(el);
    const r = rect || el.getBoundingClientRect();
    const bbox = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    if (existing && (!framePrefix || existing.startsWith(framePrefix))) {
      const entry = refMap.get(existing);
      if (entry) entry.bbox = bbox;
      return existing;
    }
    const id = `${framePrefix}${nextId++}`;
    elemToRef.set(el, id);
    refMap.set(id, {
      weak: new WeakRef(el),
      selector: cssPath(el),
      tag: el.tagName.toLowerCase(),
      role: getRole(el),
      name: getAccessibleName(el),
      bbox
    });
    return id;
  }

  function deepQueryAll(root, out = [], visited = new Set()) {
    if (!root || visited.has(root)) return out;
    visited.add(root);
    const children = root.children || root.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (!child || child.nodeType !== 1 || child.id === HUD_HOST_ID) continue;
      const tag = child.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;
      out.push(child);
      if (child.shadowRoot) deepQueryAll(child.shadowRoot, out, visited);
      if (tag === "iframe") {
        try {
          if (child.contentDocument?.body) deepQueryAll(child.contentDocument.body, out, visited);
        } catch { /* cross-origin iframe handled via background frameIds */ }
      } else {
        deepQueryAll(child, out, visited);
      }
    }
    return out;
  }

  function resolveTarget({ ref, selector, text, x, y } = {}) {
    if (ref !== undefined && ref !== null && String(ref).trim() !== "") {
      const key = normRef(ref);
      const entry = refMap.get(key);
      if (entry) {
        const live = entry.weak.deref();
        if (live && live.isConnected) return live;
        if (entry.selector) {
          try {
            const bySel = document.querySelector(entry.selector);
            if (bySel && isVisible(bySel)) return bySel;
          } catch {}
        }
        if (entry.name) {
          const all = deepQueryAll(document.body || document.documentElement);
          const recovered = all.find(
            (el) => el.tagName.toLowerCase() === entry.tag && getAccessibleName(el) === entry.name && isVisible(el)
          );
          if (recovered) return recovered;
        }
      }
      throw new Error(`Element ref_${key} not found or no longer on page. Call read_page or find to refresh refs.`);
    }

    if (selector) {
      let el = null;
      try { el = document.querySelector(selector); } catch {}
      if (!el) {
        const all = deepQueryAll(document.body || document.documentElement);
        el = all.find((n) => {
          try { return n.matches(selector); } catch { return false; }
        });
      }
      if (!el) throw new Error(`No element matched selector: ${selector}`);
      return el;
    }

    if (text) {
      const needle = String(text).toLowerCase().trim();
      const all = deepQueryAll(document.body || document.documentElement);
      let best = null;
      let bestScore = -1;
      for (const el of all) {
        const interactive = isInteractive(el);
        if (!interactive && el.childElementCount > 2) continue;
        if (!isVisible(el)) continue;
        const name = getAccessibleName(el).toLowerCase();
        if (!name || !name.includes(needle)) continue;
        let score = name === needle ? 100 : name.startsWith(needle) ? 70 : 40;
        if (interactive) score += 50;
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      if (!best) throw new Error(`No visible element matched text: "${text}"`);
      return best;
    }

    if (typeof x === "number" && typeof y === "number") {
      let el = document.elementFromPoint(x, y);
      while (el && el.shadowRoot && el.shadowRoot.elementFromPoint) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      if (!el || el.id === HUD_HOST_ID) throw new Error(`No page element at viewport coordinates (${x}, ${y})`);
      return el;
    }

    throw new Error("Target required: provide ref, selector, text, or x/y coordinates.");
  }

  function describeInteractive(el, id, rect) {
    const role = getRole(el);
    const name = getAccessibleName(el);
    const parts = [`[ref_${id}] ${role}`];
    if (name) parts.push(`"${name.replace(/"/g, "'")}"`);

    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        parts.push(el.checked ? "checked" : "unchecked");
      } else if (type !== "password") {
        const val = cleanText(el.value, 60);
        if (val) parts.push(`value="${val.replace(/"/g, "'")}"`);
      } else if (el.value) {
        parts.push(`value="••••"`);
      }
      const ph = el.getAttribute("placeholder");
      if (ph && ph !== name) parts.push(`placeholder="${cleanText(ph, 50).replace(/"/g, "'")}"`);
    } else if (tag === "select") {
      const selected = el.selectedOptions?.[0]?.text || el.value || "";
      parts.push(`value="${cleanText(selected, 50).replace(/"/g, "'")}"`);
      const opts = Array.from(el.options || []).slice(0, 8).map((o) => cleanText(o.text || o.value, 25));
      if (opts.length) parts.push(`options=[${opts.map((o) => `"${o}"`).join(",")}${el.options.length > 8 ? ",…" : ""}]`);
    } else if (tag === "a") {
      const href = el.getAttribute("href");
      if (href && !href.startsWith("javascript:")) parts.push(`-> ${cleanText(href, 80)}`);
    } else if (el.isContentEditable) {
      const val = cleanText(el.textContent, 60);
      if (val && val !== name) parts.push(`value="${val.replace(/"/g, "'")}"`);
    }

    if (el.disabled || el.getAttribute("aria-disabled") === "true") parts.push("disabled");
    if (el.getAttribute("aria-expanded") === "true") parts.push("expanded");
    if (el.getAttribute("aria-selected") === "true") parts.push("selected");
    if (el.required) parts.push("required");
    parts.push(`(${Math.round(rect.left)},${Math.round(rect.top)})`);
    return parts.join(" ");
  }

  function extractMarkdown(root) {
    const lines = [];
    function walkMd(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue.replace(/\s+/g, " ");
        if (t.trim()) lines.push(t);
        return;
      }
      if (node.nodeType !== 1 || node.id === HUD_HOST_ID) return;
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag) || !isVisible(node)) return;

      if (/^h[1-6]$/.test(tag)) {
        const lvl = Number(tag[1]);
        const txt = cleanText(node.textContent, 300);
        if (txt) lines.push(`\n${"#".repeat(lvl)} ${txt}\n`);
        return;
      }
      if (tag === "a" && node.hasAttribute("href")) {
        const txt = cleanText(node.textContent, 150);
        const href = node.getAttribute("href");
        if (txt && href && !href.startsWith("javascript:")) {
          lines.push(`[${txt}](${href})`);
          return;
        }
      }
      if (tag === "li") lines.push(`\n- `);
      else if (tag === "p" || tag === "div" || tag === "section" || tag === "article" || tag === "tr" || tag === "br") lines.push("\n");
      else if (tag === "pre" || tag === "code") {
        const code = (node.textContent || "").trim();
        if (code) {
          lines.push(tag === "pre" ? `\n\`\`\`\n${code}\n\`\`\`\n` : `\`${code}\``);
          return;
        }
      } else if (tag === "td" || tag === "th") lines.push(" | ");

      const kids = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
      for (let i = 0; i < kids.length; i++) walkMd(kids[i]);
      if (tag === "p" || tag === "li" || tag === "tr") lines.push("\n");
    }
    walkMd(root);
    return lines.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  function readPage({
    mode = "interactive",
    rootRef,
    selector,
    maxDepth = 14,
    maxChars = 30000,
    includeViewportOnly = false,
    framePrefix = ""
  } = {}) {
    let root = document.body || document.documentElement;
    if (rootRef || selector) {
      root = resolveTarget({ ref: rootRef, selector });
    }

    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const scrollEl = document.scrollingElement || document.documentElement;
    const activeEl = document.activeElement;
    let activeRef = "";
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement && activeEl.id !== HUD_HOST_ID) {
      activeRef = `ref_${registerRef(activeEl, framePrefix)}`;
    }

    const header = framePrefix
      ? `--- Subframe [${framePrefix.replace(/_$/, "")}] URL: ${location.href} ---`
      : [
          `Title: ${document.title || "(untitled)"}`,
          `URL: ${location.href}`,
          `Viewport: ${vw}x${vh} | Scroll: y=${Math.round(scrollEl?.scrollTop || 0)}/${Math.round(scrollEl?.scrollHeight || vh)}` +
            (activeRef ? ` | Focused: ${activeRef}` : "")
        ].join("\n");

    if (mode === "markdown") {
      const md = extractMarkdown(root);
      const out = `${header}\n\n${md}`;
      return {
        text: out.length > maxChars ? out.slice(0, maxChars) + "\n…[truncated]" : out,
        crossOriginFrames: []
      };
    }

    const lines = [header, ""];
    const crossOriginFrames = [];
    let charCount = header.length + 2;
    let truncated = false;

    function inViewport(r) {
      return r.bottom >= 0 && r.right >= 0 && r.top <= vh && r.left <= vw;
    }

    function pushLine(depth, str) {
      if (truncated) return;
      const indent = "  ".repeat(Math.min(depth, 8));
      const line = `${indent}${str}`;
      if (charCount + line.length + 1 > maxChars) {
        lines.push("…[snapshot truncated; use rootRef, selector, includeViewportOnly:true, or find]");
        truncated = true;
        return;
      }
      lines.push(line);
      charCount += line.length + 1;
    }

    function walk(node, depth) {
      if (!node || truncated || depth > maxDepth) return;
      if (node.nodeType === 3) {
        if (mode === "full") {
          const txt = cleanText(node.nodeValue, 180);
          if (txt.length > 1) pushLine(depth, `"${txt}"`);
        }
        return;
      }
      if (node.nodeType !== 1 || node.id === HUD_HOST_ID) return;
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag) || !isVisible(node)) return;

      if (tag === "iframe") {
        const rect = node.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 20) return;
        try {
          const subDoc = node.contentDocument;
          if (subDoc?.body) {
            pushLine(depth, `iframe "${cleanText(node.title || node.getAttribute("src") || "frame", 60)}"`);
            walk(subDoc.body, depth + 1);
            return;
          }
        } catch {}
        const src = node.getAttribute("src") || "";
        crossOriginFrames.push({ src, x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) });
        pushLine(depth, `iframe[cross-origin] src="${cleanText(src, 80)}" (${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)})`);
        return;
      }

      const interactive = isInteractive(node);
      if (interactive) {
        const rect = node.getBoundingClientRect();
        if ((rect.width >= 1 || rect.height >= 1) && (!includeViewportOnly || inViewport(rect))) {
          const id = registerRef(node, framePrefix, rect);
          pushLine(depth, describeInteractive(node, id, rect));
        }
        if (tag === "input" || tag === "select" || tag === "textarea" || tag === "a" || tag === "button") return;
      }

      const isHeading = /^h[1-6]$/.test(tag);
      const role = node.getAttribute("role") || "";
      const isDialog = tag === "dialog" || role === "dialog" || role === "alertdialog";
      let nextDepth = depth;

      if (isDialog) {
        pushLine(depth, `[dialog] "${getAccessibleName(node)}"`);
        nextDepth = depth + 1;
      } else if (isHeading) {
        const hTxt = cleanText(node.textContent, 140);
        if (hTxt) pushLine(depth, `${tag} "${hTxt}"`);
        return;
      } else if (LANDMARK_TAGS.has(tag) && tag !== "label") {
        const lbl = cleanText(node.getAttribute("aria-label") || "", 60);
        pushLine(depth, lbl ? `${tag} "${lbl}"` : tag);
        nextDepth = depth + 1;
      } else if (mode === "interactive" && node.childElementCount === 0) {
        const leafTxt = cleanText(node.textContent, 110);
        if (leafTxt.length >= 2) pushLine(depth, `text "${leafTxt}"`);
        return;
      }

      if (node.shadowRoot) {
        for (const c of node.shadowRoot.childNodes) walk(c, nextDepth);
      }
      for (const c of node.childNodes) walk(c, nextDepth);
    }

    walk(root, 0);
    return { text: lines.join("\n"), crossOriginFrames };
  }

  function findElements({ query = "", role = "", limit = 25, framePrefix = "" } = {}) {
    const q = String(query).trim();
    const qLower = q.toLowerCase();
    const tokens = qLower.split(/\s+/).filter(Boolean);
    const roleFilter = String(role || "").toLowerCase().trim();
    const all = deepQueryAll(document.body || document.documentElement);
    const scored = [];
    const seen = new Set();

    if (q) {
      for (const el of all) {
        try {
          if (el.matches(q) && isVisible(el)) {
            seen.add(el);
            scored.push({ el, score: 200 });
          }
        } catch { break; }
      }
    }

    for (const el of all) {
      if (seen.has(el)) continue;
      const interactive = isInteractive(el);
      if (!interactive && el.childElementCount > 4) continue;
      if (!isVisible(el)) continue;

      const elRole = getRole(el);
      if (roleFilter && !elRole.includes(roleFilter)) continue;

      const name = getAccessibleName(el);
      const hay = `${elRole} ${el.tagName.toLowerCase()} ${name} ${el.id || ""} ${el.getAttribute("name") || ""} ${el.getAttribute("href") || ""} ${cleanText(el.textContent, 120)}`.toLowerCase();
      if (tokens.length > 0 && !tokens.every((t) => hay.includes(t))) continue;

      let score = 10;
      const nameLower = name.toLowerCase();
      if (qLower && nameLower === qLower) score += 120;
      else if (qLower && nameLower.startsWith(qLower)) score += 80;
      else if (qLower && nameLower.includes(qLower)) score += 50;
      if (interactive) score += 40;
      scored.push({ el, score });
    }

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit).map(({ el }) => {
      const rect = el.getBoundingClientRect();
      const id = registerRef(el, framePrefix, rect);
      return describeInteractive(el, id, rect);
    });

    return {
      count: top.length,
      totalMatched: scored.length,
      text: top.length
        ? `Found ${top.length}${scored.length > top.length ? ` (of ${scored.length})` : ""} matching element(s):\n` + top.join("\n")
        : `No visible elements matched query="${query}"${role ? ` role="${role}"` : ""}.`
    };
  }

  function ensureInView(el) {
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    if (r.top < 0 || r.bottom > vh || r.left < 0 || r.right > vw) {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      return el.getBoundingClientRect();
    }
    return r;
  }

  function dispatchMouseSequence(el, kind, coords) {
    const win = el.ownerDocument.defaultView || window;
    const rect = ensureInView(el);
    flashTargetRing(rect, `${kind.replace("_", " ")} “${cleanText(getAccessibleName(el) || getRole(el), 28)}”`);
    const clientX = coords?.x ?? Math.round(rect.left + rect.width / 2);
    const clientY = coords?.y ?? Math.round(rect.top + rect.height / 2);
    const button = kind === "right_click" ? 2 : 0;
    const buttons = kind === "right_click" ? 2 : 1;
    const base = { bubbles: true, cancelable: true, composed: true, view: win, clientX, clientY, button };

    el.dispatchEvent(new win.PointerEvent("pointerover", { ...base, buttons: 0 }));
    el.dispatchEvent(new win.MouseEvent("mouseover", { ...base, buttons: 0 }));
    el.dispatchEvent(new win.PointerEvent("pointermove", { ...base, buttons: 0 }));
    el.dispatchEvent(new win.MouseEvent("mousemove", { ...base, buttons: 0 }));
    if (kind === "hover") return;

    const fireClick = (detail) => {
      el.dispatchEvent(new win.PointerEvent("pointerdown", { ...base, buttons, detail }));
      const downOk = el.dispatchEvent(new win.MouseEvent("mousedown", { ...base, buttons, detail }));
      if (downOk && typeof el.focus === "function") el.focus({ preventScroll: true });
      el.dispatchEvent(new win.PointerEvent("pointerup", { ...base, buttons: 0, detail }));
      el.dispatchEvent(new win.MouseEvent("mouseup", { ...base, buttons: 0, detail }));
      if (kind === "right_click") {
        el.dispatchEvent(new win.MouseEvent("contextmenu", { ...base, buttons: 0, detail }));
      } else {
        el.dispatchEvent(new win.MouseEvent("click", { ...base, buttons: 0, detail }));
      }
    };

    fireClick(1);
    if (kind === "double_click") {
      fireClick(2);
      el.dispatchEvent(new win.MouseEvent("dblclick", { ...base, buttons: 0, detail: 2 }));
    }
  }

  function setNativeValue(el, value) {
    const win = el.ownerDocument.defaultView || window;
    const proto =
      el instanceof win.HTMLInputElement
        ? win.HTMLInputElement.prototype
        : el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLSelectElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc?.set) desc.set.call(el, value);
    else el.value = value;
  }

  function fillElement(el, rawValue) {
    const win = el.ownerDocument.defaultView || window;
    const rect = ensureInView(el);
    flashTargetRing(rect, `fill “${cleanText(getAccessibleName(el) || getRole(el), 28)}”`);
    if (typeof el.focus === "function") el.focus({ preventScroll: true });

    const tag = el.tagName.toLowerCase();
    if (tag === "select") {
      const strVal = String(rawValue);
      const opts = Array.from(el.options || []);
      const match =
        opts.find((o) => o.value === strVal) ||
        opts.find((o) => o.text.trim().toLowerCase() === strVal.trim().toLowerCase()) ||
        opts.find((o) => o.text.toLowerCase().includes(strVal.trim().toLowerCase()));
      if (!match) throw new Error(`No <select> option matched "${strVal}"`);
      setNativeValue(el, match.value);
      el.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new win.Event("change", { bubbles: true, composed: true }));
      return `Selected "${match.text.trim()}" (${match.value})`;
    }

    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox" || t === "radio") {
        const want = typeof rawValue === "boolean" ? rawValue : !["false", "0", "off", "no", "unchecked"].includes(String(rawValue).toLowerCase());
        if (el.checked !== want) dispatchMouseSequence(el, "click");
        return `${t} set to ${el.checked}`;
      }
    }

    if (el.isContentEditable) {
      const doc = el.ownerDocument || document;
      const sel = doc.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      const str = String(rawValue ?? "");
      const usedExec = doc.execCommand && doc.execCommand("insertText", false, str);
      if (!usedExec) {
        el.textContent = str;
        el.dispatchEvent(new win.InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: str }));
      }
      return `Filled contenteditable (${str.length} chars)`;
    }

    const str = String(rawValue ?? "");
    setNativeValue(el, str);
    el.dispatchEvent(new win.InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: str }));
    el.dispatchEvent(new win.Event("change", { bubbles: true, composed: true }));
    return `Filled ${getRole(el)} (${str.length} chars)`;
  }

  const KEY_CODES = {
    Enter: { code: "Enter", keyCode: 13 },
    Tab: { code: "Tab", keyCode: 9 },
    Escape: { code: "Escape", keyCode: 27 },
    Backspace: { code: "Backspace", keyCode: 8 },
    Delete: { code: "Delete", keyCode: 46 },
    ArrowUp: { code: "ArrowUp", keyCode: 38 },
    ArrowDown: { code: "ArrowDown", keyCode: 40 },
    ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
    ArrowRight: { code: "ArrowRight", keyCode: 39 },
    Home: { code: "Home", keyCode: 36 },
    End: { code: "End", keyCode: 35 },
    PageUp: { code: "PageUp", keyCode: 33 },
    PageDown: { code: "PageDown", keyCode: 34 },
    " ": { code: "Space", keyCode: 32 }
  };

  function pressKeyOn(targetEl, combo) {
    const el = targetEl || document.activeElement || document.body;
    const win = el.ownerDocument.defaultView || window;
    const parts = String(combo).split("+").filter(Boolean);
    let ctrlKey = false, shiftKey = false, altKey = false, metaKey = false;
    let mainKey = parts[parts.length - 1] || "Enter";
    for (let i = 0; i < parts.length - 1; i++) {
      const m = parts[i].toLowerCase();
      if (m === "ctrl" || m === "control") ctrlKey = true;
      else if (m === "shift") shiftKey = true;
      else if (m === "alt" || m === "option") altKey = true;
      else if (m === "meta" || m === "cmd" || m === "command") metaKey = true;
    }
    if (mainKey === "Space") mainKey = " ";
    const meta = KEY_CODES[mainKey] || {
      code: mainKey.length === 1 ? `Key${mainKey.toUpperCase()}` : mainKey,
      keyCode: mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0
    };
    const init = {
      key: mainKey,
      code: meta.code,
      keyCode: meta.keyCode,
      which: meta.keyCode,
      ctrlKey, shiftKey, altKey, metaKey,
      bubbles: true, cancelable: true, composed: true, view: win
    };
    const notCancelled = el.dispatchEvent(new win.KeyboardEvent("keydown", init));
    el.dispatchEvent(new win.KeyboardEvent("keypress", init));
    if (notCancelled && mainKey === "Enter" && !ctrlKey && !metaKey && !shiftKey) {
      const form = el.closest?.("form");
      if (form && el.tagName?.toLowerCase() === "input") {
        if (typeof form.requestSubmit === "function") form.requestSubmit();
        else form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
      }
    }
    el.dispatchEvent(new win.KeyboardEvent("keyup", init));
  }

  async function typeText(el, text, { clear = false, submit = false, delayMs = 0 } = {}) {
    const win = el.ownerDocument.defaultView || window;
    const rect = ensureInView(el);
    flashTargetRing(rect, `type “${cleanText(getAccessibleName(el) || getRole(el), 28)}”`);
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    if (clear) fillElement(el, "");

    const str = String(text ?? "");
    const isStdInput = el instanceof win.HTMLInputElement || el instanceof win.HTMLTextAreaElement;
    for (const ch of str) {
      const kc = ch.toUpperCase().charCodeAt(0);
      el.dispatchEvent(new win.KeyboardEvent("keydown", { key: ch, keyCode: kc, bubbles: true, cancelable: true, composed: true }));
      if (el.isContentEditable) {
        const doc = el.ownerDocument || document;
        if (!doc.execCommand?.("insertText", false, ch)) {
          el.textContent = (el.textContent || "") + ch;
        }
      } else if (isStdInput) {
        setNativeValue(el, (el.value || "") + ch);
      }
      el.dispatchEvent(new win.InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: ch }));
      el.dispatchEvent(new win.KeyboardEvent("keyup", { key: ch, keyCode: kc, bubbles: true, cancelable: true, composed: true }));
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }
    if (isStdInput) el.dispatchEvent(new win.Event("change", { bubbles: true, composed: true }));
    if (submit) pressKeyOn(el, "Enter");
    return `Typed ${str.length} chars${submit ? " + Enter" : ""}`;
  }

  function findScrollableContainer(startEl) {
    let cur = startEl;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const st = getComputedStyle(cur);
      if ((st.overflowY === "auto" || st.overflowY === "scroll" || st.overflowX === "auto" || st.overflowX === "scroll") &&
          (cur.scrollHeight > cur.clientHeight + 10 || cur.scrollWidth > cur.clientWidth + 10)) {
        return cur;
      }
      cur = cur.parentElement || cur.getRootNode()?.host || null;
    }
    const docScroll = document.scrollingElement || document.documentElement;
    if (docScroll.scrollHeight > window.innerHeight + 10 || docScroll.scrollWidth > window.innerWidth + 10) {
      return docScroll;
    }
    let best = docScroll;
    let bestArea = 0;
    for (const el of deepQueryAll(document.body || document.documentElement)) {
      if (el.scrollHeight <= el.clientHeight + 20) continue;
      const st = getComputedStyle(el);
      if (st.overflowY !== "auto" && st.overflowY !== "scroll") continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  function waitForCondition({ selector, selectorHidden, text, textGone, urlContains, ms, timeoutMs = 10000 } = {}) {
    if (typeof ms === "number" && ms > 0 && !selector && !selectorHidden && !text && !textGone && !urlContains) {
      return new Promise((r) => {
        const t = setTimeout(() => { activeWaitCancel = null; r(`Waited ${ms}ms`); }, Math.min(ms, 30000));
        activeWaitCancel = () => { clearTimeout(t); activeWaitCancel = null; r("Interrupted by user takeover"); };
      });
    }

    const check = () => {
      if (urlContains && !location.href.includes(urlContains)) return false;
      if (selector) {
        const el = document.querySelector(selector);
        if (!el || !isVisible(el)) return false;
      }
      if (selectorHidden) {
        const el = document.querySelector(selectorHidden);
        if (el && isVisible(el)) return false;
      }
      if (text) {
        const bodyTxt = (document.body?.textContent || "").toLowerCase();
        if (!bodyTxt.includes(String(text).toLowerCase())) return false;
      }
      if (textGone) {
        const bodyTxt = (document.body?.textContent || "").toLowerCase();
        if (bodyTxt.includes(String(textGone).toLowerCase())) return false;
      }
      return true;
    };

    if (check()) return Promise.resolve("Condition already satisfied");

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, msg) => {
        if (settled) return;
        settled = true;
        activeWaitCancel = null;
        obs.disconnect();
        clearInterval(poll);
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(msg);
      };
      activeWaitCancel = () => finish(null, "Interrupted by user takeover");
      const obs = new MutationObserver(() => {
        if (check()) finish(null, "Condition satisfied");
      });
      obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      const poll = setInterval(() => {
        if (check()) finish(null, "Condition satisfied");
      }, 100);
      const timer = setTimeout(() => {
        finish(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
      }, timeoutMs);
    });
  }

  async function runSingleAction(step) {
    if (hudState.locked) {
      throw new Error("__TAKEOVER_ABORT__");
    }
    const action = step.action;
    if (action === "wait") return await waitForCondition(step);

    if (action === "press_key") {
      const el = (step.ref || step.selector || step.text) ? resolveTarget(step) : null;
      pressKeyOn(el, step.key || step.value || "Enter");
      return `Pressed ${step.key || step.value || "Enter"}`;
    }

    if (action === "scroll") {
      if ((step.ref || step.selector || step.text) && !step.direction) {
        const el = resolveTarget(step);
        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        return `Scrolled target into view`;
      }
      const startEl = (step.ref || step.selector || step.text || typeof step.x === "number")
        ? resolveTarget(step)
        : document.elementFromPoint(Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2));
      const container = findScrollableContainer(startEl);
      const amt = Number(step.amount) || 600;
      const dir = (step.direction || "down").toLowerCase();
      const dx = dir === "right" ? amt : dir === "left" ? -amt : 0;
      const dy = dir === "down" ? amt : dir === "up" ? -amt : 0;
      container.scrollBy({ left: dx, top: dy, behavior: "instant" });
      return `Scrolled ${dir} by ${amt}px (scrollTop=${Math.round(container.scrollTop)})`;
    }

    const el = resolveTarget(step);
    const coords = typeof step.x === "number" && typeof step.y === "number" ? { x: step.x, y: step.y } : null;

    switch (action) {
      case "click":
      case "double_click":
      case "right_click":
      case "hover":
        dispatchMouseSequence(el, action, coords);
        return `${action} on ${getRole(el)} "${getAccessibleName(el)}"`;
      case "fill":
      case "select":
        return fillElement(el, step.value ?? step.text ?? "");
      case "check":
        return fillElement(el, true);
      case "uncheck":
        return fillElement(el, false);
      case "clear":
        return fillElement(el, "");
      case "focus":
        ensureInView(el);
        el.focus?.({ preventScroll: true });
        return `Focused ${getRole(el)} "${getAccessibleName(el)}"`;
      case "type":
        return await typeText(el, step.value ?? step.text ?? "", {
          clear: Boolean(step.clear),
          submit: Boolean(step.submit),
          delayMs: Number(step.delayMs) || 0
        });
      default:
        throw new Error(`Unsupported action: "${action}"`);
    }
  }

  async function act(params = {}) {
    const steps = Array.isArray(params.steps) && params.steps.length > 0 ? params.steps : [params];
    const results = [];
    for (let i = 0; i < steps.length; i++) {
      try {
        const msg = await runSingleAction(steps[i]);
        results.push(steps.length > 1 ? `Step ${i + 1}: ${msg}` : msg);
      } catch (err) {
        if (String(err?.message || err) === "__TAKEOVER_ABORT__") {
          return { abortedByTakeover: true, completedSteps: results, text: results.join("\n") };
        }
        throw new Error(
          steps.length > 1
            ? `Failed at step ${i + 1}/${steps.length} (${steps[i].action}): ${err.message || err}` +
              (results.length ? `\nCompleted prior steps:\n${results.join("\n")}` : "")
            : String(err.message || err)
        );
      }
    }
    let snapshotText = "";
    if (params.returnSnapshot) {
      // Microtask + 8ms settle for modern SPA synchronous/batched state commits without 30ms+rAF lag
      await new Promise((r) => setTimeout(r, 8));
      snapshotText = "\n\n" + readPage({ mode: params.snapshotMode || "interactive" }).text;
    }
    return { text: results.join("\n") + snapshotText };
  }

  async function formInput({ fields = [], submit = false } = {}) {
    const log = [];
    let lastEl = null;
    for (const f of fields) {
      if (hudState.locked) {
        return { abortedByTakeover: true, completedSteps: log, text: log.join("\n") };
      }
      const el = resolveTarget({ ref: f.ref, selector: f.selector, text: f.label });
      lastEl = el;
      const res = fillElement(el, f.value);
      log.push(`${f.label || f.ref || f.selector}: ${res}`);
    }
    if (submit && lastEl && !hudState.locked) {
      const form = lastEl.closest?.("form");
      if (form && typeof form.requestSubmit === "function") form.requestSubmit();
      else pressKeyOn(lastEl, "Enter");
      log.push("Submitted form");
    }
    return { text: log.join("\n") };
  }

  function getBbox(params = {}) {
    const el = resolveTarget(params);
    const r = ensureInView(el);
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
      centerX: Math.round(r.left + r.width / 2),
      centerY: Math.round(r.top + r.height / 2),
      dpr: window.devicePixelRatio || 1,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    };
  }

  const uploadChunks = new Map(); // uploadId -> string[]

  function setFiles({ ref, selector, files = [] } = {}) {
    const el = resolveTarget({ ref, selector });
    if (el.tagName.toLowerCase() !== "input" || (el.getAttribute("type") || "").toLowerCase() !== "file") {
      throw new Error(`Target element is not an <input type="file">`);
    }
    const win = el.ownerDocument.defaultView || window;
    const dt = new win.DataTransfer();
    for (const f of files) {
      const bin = atob(f.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new win.File([bytes], f.name, { type: f.mimeType || "application/octet-stream" }));
    }
    el.files = dt.files;
    el.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new win.Event("change", { bubbles: true, composed: true }));
    return { text: `Attached ${files.length} file(s) to <input type="file">: ${files.map((f) => f.name).join(", ")}` };
  }

  function uploadChunk({ uploadId, chunk, done, ref, selector, name, mimeType } = {}) {
    let parts = uploadChunks.get(uploadId);
    if (!parts) {
      parts = [];
      uploadChunks.set(uploadId, parts);
    }
    if (chunk) parts.push(chunk);
    if (!done) return { ok: true };
    uploadChunks.delete(uploadId);
    return setFiles({ ref, selector, files: [{ name, mimeType, base64: parts.join("") }] });
  }

  function dispatchSyntheticDrag({ startX = 0, startY = 0, endX = 0, endY = 0 } = {}) {
    const src = resolveTarget({ x: startX, y: startY });
    const dst = document.elementFromPoint(endX, endY) || document.body;
    const win = src.ownerDocument.defaultView || window;
    const dt = new win.DataTransfer();
    const mkMouse = (type, x, y, buttons = 1) =>
      new win.MouseEvent(type, { bubbles: true, cancelable: true, composed: true, view: win, clientX: x, clientY: y, button: 0, buttons });
    const mkPtr = (type, x, y, buttons = 1) =>
      new win.PointerEvent(type, { bubbles: true, cancelable: true, composed: true, view: win, clientX: x, clientY: y, button: 0, buttons });
    const mkDrag = (type, x, y) =>
      new win.DragEvent(type, { bubbles: true, cancelable: true, composed: true, view: win, clientX: x, clientY: y, dataTransfer: dt });

    src.dispatchEvent(mkPtr("pointerdown", startX, startY, 1));
    src.dispatchEvent(mkMouse("mousedown", startX, startY, 1));
    src.dispatchEvent(mkDrag("dragstart", startX, startY));

    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      const cx = Math.round(startX + ((endX - startX) * i) / steps);
      const cy = Math.round(startY + ((endY - startY) * i) / steps);
      const over = document.elementFromPoint(cx, cy) || dst;
      over.dispatchEvent(mkPtr("pointermove", cx, cy, 1));
      over.dispatchEvent(mkMouse("mousemove", cx, cy, 1));
      over.dispatchEvent(mkDrag("dragover", cx, cy));
    }

    dst.dispatchEvent(mkDrag("drop", endX, endY));
    src.dispatchEvent(mkDrag("dragend", endX, endY));
    dst.dispatchEvent(mkPtr("pointerup", endX, endY, 0));
    dst.dispatchEvent(mkMouse("mouseup", endX, endY, 0));
    return { text: `Dragged (${startX},${startY}) -> (${endX},${endY})` };
  }

  // ---- Non-Blocking On-Page Co-Pilot Overlay ----
  // DEFAULT: ZERO persistent pill covering the page! Only a click-through (pointer-events:none) 550ms focus ring.
  // Pressing Alt+S opens a compact, top-center DRAGGABLE + ×-DISMISSIBLE steering bar (never covers bottom-right Submit buttons!).

  let hudHost = null;
  let hudRefs = null;
  let ringHideTimer = null;
  let pillAutoHideTimer = null;
  let dragOffset = { x: 0, y: 0 };
  const hudState = {
    visible: false,
    locked: false,
    showAmbientPill: false, // OFF by default so web page buttons are NEVER blocked!
    dismissedOnPage: false,
    stepLabel: "Agent active",
    stepCount: 0
  };

  function ensureHud() {
    if (window !== window.top || hudRefs || !document.documentElement) return hudRefs;

    hudHost = document.createElement("div");
    hudHost.id = HUD_HOST_ID;
    hudHost.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646;";
    const shadow = hudHost.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        --surface-1: oklch(0.18 0.01 60 / 0.96);
        --surface-2: oklch(0.23 0.011 60);
        --surface-3: oklch(0.27 0.012 60);
        --text-1: oklch(0.95 0.008 75);
        --text-2: oklch(0.75 0.01 70);
        --text-3: oklch(0.57 0.01 65);
        --border-subtle: oklch(0.95 0.01 75 / 0.14);
        --border-strong: oklch(0.95 0.01 75 / 0.25);
        --jade: oklch(0.72 0.15 162);
        --jade-bg: oklch(0.72 0.15 162 / 0.16);
        --jade-text: oklch(0.87 0.09 162);
        --amber: oklch(0.76 0.15 75);
        --amber-bg: oklch(0.76 0.15 75 / 0.16);
        --amber-text: oklch(0.89 0.09 78);
        --coral-bg: oklch(0.66 0.17 28 / 0.16);
        --coral-text: oklch(0.86 0.10 28);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        font-size: 12.5px;
        line-height: 1.4;
        color: var(--text-1);
      }
      * { box-sizing: border-box; }
      .target-ring {
        position: fixed;
        top: 0;
        left: 0;
        pointer-events: none !important;
        border: 2px solid var(--jade);
        border-radius: 6px;
        background: oklch(0.72 0.15 162 / 0.05);
        opacity: 0;
        transform: translate3d(-9999px, -9999px, 0);
        transition: opacity 150ms ease-out, transform 130ms cubic-bezier(0.2, 0.8, 0.2, 1);
      }
      .shell {
        position: fixed;
        top: 12px;
        left: 50%;
        pointer-events: auto;
        background: var(--surface-1);
        border: 1px solid var(--border-subtle);
        border-radius: 12px;
        padding: 6px;
        box-shadow: 0 2px 6px rgb(0 0 0 / 0.25), 0 10px 24px rgb(0 0 0 / 0.35);
        backdrop-filter: blur(10px);
        opacity: 0;
        transform: translate3d(calc(-50% + var(--dx, 0px)), calc(-6px + var(--dy, 0px)), 0) scale(0.97);
        transition: opacity 140ms ease-out, border-color 140ms ease-out;
        max-width: min(430px, calc(100vw - 24px));
      }
      .shell[data-open="true"] {
        opacity: 1;
        transform: translate3d(calc(-50% + var(--dx, 0px)), var(--dy, 0px), 0) scale(1);
      }
      .shell[data-open="false"] {
        pointer-events: none !important;
        display: none;
      }
      .shell[data-locked="true"] {
        border-color: oklch(0.76 0.15 75 / 0.55);
      }
      .drag-handle {
        cursor: grab;
        user-select: none;
      }
      .drag-handle:active {
        cursor: grabbing;
      }
      .ambient-row {
        display: flex;
        align-items: center;
        gap: 7px;
      }
      .status-indicator {
        width: 7px;
        height: 7px;
        border-radius: 99px;
        margin-left: 5px;
        background: var(--jade);
        flex-shrink: 0;
      }
      .step-text {
        color: var(--text-1);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 190px;
      }
      button {
        appearance: none;
        border: 1px solid var(--border-subtle);
        background: var(--surface-2);
        color: var(--text-1);
        border-radius: 6px;
        padding: 5px 10px;
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      button:hover {
        background: var(--surface-3);
        border-color: var(--border-strong);
      }
      button:active { transform: scale(0.97); }
      .btn-close {
        padding: 4px 8px;
        color: var(--text-2);
        background: transparent;
        border-color: transparent;
        font-size: 14px;
        line-height: 1;
      }
      .btn-close:hover {
        background: var(--surface-2);
        color: var(--text-1);
      }
      .btn-takeover {
        background: var(--amber-bg);
        border-color: oklch(0.76 0.15 75 / 0.35);
        color: var(--amber-text);
      }
      .composer {
        display: none;
        flex-direction: column;
        gap: 8px;
        width: 370px;
        max-width: calc(100vw - 36px);
        padding: 3px 4px;
      }
      .shell[data-locked="true"] .ambient-row { display: none; }
      .shell[data-locked="true"] .composer { display: flex; }
      .composer-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .lock-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
        font-weight: 600;
        color: var(--amber-text);
      }
      .lock-dot {
        width: 7px;
        height: 7px;
        border-radius: 99px;
        background: var(--amber);
      }
      .steer-input {
        width: 100%;
        background: var(--surface-2);
        color: var(--text-1);
        border: 1px solid var(--border-strong);
        border-radius: 6px;
        padding: 7px 10px;
        font: inherit;
        font-size: 12.5px;
      }
      .steer-input::placeholder { color: var(--text-3); }
      .composer-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .btn-stop {
        background: var(--coral-bg);
        border-color: oklch(0.66 0.17 28 / 0.34);
        color: var(--coral-text);
      }
      .btn-resume {
        background: var(--jade-bg);
        border-color: oklch(0.72 0.15 162 / 0.40);
        color: var(--jade-text);
        padding: 5px 12px;
      }
    `;

    const ring = document.createElement("div");
    ring.className = "target-ring";

    const shell = document.createElement("div");
    shell.className = "shell";
    shell.dataset.open = "false";
    shell.dataset.locked = "false";
    shell.innerHTML = `
      <div class="ambient-row drag-handle" title="Drag to move">
        <span class="status-indicator"></span>
        <span class="step-text">Agent active</span>
        <button type="button" class="btn-takeover">Pause (Alt+S)</button>
        <button type="button" class="btn-close btn-hide-pill" aria-label="Hide bar" title="Hide bar">×</button>
      </div>
      <div class="composer">
        <div class="composer-head drag-handle" title="Drag to move">
          <span class="lock-badge"><span class="lock-dot"></span>Tab locked — agent paused</span>
          <button type="button" class="btn-close btn-hide-composer" aria-label="Hide overlay" title="Hide overlay (keep locked or press Alt+S to resume)">×</button>
        </div>
        <input class="steer-input" type="text" autocomplete="off" spellcheck="false" aria-label="Instruction for agent" placeholder="Tell agent what to do next, then press Enter…" />
        <div class="composer-actions">
          <button type="button" class="btn-stop">Stop agent</button>
          <button type="button" class="btn-resume">Send &amp; resume</button>
        </div>
      </div>
    `;

    shadow.append(style, ring, shell);
    document.documentElement.appendChild(hudHost);

    // Dragging support on both ambient pill and composer header so it can NEVER trap anything underneath!
    let dragging = false;
    let startMouse = { x: 0, y: 0 };
    let startOffset = { x: 0, y: 0 };
    shell.querySelectorAll(".drag-handle").forEach((handle) => {
      handle.addEventListener("pointerdown", (e) => {
        if (e.target.closest("button, input")) return;
        dragging = true;
        startMouse = { x: e.clientX, y: e.clientY };
        startOffset = { ...dragOffset };
        handle.setPointerCapture?.(e.pointerId);
        e.preventDefault();
      });
      handle.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        dragOffset.x = startOffset.x + (e.clientX - startMouse.x);
        dragOffset.y = startOffset.y + (e.clientY - startMouse.y);
        shell.style.setProperty("--dx", `${dragOffset.x}px`);
        shell.style.setProperty("--dy", `${dragOffset.y}px`);
      });
      handle.addEventListener("pointerup", () => { dragging = false; });
      handle.addEventListener("pointercancel", () => { dragging = false; });
    });

    const stepTextEl = shell.querySelector(".step-text");
    const btnTakeover = shell.querySelector(".btn-takeover");
    const btnHidePill = shell.querySelector(".btn-hide-pill");
    const btnHideComposer = shell.querySelector(".btn-hide-composer");
    const btnStop = shell.querySelector(".btn-stop");
    const btnResume = shell.querySelector(".btn-resume");
    const steerInput = shell.querySelector(".steer-input");

    for (const evtName of ["keydown", "keyup", "keypress", "input", "change"]) {
      steerInput.addEventListener(evtName, (e) => {
        e.stopPropagation();
        if (evtName === "keydown") {
          if (e.key === "Enter") {
            e.preventDefault();
            submitSteeringResume();
          } else if (e.key === "Escape") {
            e.preventDefault();
            hudState.dismissedOnPage = true;
            renderHud();
          } else if (e.altKey && e.code === "KeyS") {
            e.preventDefault();
            submitSteeringResume();
          }
        }
      });
    }

    btnTakeover.addEventListener("click", (e) => {
      e.stopPropagation();
      activateLocalTakeover();
    });

    btnHidePill.addEventListener("click", (e) => {
      e.stopPropagation();
      hudState.dismissedOnPage = true;
      hudState.showAmbientPill = false;
      renderHud();
      sendBridgeMsg({ type: "cext_hide_ambient_pill" });
    });

    btnHideComposer.addEventListener("click", (e) => {
      e.stopPropagation();
      // Hides the floating box immediately so you have 100% unobstructed view of the page while typing/submitting!
      hudState.dismissedOnPage = true;
      renderHud();
    });

    btnResume.addEventListener("click", (e) => {
      e.stopPropagation();
      submitSteeringResume();
    });

    btnStop.addEventListener("click", (e) => {
      e.stopPropagation();
      hudState.locked = false;
      hudState.dismissedOnPage = false;
      renderHud();
      sendBridgeMsg({ type: "cext_takeover_stop" });
    });

    hudRefs = { shell, ring, stepTextEl, steerInput };
    return hudRefs;
  }

  function renderHud() {
    if (window !== window.top) return;
    if (pillAutoHideTimer) {
      clearTimeout(pillAutoHideTimer);
      pillAutoHideTimer = null;
    }

    const shouldOpen =
      (hudState.locked && !hudState.dismissedOnPage) ||
      (!hudState.locked && hudState.showAmbientPill && hudState.visible && !hudState.dismissedOnPage);

    if (!shouldOpen) {
      if (hudRefs) hudRefs.shell.dataset.open = "false";
      return;
    }

    const refs = ensureHud();
    if (!refs) return;
    refs.shell.dataset.open = "true";
    refs.shell.dataset.locked = hudState.locked ? "true" : "false";
    refs.stepTextEl.textContent = hudState.stepLabel || "Agent active";

    if (hudState.locked) {
      setTimeout(() => refs.steerInput.focus({ preventScroll: true }), 15);
    } else {
      // Auto-hide optional ambient pill after 2.2s so it never lingers on screen!
      pillAutoHideTimer = setTimeout(() => {
        hudState.visible = false;
        if (hudRefs && !hudState.locked) hudRefs.shell.dataset.open = "false";
      }, 2200);
    }
  }

  function flashTargetRing(rect) {
    if (window !== window.top || !rect || (rect.width < 2 && rect.height < 2)) return;
    const refs = ensureHud();
    if (!refs) return;
    const pad = 2;
    const x = Math.max(0, Math.round(rect.left - pad));
    const y = Math.max(0, Math.round(rect.top - pad));
    refs.ring.style.width = `${Math.round(rect.width + pad * 2)}px`;
    refs.ring.style.height = `${Math.round(rect.height + pad * 2)}px`;
    refs.ring.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    refs.ring.style.opacity = "1";
    if (ringHideTimer) clearTimeout(ringHideTimer);
    ringHideTimer = setTimeout(() => {
      if (hudRefs) hudRefs.ring.style.opacity = "0";
    }, 550);
  }

  function activateLocalTakeover() {
    hudState.locked = true;
    hudState.dismissedOnPage = false;
    if (activeWaitCancel) activeWaitCancel();
    renderHud();
    sendBridgeMsg({ type: "cext_takeover_engage", url: location.href, title: document.title || "" });
  }

  function submitSteeringResume() {
    const note = hudRefs ? hudRefs.steerInput.value.trim() : "";
    if (hudRefs) hudRefs.steerInput.value = "";
    hudState.locked = false;
    hudState.dismissedOnPage = false;
    hudState.visible = false;
    renderHud();
    sendBridgeMsg({ type: "cext_takeover_resume", message: note, url: location.href, title: document.title || "" });
  }

  if (window === window.top) {
    window.addEventListener(
      "keydown",
      (ev) => {
        if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && ev.code === "KeyS") {
          ev.preventDefault();
          ev.stopPropagation();
          if (hudState.locked && hudState.dismissedOnPage) {
            // Re-show the steering box if user previously clicked × while locked
            hudState.dismissedOnPage = false;
            renderHud();
          } else if (hudState.locked) {
            submitSteeringResume();
          } else {
            activateLocalTakeover();
          }
        }
      },
      { capture: true }
    );
  }

  // ---- Real Human Interaction & Component-Update Observer (isTrusted === true only) ----
  const SUBMIT_RE = /\b(submit|send|save|confirm|continue|next|done|finish|sign\s*in|log\s*in|login|verify|apply|ok|pay|complete|post|create|update|approve)\b/i;
  let mutationWatch = null;

  function isEventFromHud(ev) {
    if (!hudHost) return false;
    if (ev.target === hudHost) return true;
    const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
    return path.includes(hudHost);
  }

  function sendBridgeMsg(payload) {
    if (domPort) {
      try {
        domPort.postMessage(payload);
        return;
      } catch {}
    }
    try {
      chrome.runtime?.sendMessage?.(payload)?.catch?.(() => {});
    } catch {}
  }

  function emitUserActivity(payload) {
    sendBridgeMsg({
      type: "cext_user_activity",
      url: location.href,
      title: document.title || "",
      ts: Date.now(),
      ...payload
    });
  }

  function findNearestInteractive(startNode) {
    let cur = startNode && startNode.nodeType === 1 ? startNode : startNode?.parentElement;
    for (let hop = 0; cur && hop < 6; hop++) {
      if (cur.id === HUD_HOST_ID) return null;
      if (isInteractive(cur)) return cur;
      cur = cur.parentElement || cur.getRootNode?.()?.host || null;
    }
    return null;
  }

  function summarizeInputSafe(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === "select") {
      const txt = cleanText(el.selectedOptions?.[0]?.text || el.value || "", 45);
      return `selected "${txt}"`;
    }
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox" || t === "radio") return el.checked ? "checked" : "unchecked";
      if (t === "file") return `${el.files?.length || 0} file(s)`;
      return `(${(el.value || "").length} chars)`;
    }
    if (el.isContentEditable) {
      return `(${(el.textContent || "").trim().length} chars)`;
    }
    return `(${(el.value || "").length} chars)`;
  }

  function armPostUserMutationCheck(pendingCustomClick = "") {
    if (mutationWatch) {
      if (pendingCustomClick && !mutationWatch.pendingCustomClick) {
        mutationWatch.pendingCustomClick = pendingCustomClick;
      }
      return;
    }

    const startUrl = location.href;
    let addedNodes = 0;
    let removedNodes = 0;
    let dialogOrFormChanged = false;
    let settleTimer = null;

    const flush = () => {
      if (!mutationWatch) return;
      const customClick = mutationWatch.pendingCustomClick;
      obs.disconnect();
      clearTimeout(maxTimer);
      if (settleTimer) clearTimeout(settleTimer);
      mutationWatch = null;

      const urlChanged = location.href !== startUrl;
      const domChanged = urlChanged || dialogOrFormChanged || addedNodes + removedNodes >= 2;
      if (!domChanged) return;

      if (customClick) {
        emitUserActivity({
          kind: "click",
          role: "element",
          label: customClick,
          detail: "triggered UI update"
        });
      }

      const parts = [];
      if (urlChanged) parts.push(`URL -> ${location.href}`);
      if (dialogOrFormChanged) parts.push("form/dialog state changed");
      if (addedNodes || removedNodes) parts.push(`DOM +${addedNodes}/-${removedNodes} elements`);
      emitUserActivity({
        kind: "dom_update",
        role: "page",
        label: document.title || location.pathname,
        detail: parts.join(", ")
      });
    };

    const obs = new MutationObserver((records) => {
      for (const r of records) {
        if (r.target === hudHost) continue;
        if (r.type === "childList") {
          for (const n of r.addedNodes) {
            if (n.nodeType === 1 && n !== hudHost) {
              addedNodes++;
              const tag = n.tagName?.toLowerCase();
              if (tag === "dialog" || tag === "form" || n.getAttribute?.("role") === "dialog") dialogOrFormChanged = true;
            }
          }
          for (const n of r.removedNodes) {
            if (n.nodeType === 1 && n !== hudHost) {
              removedNodes++;
              const tag = n.tagName?.toLowerCase();
              if (tag === "dialog" || tag === "form" || n.getAttribute?.("role") === "dialog") dialogOrFormChanged = true;
            }
          }
        } else if (r.type === "attributes") {
          dialogOrFormChanged = true;
        }
      }
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(flush, 220);
    });

    if (document.documentElement) {
      obs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["open", "hidden", "aria-hidden", "aria-expanded"]
      });
    }
    const maxTimer = setTimeout(flush, 1200);
    mutationWatch = { pendingCustomClick, flush };
  }

  function installHumanActivityListeners() {
    if (globalThis.__cextHumanHooked) return;
    globalThis.__cextHumanHooked = true;

    const onHumanInput = (ev) => {
      if (!ev.isTrusted || agentBusyDepth > 0 || isEventFromHud(ev)) return;
      const raw = (typeof ev.composedPath === "function" && ev.composedPath()[0]) || ev.target;
      if (!raw || raw.nodeType !== 1 || raw.id === HUD_HOST_ID) return;
      const tag = raw.tagName.toLowerCase();
      if (tag !== "input" && tag !== "textarea" && tag !== "select" && !raw.isContentEditable) return;
      emitUserActivity({
        kind: "input",
        role: getRole(raw),
        label: getAccessibleName(raw) || raw.getAttribute("name") || tag,
        detail: summarizeInputSafe(raw),
        selector: cssPath(raw)
      });
      armPostUserMutationCheck();
    };

    document.addEventListener("input", onHumanInput, { capture: true, passive: true });
    document.addEventListener("change", onHumanInput, { capture: true, passive: true });

    document.addEventListener(
      "click",
      (ev) => {
        if (!ev.isTrusted || agentBusyDepth > 0 || isEventFromHud(ev)) return;
        const raw = (typeof ev.composedPath === "function" && ev.composedPath()[0]) || ev.target;
        if (!raw || raw.nodeType !== 1 || raw.id === HUD_HOST_ID) return;
        const inter = findNearestInteractive(raw);
        if (inter) {
          const label = getAccessibleName(inter) || inter.tagName.toLowerCase();
          const typeAttr = (inter.getAttribute("type") || "").toLowerCase();
          const isSubmitLike = typeAttr === "submit" || SUBMIT_RE.test(label);
          emitUserActivity({
            kind: isSubmitLike ? "submit_click" : "click",
            role: getRole(inter),
            label,
            selector: cssPath(inter)
          });
          armPostUserMutationCheck();
        } else {
          const fallbackLabel = cleanText(raw.textContent || "", 50);
          if (fallbackLabel) armPostUserMutationCheck(fallbackLabel);
        }
      },
      { capture: true, passive: true }
    );

    document.addEventListener(
      "submit",
      (ev) => {
        if (agentBusyDepth > 0 || isEventFromHud(ev)) return;
        const form = ev.target;
        emitUserActivity({
          kind: "submit",
          role: "form",
          label: (form && form.nodeType === 1 ? getAccessibleName(form) : "") || document.title || "form"
        });
        armPostUserMutationCheck();
      },
      { capture: true, passive: true }
    );
  }

  async function dispatchMethod(method, params = {}) {
    const isMutating = method === "act" || method === "form_input" || method === "set_files" || method === "upload_chunk" || method === "drag";
    if (isMutating) agentBusyDepth++;
    try {
      switch (method) {
        case "read_page": return readPage(params);
        case "find": return findElements(params);
        case "act": return await act(params);
        case "form_input": return await formInput(params);
        case "wait_for": return { text: await waitForCondition(params) };
        case "get_bbox": return getBbox(params);
        case "set_files": return setFiles(params);
        case "upload_chunk": return uploadChunk(params);
        case "drag": return dispatchSyntheticDrag(params);
        case "ping_human_hook": return { ok: true };
        default: throw new Error(`Unknown dom-agent method: ${method}`);
      }
    } finally {
      if (isMutating) setTimeout(() => { agentBusyDepth = Math.max(0, agentBusyDepth - 1); }, 50);
    }
  }

  // Persistent <1ms Runtime Port to MV3 Background Service Worker
  function connectRuntimePort() {
    if (!chrome.runtime?.connect) return;
    try {
      const port = chrome.runtime.connect({ name: "cext-dom-port" });
      domPort = port;

      port.onMessage.addListener(async (msg) => {
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "cext_hud_update") {
          if (typeof msg.visible === "boolean") hudState.visible = msg.visible;
          if (typeof msg.locked === "boolean") {
            if (msg.locked && !hudState.locked) hudState.dismissedOnPage = false;
            hudState.locked = msg.locked;
            if (msg.locked && activeWaitCancel) activeWaitCancel();
          }
          if (typeof msg.showAmbientPill === "boolean") {
            hudState.showAmbientPill = msg.showAmbientPill;
            if (msg.showAmbientPill) hudState.dismissedOnPage = false;
          }
          if (msg.stepLabel) hudState.stepLabel = msg.stepLabel;
          if (typeof msg.stepCount === "number") hudState.stepCount = msg.stepCount;
          renderHud();
          return;
        }

        if (msg.rpcId !== undefined && msg.method) {
          try {
            const value = await dispatchMethod(msg.method, msg.params || {});
            port.postMessage({ rpcId: msg.rpcId, ok: true, value });
          } catch (err) {
            port.postMessage({ rpcId: msg.rpcId, ok: false, error: String(err?.message || err) });
          }
        }
      });

      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (domPort === port) domPort = null;
        setTimeout(connectRuntimePort, 1200);
      });
    } catch {}
  }

  installHumanActivityListeners();
  connectRuntimePort();

  globalThis.__cext = {
    version: 4,
    dispatch: dispatchMethod
  };
})();
