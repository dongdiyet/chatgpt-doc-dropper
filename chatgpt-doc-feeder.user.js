// ==UserScript==
// @name         ChatGPT 长文档分段投喂助手
// @namespace    http://tampermonkey.net/
// @version      2.4
// @description  WP8 白色主题面板。拖入本地文档自动切段，按约定规则发给 ChatGPT。支持自动连发/单步发送、指定段号补发(进度不回退)、每段字数与等待秒数可调且实时生效、开始/停止合并、断点续传；末段发完不等。
// @author       WorkBuddy
// @match        https://chatgpt.com/*
// @match        https://www.chatgpt.com/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ==================== 配置区 ==================== */
  const CFG = {
    maxCharsPerChunk: 5000,     // 每段最大字符数（免费版单次输入上限约6000-8000，留余量）
    minCharsPerChunk: 1200,     // 尽量别切出太短的段
    breakAtSentence: true,      // 优先在句子末尾/换行处切断
    delayAfterSendMs: 1000,     // 发送后等待多久开始检测回复
    waitReplyTimeoutMs: 300000, // 单条回复最长等待（5分钟）
    forceProceedMs: 25000,      // 中间段无条件兜底（可在面板调整）
  };

  // 你的约定规则文案
  const PACT = {
    intro: (n) => `我分 ${n} 段发给你，请全部读完并记住，暂时不要回答。等我发完最后一段并说"以上全部"后，再统一回答我最后的问题。`,
    hold: '先别回复（如需回应，只回复"收到"两个字）',
    end: '以上全部。',
    defaultQ: '请总结全部文档的核心结论，并指出下一步最该做的事。',
  };

  /* ==================== 全局状态 ==================== */
  let abortFlag = false;   // 点"停止"立刻中断
  let running = false;     // 是否正在自动连发
  // 单步/自动共用的发送状态：all=全部段, idx=下一段索引(0-based), ready=是否已就绪
  let feedState = { all: null, idx: 0, question: '', names: [], ready: false };

  /* ==================== 工具函数 ==================== */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (msg, type = 'info') => {
    const el = document.getElementById('cdf-log');
    if (!el) return;
    const colors = { info: '#4a90d9', ok: '#2e7d32', err: '#c62828', warn: '#ef6c00' };
    const line = document.createElement('div');
    line.style.cssText = `color:${colors[type] || colors.info};margin:2px 0;font-size:12px;word-break:break-all;`;
    line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  };

  /* ==================== 断点进度存储 ==================== */
  const PROG_KEY = 'cdf_progress';
  function saveProgress(p) {
    try {
      localStorage.setItem(PROG_KEY, JSON.stringify({ ...p, ts: Date.now() }));
    } catch (e) {
      log('进度保存失败（本地存储可能已满）：' + e.message, 'warn');
    }
  }
  function loadProgress() {
    try {
      const p = JSON.parse(localStorage.getItem(PROG_KEY) || 'null');
      return p && p.v === 1 && Array.isArray(p.chunks) ? p : null;
    } catch (e) { return null; }
  }
  function clearProgress() {
    try { localStorage.removeItem(PROG_KEY); } catch (e) {}
  }

  /* ==================== DOM 选择器（多套 fallback，防改版） ==================== */
  // ChatGPT 会把"停止生成"按钮保留在 DOM 但隐藏，必须过滤不可见元素
  const isVisible = (el) => {
    if (!el) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    const r = el.getClientRects();
    return r.length > 0 && (r[0].width > 0 || r[0].height > 0);
  };
  const firstVisible = (arr) => arr.find(isVisible) || null;

  const sel = {
    input: () => {
      const cand = [
        () => document.querySelector('#prompt-textarea'),
        () => document.querySelector('textarea[data-id="root"]'),
        () => document.querySelector('div[contenteditable="true"][id*="prompt"]'),
        () => firstVisible([...document.querySelectorAll('[contenteditable="true"]')].filter((el) => {
          const t = (el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').toLowerCase();
          return /ask|message|消息|输入|prompt|问/.test(t);
        })),
        () => [...document.querySelectorAll('[contenteditable="true"], textarea')].filter(isVisible).pop(),
      ];
      for (const f of cand) { const el = f(); if (isVisible(el)) return el; }
      return null;
    },
    sendBtn: () => {
      const cand = [
        () => document.querySelector('button[data-testid="send-button"]'),
        () => document.querySelector('button[data-testid*="send"]'),
        () => document.querySelector('button[aria-label="Send prompt"]'),
        () => [...document.querySelectorAll('button')].find((b) => {
          const s = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '');
          return /send|发送|submit/i.test(s) && !b.disabled;
        }),
      ];
      for (const f of cand) { const el = f(); if (isVisible(el) && !el.disabled) return el; }
      return null;
    },
    stopBtn: () => {
      const cand = [
        () => document.querySelector('button[data-testid="stop-button"]'),
        () => [...document.querySelectorAll('button')].find((b) =>
          /stop|停止|stop generating|停止生成/i.test(b.getAttribute('aria-label') || '')
        ),
      ];
      for (const f of cand) { const el = f(); if (isVisible(el)) return el; }
      return null;
    },
    assistantMsgs: () => {
      let list = [...document.querySelectorAll('[data-message-author-role="assistant"]')];
      if (!list.length) {
        list = [...document.querySelectorAll('[data-message-author-role]')]
          .filter((el) => el.getAttribute('data-message-author-role') === 'assistant');
      }
      if (!list.length) {
        list = [...document.querySelectorAll('[data-testid*="conversation-turn"], [class*="agent-turn"]')]
          .filter((el) => /assistant/i.test(String(el.className || '')));
      }
      return list.filter(isVisible);
    },
  };

  /* ==================== 输入 / 发送 / 等待 ==================== */
  function fillInput(text) {
    const input = sel.input();
    if (!input) throw new Error('找不到输入框，ChatGPT 可能改版了');
    input.focus();
    if (input.tagName === 'TEXTAREA') {
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, text);
    }
  }

  function pressSend() {
    const input = sel.input();
    const btn = sel.sendBtn();
    if (btn) { btn.click(); return; }
    const alt =
      document.querySelector('[data-testid="send-button"]') ||
      [...document.querySelectorAll('button,div[role="button"]')].find((b) => {
        const s = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '');
        return /send|发送/i.test(s);
      });
    if (alt) { alt.click(); return; }
    if (input) {
      input.focus();
      const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, keyCode: 13 });
      input.dispatchEvent(ev);
      return;
    }
    throw new Error('找不到发送按钮，且无法模拟回车');
  }

  async function pushMessage(text) {
    fillInput(text);
    await sleep(400);
    pressSend();
  }

  // 检测页面上是否出现了致命错误提示
  // 注意："ChatGPT 可能会出错。请检查重要信息。"是页面常驻免责声明，绝不能当成错误
  function detectFatal() {
    const body = document.body.innerText || '';
    if (/上下文窗口已达上限|上下文长度.*(上限|限制)|context window.*(limit|full|exceed)|消息已达上限/i.test(body)) {
      return 'CONTEXT_FULL';
    }
    if (/something went wrong|出现错误，请重试|message.*couldn't be sent|无法发送消息|发送失败|请重试/i.test(body)) {
      return 'CHAT_ERROR';
    }
    return null;
  }

  async function waitReply(prevCount, prevText, forceAfterMs) {
    const start = Date.now();
    // 若调用方传了固定值则用固定值；否则每轮动态读 CFG.forceProceedMs → 面板调整实时生效
    const dynamic = typeof forceAfterMs !== 'number';
    let stableTicks = 0;
    let lastText = '';
    let sawNew = false;
    while (Date.now() - start < CFG.waitReplyTimeoutMs) {
      if (abortFlag) throw new Error('__ABORTED__');

      const fatal = detectFatal();
      if (fatal === 'CONTEXT_FULL') throw new Error('__CONTEXT_FULL__');
      if (fatal === 'CHAT_ERROR' && sel.assistantMsgs().length > prevCount) {
        throw new Error('__CHAT_ERROR__');
      }

      const stop = sel.stopBtn();
      const msgs = sel.assistantMsgs();
      const cur = msgs.length ? msgs[msgs.length - 1].innerText : '';
      const grew = msgs.length > prevCount;
      const changed = !!cur && cur !== prevText;
      if (grew || changed) sawNew = true;

      if (sawNew && cur) {
        if (cur === lastText) stableTicks++;
        else { stableTicks = 0; lastText = cur; }
        if ((!stop && stableTicks >= 3) || stableTicks >= 8) {
          log(`  回复已就绪（${cur.length} 字），继续`, 'info');
          await sleep(200);
          return;
        }
      }

      // 无条件兜底：不管识别成不成功，到点就放行（上限每轮动态读取，实时生效）
      const limit = dynamic ? CFG.forceProceedMs : forceAfterMs;
      if (Date.now() - start > limit) {
        log(`  等待已达上限（${Math.round(limit / 1000)}秒），继续`, 'warn');
        await sleep(200);
        return;
      }
      await sleep(600);
    }
    throw new Error('等待回应超时（5 分钟），可能生成失败或页面改版');
  }

  async function sendAndWait(text, label, forceAfterMs) {
    const beforeMsgs = sel.assistantMsgs();
    const beforeCount = beforeMsgs.length;
    const beforeText = beforeMsgs.length ? beforeMsgs[beforeMsgs.length - 1].innerText : '';
    await pushMessage(text);
    log(`已发送${label}，等待回应…`, 'info');
    await sleep(CFG.delayAfterSendMs);
    return waitReply(beforeCount, beforeText, forceAfterMs);
  }

  // 发一段。返回 true 表示这是末段（调用方据此结束、不等回复）
  async function sendOneChunk(all, i, question) {
    const N = all.length;
    const c = all[i];
    const head = `【第 ${i + 1}/${N} 段｜来源：${c.doc}】\n`;
    let msg;
    if (i === 0) {
      msg = `${PACT.intro(N)}\n\n${head}${c.text}\n\n${PACT.hold}`;
    } else if (i < N - 1) {
      msg = `${head}${c.text}\n\n${PACT.hold}`;
    } else {
      msg = `${head}${c.text}\n\n${PACT.end}\n${question || PACT.defaultQ}`;
    }
    const isLast = i === N - 1;
    if (isLast) {
      // 末段：发完就结束，不等待
      await pushMessage(msg);
      log(`已发送第 ${i + 1}/${N} 段（末段），不再等待`, 'ok');
      return true;
    }
    await sendAndWait(msg, `第 ${i + 1}/${N} 段`); // 不传固定值：等待上限每轮动态读取，面板 ± 实时生效
    return false;
  }

  function handleErr(e) {
    const m = e.message || '';
    if (m === '__ABORTED__') {
      log('已手动停止', 'warn');
    } else if (m === '__CONTEXT_FULL__') {
      log('上下文窗口已满，脚本已暂停', 'err');
      log('进度已保留：可新建对话后点"下一段"继续', 'warn');
    } else if (m === '__CHAT_ERROR__') {
      log('ChatGPT 报错，脚本已暂停', 'err');
      log('进度已保留：稍后点"下一段"继续', 'warn');
    } else {
      log('出错：' + m, 'err');
      log('进度已保留，可点"下一段"继续', 'warn');
    }
    console.error('[CDF]', e);
  }

  /* ==================== 文件读取 & 切段 ==================== */
  function readFiles(fileList) {
    return Promise.all(
      [...fileList].map((f) => new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve({ name: f.name, text: r.result });
        r.onerror = () => reject(new Error('读取失败: ' + f.name));
        r.readAsText(f, 'UTF-8');
      }))
    );
  }

  function lastSentenceBreak(text, from, limit) {
    const re = /[。！？；!?](?=\s|$)|[。！？；]/g;
    let last = -1, m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > limit) break;
      if (m.index >= from) last = m.index + m[0].length;
    }
    const nl = text.lastIndexOf('\n', limit);
    if (nl >= from && nl + 1 > last) last = nl + 1;
    return last;
  }

  function smartSplit(text, maxChars, minChars) {
    const chunks = [];
    let pos = 0;
    const total = text.length;
    while (pos < total) {
      if (total - pos <= maxChars) {
        chunks.push(text.slice(pos));
        break;
      }
      let hardEnd = pos + maxChars;
      let cut = hardEnd;
      if (CFG.breakAtSentence) {
        const sb = lastSentenceBreak(text, pos + minChars, hardEnd);
        if (sb > pos + minChars) cut = sb;
      }
      chunks.push(text.slice(pos, cut).trim());
      pos = cut;
    }
    if (chunks.length > 1 && chunks[chunks.length - 1].length < minChars) {
      chunks[chunks.length - 2] += '\n' + chunks.pop();
    }
    return chunks.filter((c) => c.length > 0);
  }

  async function buildChunks(docFiles) {
    const docs = await readFiles(docFiles);
    const all = [];
    for (const d of docs) {
      const parts = smartSplit(d.text, CFG.maxCharsPerChunk, CFG.minCharsPerChunk);
      parts.forEach((p, i) => all.push({ doc: d.name, idx: i + 1, total: parts.length, text: p }));
    }
    return { docs, all };
  }

  /* ==================== UI 面板 ==================== */
  function buildUI() {
    const panel = document.createElement('div');
    panel.id = 'cdf-panel';
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('cdf_pos') || 'null'); } catch (e) {}
    const initLeft = saved && typeof saved.left === 'number' ? saved.left : null;
    const initTop = saved && typeof saved.top === 'number' ? saved.top : 72;
    panel.style.cssText = `
      position:fixed;${initLeft !== null ? `left:${initLeft}px;` : 'right:20px;'}top:${initTop}px;width:322px;z-index:999999;
      background:#fff;border:1px solid #bdbdbd;
      box-shadow:0 6px 24px rgba(0,0,0,.18);font-family:"Segoe WP Light","Segoe WP","Segoe UI Light","Microsoft YaHei",system-ui,sans-serif;
      font-size:13px;color:#222;overflow:hidden;
    `;
    panel.innerHTML = `
      <style>
        .cdf-info{position:relative;display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:50%;background:#1BA1E2;color:#fff;font:italic 11px Georgia,serif;cursor:help;flex:none}
        .cdf-info .cdf-tip{display:none;position:absolute;left:0;bottom:calc(100% + 8px);width:236px;background:#333;color:#fff;font:300 11px/1.65 system-ui,sans-serif;padding:9px 11px;z-index:20;box-shadow:0 3px 12px rgba(0,0,0,.25)}
        .cdf-info .cdf-tip::after{content:'';position:absolute;top:100%;left:11px;border:5px solid transparent;border-top-color:#333}
        .cdf-info:hover .cdf-tip{display:block}
        #cdf-toggle:hover{background:rgba(255,255,255,.22)}
        #cdf-arrow{display:block;transition:transform .18s}
      </style>
      <div id="cdf-head" style="height:46px;background:#1BA1E2;color:#fff;cursor:move;display:flex;justify-content:space-between;align-items:center;padding:0 14px;user-select:none;" title="按住拖动面板">
        <span style="font-size:17px;font-weight:300;letter-spacing:.3px;">文档分段投喂助手</span>
        <span id="cdf-toggle" title="折叠 / 展开" style="cursor:pointer;width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center;border-radius:2px;">
          <svg id="cdf-arrow" width="15" height="15" viewBox="0 0 16 16" style="display:block;"><path d="M2.5 5.5 L8 11 L13.5 5.5" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </span>
      </div>
      <div id="cdf-body" style="padding:13px 14px;">
        <div style="display:flex;gap:7px;margin-bottom:12px;">
          <div style="flex:1;background:#f4f4f4;border-left:3px solid #1BA1E2;padding:7px 10px;">
            <div style="font-size:10px;color:#888;letter-spacing:1px;">当前段</div>
            <div id="cdf-curseg" style="font-size:20px;font-weight:300;color:#222;margin-top:1px;">—</div>
          </div>
          <div style="flex:1;background:#f4f4f4;border-left:3px solid #0050EF;padding:7px 10px;">
            <div style="font-size:10px;color:#888;letter-spacing:1px;">已切分</div>
            <div id="cdf-segtotal" style="font-size:20px;font-weight:300;color:#222;margin-top:1px;">—</div>
          </div>
        </div>
        <div id="cdf-drop" style="border:2px dashed #1BA1E2;background:#f3fafe;padding:14px;text-align:center;cursor:pointer;margin-bottom:12px;">
          <div style="font-size:14px;color:#1BA1E2;">拖入文档 或 点击选择</div>
          <div style="font-size:10px;color:#888;margin-top:4px;">新导入会替换旧文件</div>
        </div>
        <input type="file" id="cdf-file" multiple accept=".md,.txt,.markdown" style="display:none;">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
          <span style="display:inline-flex;align-items:center;gap:6px;">
            <span style="font-size:12px;color:#333;">每段字数</span>
            <span class="cdf-info">i<span class="cdf-tip">免费版单次输入上限约 6000–8000 字（27K tokens，约 12 页）。默认每段 5000 字已留余量；调太大可能超出单次上限，导致该段发送失败。</span></span>
            <input id="cdf-chars" type="number" min="500" max="20000" step="500" value="5000" title="每段最大字符数，改动后重新导入文件生效" style="width:62px;height:24px;box-sizing:border-box;border:1px solid #d4d4d4;border-bottom:2px solid #1BA1E2;background:#fff;color:#222;text-align:center;font-family:inherit;font-size:12px;">
          </span>
          <span id="cdf-sentrow" style="display:inline-flex;align-items:center;gap:9px;cursor:pointer;">
            <span id="cdf-cbx" style="width:16px;height:16px;background:#1BA1E2;color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:12px;line-height:1;flex:none;">✓</span>
            <span style="font-size:12px;color:#333;">在句子末尾切断</span>
            <input type="checkbox" id="cdf-sentence" checked style="display:none;">
          </span>
        </div>
        <textarea id="cdf-question" placeholder="最终问题（留空则自动总结）" style="width:100%;height:42px;box-sizing:border-box;padding:0 8px;margin-bottom:12px;border:none;border-bottom:2px solid #1BA1E2;background:#fff;color:#222;font-family:inherit;font-size:12px;resize:none;display:block;line-height:42px;"></textarea>
        <div style="display:grid;grid-template-columns:1fr 1.3fr 1fr;gap:6px;margin-bottom:8px;">
          <button id="cdf-fix" title="输入段号补发，进度不回退" style="background:#F0A30A;color:#fff;border:none;padding:10px 3px;font-family:inherit;font-size:12px;cursor:pointer;">⟲ 补发</button>
          <button id="cdf-start" title="开始连发；运行中点此停止" style="background:#1BA1E2;color:#fff;border:none;padding:10px 3px;font-family:inherit;font-size:12px;cursor:pointer;">▶ 开始投喂</button>
          <button id="cdf-next" style="background:#00ABA9;color:#fff;border:none;padding:10px 3px;font-family:inherit;font-size:12px;cursor:pointer;">→ 下一段</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0;margin-top:8px;">
          <span style="font-size:12px;color:#333;">每段等待上限</span>
          <span style="display:inline-flex;align-items:center;white-space:nowrap;">
            <button id="cdf-wminus" title="减 1 秒" style="width:24px;height:24px;border:1px solid #d4d4d4;background:#f4f4f4;color:#333;cursor:pointer;font-size:15px;line-height:1;">−</button>
            <span id="cdf-wait" style="width:36px;height:24px;border-top:1px solid #d4d4d4;border-bottom:1px solid #d4d4d4;display:inline-flex;align-items:center;justify-content:center;font-size:14px;color:#222;">25</span>
            <button id="cdf-wplus" title="加 1 秒" style="width:24px;height:24px;border:1px solid #d4d4d4;background:#f4f4f4;color:#333;cursor:pointer;font-size:15px;line-height:1;">+</button>
            <span style="font-size:11px;color:#888;margin-left:6px;">秒</span>
          </span>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;margin:12px 0 5px;">
          <span style="font-size:10px;color:#888;letter-spacing:1px;">文件与日志</span>
          <button id="cdf-reset" title="清空文件和进度" style="border:1px solid #d4d4d4;background:#fff;color:#666;font-size:10px;padding:2px 9px;cursor:pointer;">清空</button>
        </div>
        <div style="max-height:158px;overflow-y:auto;background:#fafafa;border:1px solid #eee;padding:9px 10px;">
          <div id="cdf-files" style="margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid #e4e4e4;font-size:12px;color:#222;line-height:1.6;"></div>
          <div id="cdf-log" style="font-family:Consolas,monospace;font-size:10px;line-height:1.7;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    // 段状态磁贴：当前段 X/N + 已切分 N 段（实时显示）
    // idx < 0 表示尚未开始，只在总数后显示 "— / N 段"
    const updateSegBar = (idx, total) => {
      const c = document.getElementById('cdf-curseg');
      const t = document.getElementById('cdf-segtotal');
      if (c) c.textContent = !total ? '—' : (idx >= 0 ? ('第 ' + Math.min(idx + 1, total) + ' / ' + total + ' 段') : ('— / ' + total + ' 段'));
      if (t) t.textContent = total ? (total + ' 段') : '—';
    };

    // 已读文件文本缓存：调字数/切句子时据此实时重算段数，不必重读磁盘
    let docsCache = [];
    const recountSegments = () => {
      if (!docsCache.length) { updateSegBar(-1, 0); return 0; }
      let total = 0;
      for (const d of docsCache) {
        total += smartSplit(d.text, CFG.maxCharsPerChunk, CFG.minCharsPerChunk).length;
      }
      const idx = (feedState.ready && feedState.all) ? feedState.idx : -1;
      updateSegBar(idx, total);
      return total;
    };

    let fileList = [];
    const drop = document.getElementById('cdf-drop');
    const fileInput = document.getElementById('cdf-file');
    const filesLabel = document.getElementById('cdf-files');
    const COLORS = ['#0050EF', '#00ABA9', '#F0A30A', '#E51400', '#60A917'];

    const renderFiles = () => {
      filesLabel.innerHTML = fileList.length
        ? '已选 ' + fileList.length + ' 个：' + fileList.map((f, i) =>
            `<div style="display:flex;align-items:center;gap:8px;padding:3px 0;">
               <span style="width:8px;height:8px;background:${COLORS[i % COLORS.length]};flex:none;"></span>
               <span>${f.name}</span></div>`
          ).join('')
        : '';
    };

    // 导入 = 替换旧列表（不是累加），同时读取文本缓存用于实时段数
    const updateFiles = (list) => {
      fileList = [...list];
      feedState.ready = false; // 换文件后旧缓存失效
      renderFiles();
      log(`已选择 ${fileList.length} 个文件（已替换之前的选择）`, 'ok');
      readFiles(fileList).then((docs) => {
        docsCache = docs;
        const n = recountSegments();
        log(`按当前设置约切成 ${n} 段`, 'info');
      }).catch(() => {});
    };
    drop.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => { updateFiles(e.target.files); e.target.value = ''; });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.style.background = '#e8f8f3'; });
    drop.addEventListener('dragleave', () => { drop.style.background = ''; });
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.style.background = '';
      updateFiles(e.dataTransfer.files);
    });

    // 读取面板上的等待秒数（± 步进，显示的是文本节点）
    const readWait = () => {
      const w = parseInt(document.getElementById('cdf-wait').textContent, 10);
      CFG.forceProceedMs = (w > 0 ? w : 25) * 1000;
    };
    const stepWait = (delta) => {
      const el = document.getElementById('cdf-wait');
      let w = parseInt(el.textContent, 10);
      if (isNaN(w)) w = 25;
      w = Math.max(3, Math.min(300, w + delta));
      el.textContent = w;
      readWait();
    };
    // 每段字数：改动即时写入配置，并让已切分缓存失效（下次投喂按新字数重切）
    const readChars = () => {
      const el = document.getElementById('cdf-chars');
      let n = parseInt(el.value, 10);
      if (isNaN(n)) n = 5000;
      n = Math.max(500, Math.min(20000, n));
      CFG.maxCharsPerChunk = n;
      feedState.ready = false;
      recountSegments(); // 实时刷新段数
    };

    // 准备发送状态：优先恢复进度，否则用当前文件切段
    async function prepareFeed(question) {
      if (feedState.ready && feedState.all) return feedState;
      const prog = loadProgress();
      let all = null, idx = 0, useQ = question, names = [];
      if (prog) {
        const when = prog.ts ? new Date(prog.ts).toLocaleString() : '未知时间';
        const nameInfo = prog.names && prog.names.length ? prog.names.join('、') : '未知文件';
        const ok = confirm(
          `检测到未完成的进度：\n` +
          `时间：${when}\n文件：${nameInfo}\n` +
          `已发到第 ${prog.idx}/${prog.chunks.length} 段\n\n` +
          `点【确定】= 用上次的文件，从第 ${prog.idx + 1} 段继续\n` +
          `点【取消】= 用当前新选的文件重新开始`
        );
        if (ok) {
          all = prog.chunks; idx = prog.idx; useQ = prog.question || question; names = prog.names || [];
          log(`从断点恢复：从第 ${idx + 1} 段继续`, 'ok');
        } else {
          clearProgress();
          log('已丢弃旧进度，用当前文件重新开始', 'info');
        }
      }
      if (!all) {
        if (!fileList.length) { log('请先拖入文件', 'warn'); return null; }
        const built = await buildChunks(fileList);
        all = built.all; idx = 0; names = built.docs.map((d) => d.name);
        log(`共 ${built.docs.length} 个文件，切成 ${all.length} 段`, 'ok');
        saveProgress({ v: 1, question: useQ, names, chunks: all, idx: 0 });
      }
      return { all, idx, question: useQ, names, ready: true };
    }

    // 自动连发
    async function runAuto() {
      if (running) { log('正在运行中，若要重来请先点"停止"', 'warn'); return; }
      readWait();
      CFG.breakAtSentence = document.getElementById('cdf-sentence').checked;
      const question = document.getElementById('cdf-question').value.trim();
      feedState.ready = false; // 每次点"开始投喂"都重新走恢复/初始化
      const state = await prepareFeed(question);
      if (!state) return;
      feedState = state;
      updateSegBar(state.idx, state.all.length);
      running = true; abortFlag = false;
      const sb = document.getElementById('cdf-start');
      if (sb && sb._set) sb._set(true);
      try {
        const N = state.all.length;
        while (state.idx < N) {
          if (abortFlag) throw new Error('__ABORTED__');
          const isLast = await sendOneChunk(state.all, state.idx, state.question);
          state.idx++;
          if (isLast || state.idx >= N) {
            clearProgress();
            feedState.ready = false;
            log('全部发送完成', 'ok');
            return;
          }
          saveProgress({ v: 1, question: state.question, names: state.names, chunks: state.all, idx: state.idx });
          updateSegBar(state.idx, state.all.length);
          log(`进度已保存：下次可从第 ${state.idx + 1} 段继续`, 'info');
        }
      } catch (e) {
        handleErr(e);
      } finally {
        running = false;
        const sb = document.getElementById('cdf-start');
        if (sb && sb._set) sb._set(false);
      }
    }

    // 单步：只发下一段，发完停下（适合手动控制、或暂停后继续）
    async function feedOneStep() {
      if (running) { log('正在运行中，请稍候', 'warn'); return; }
      readWait();
      CFG.breakAtSentence = document.getElementById('cdf-sentence').checked;
      const question = document.getElementById('cdf-question').value.trim();
      const state = await prepareFeed(question);
      if (!state) return;
      feedState = state;
      updateSegBar(state.idx, state.all.length);
      if (state.idx >= state.all.length) {
        clearProgress();
        feedState.ready = false;
        log('所有段已发完', 'ok');
        return;
      }
      running = true; abortFlag = false;
      try {
        const isLast = await sendOneChunk(state.all, state.idx, state.question);
        state.idx++;
        if (isLast || state.idx >= state.all.length) {
          clearProgress();
          feedState.ready = false;
          updateSegBar(state.idx, state.all.length);
          log('全部发送完成', 'ok');
        } else {
          saveProgress({ v: 1, question: state.question, names: state.names, chunks: state.all, idx: state.idx });
          updateSegBar(state.idx, state.all.length);
          log(`第 ${state.idx} 段已发，进度已保存。点"下一段"继续。`, 'ok');
        }
      } catch (e) {
        handleErr(e);
      } finally {
        running = false;
      }
    }

    // 补发指定段：发某一原文段，但主进度 idx 不动（不影响"下一段"继续的位置）
    async function resendChunk() {
      if (running) { log('正在运行中，请稍候', 'warn'); return; }
      const question = document.getElementById('cdf-question').value.trim();
      const state = await prepareFeed(question);
      if (!state) return;
      feedState = state;
      const N = state.all.length;
      const input = window.prompt(`补发哪一段？输入段号 1 - ${N}：`, String(state.idx > 0 ? state.idx : 1));
      if (input === null) return;
      const n = parseInt(input, 10);
      if (isNaN(n) || n < 1 || n > N) { log(`段号无效，需在 1 - ${N} 之间`, 'err'); return; }
      readWait();
      running = true; abortFlag = false;
      try {
        const c = state.all[n - 1];
        const head = `【第 ${n}/${N} 段｜来源：${c.doc}（补发）】\n`;
        const msg = n === N
          ? `${head}${c.text}\n\n${PACT.end}\n${question || state.question || PACT.defaultQ}`
          : `${head}${c.text}\n\n${PACT.hold}`;
        await pushMessage(msg);
        log(`已补发第 ${n}/${N} 段（主进度仍停在第 ${state.idx + 1} 段）`, 'ok');
      } catch (e) {
        handleErr(e);
      } finally {
        running = false;
      }
    }

    document.getElementById('cdf-toggle').onclick = (e) => {
      e.stopPropagation();
      const body = document.getElementById('cdf-body');
      const hidden = body.style.display === 'none';
      body.style.display = hidden ? '' : 'none';
      // 展开时箭头朝下（可收起），收起时旋转 180° 朝上（可展开）
      const arrow = document.getElementById('cdf-arrow');
      if (arrow) arrow.style.transform = hidden ? '' : 'rotate(180deg)';
    };

    // 句子末尾切断：点整行切换隐藏 checkbox，同时更新方框对勾样式
    document.getElementById('cdf-sentrow').onclick = () => {
      const cb = document.getElementById('cdf-sentence');
      cb.checked = !cb.checked;
      const box = document.getElementById('cdf-cbx');
      if (cb.checked) {
        box.style.background = '#1BA1E2';
        box.style.color = '#fff';
        box.style.border = 'none';
        box.textContent = '✓';
      } else {
        box.style.background = '#fff';
        box.style.color = 'transparent';
        box.style.border = '1px solid #999';
        box.textContent = '✓';
      }
      CFG.breakAtSentence = cb.checked;
      feedState.ready = false;
      recountSegments(); // 实时刷新段数
    };
    document.getElementById('cdf-wminus').onclick = () => stepWait(-1);
    document.getElementById('cdf-wplus').onclick = () => stepWait(1);
    document.getElementById('cdf-chars').addEventListener('input', readChars);

    // 顶部绿条可拖动，位置存 localStorage
    (function enableDrag() {
      const head = document.getElementById('cdf-head');
      let dragging = false, offX = 0, offY = 0;
      head.addEventListener('mousedown', (e) => {
        if (e.target.closest && e.target.closest('#cdf-toggle')) return;
        dragging = true;
        const r = panel.getBoundingClientRect();
        panel.style.left = r.left + 'px';
        panel.style.right = 'auto';
        panel.style.top = r.top + 'px';
        offX = e.clientX - r.left;
        offY = e.clientY - r.top;
        e.preventDefault();
      });
      document.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        let x = e.clientX - offX;
        let y = e.clientY - offY;
        x = Math.max(0, Math.min(x, window.innerWidth - panel.offsetWidth));
        y = Math.max(0, Math.min(y, window.innerHeight - 40));
        panel.style.left = x + 'px';
        panel.style.top = y + 'px';
      });
      document.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        try {
          localStorage.setItem('cdf_pos', JSON.stringify({
            left: parseFloat(panel.style.left) || 0,
            top: parseFloat(panel.style.top) || 0,
          }));
        } catch (e) {}
      });
    })();

    // 开始/停止合并为同一按钮：运行时显示红底"■ 停止"，空闲时青底"▶ 开始投喂"
    const startBtn = document.getElementById('cdf-start');
    const setStartBtn = (isRunning) => {
      startBtn.textContent = isRunning ? '■ 停止' : '▶ 开始投喂';
      startBtn.style.background = isRunning ? '#c62828' : '#1BA1E2';
    };
    startBtn._set = setStartBtn;
    startBtn.onclick = () => {
      if (running) {
        abortFlag = true;
        log('已发出停止指令，正在中断…', 'warn');
      } else {
        runAuto();
      }
    };
    document.getElementById('cdf-next').onclick = feedOneStep;
    document.getElementById('cdf-fix').onclick = resendChunk;
    document.getElementById('cdf-reset').onclick = () => {
      abortFlag = true;
      fileList = [];
      docsCache = [];
      feedState = { all: null, idx: 0, question: '', names: [], ready: false };
      fileInput.value = '';
      renderFiles();
      updateSegBar(0, 0);
      document.getElementById('cdf-log').innerHTML = '';
      clearProgress();
      log('已清空文件和断点进度', 'ok');
    };

    // 启动时若检测到未完成进度，给出提示
    const pending = loadProgress();
    log('插件已就绪', 'ok');
    if (pending) {
      updateSegBar(pending.idx, pending.chunks.length);
      log(`检测到未完成的进度：已发到第 ${pending.idx}/${pending.chunks.length} 段`, 'warn');
      log('点"开始投喂"续传，点"下一段"单步继续，点"补发"重发指定段', 'warn');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildUI);
  } else {
    buildUI();
  }
})();
