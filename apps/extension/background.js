/* =============================================================================
 * apps/extension/background.js —— MV3 Service Worker
 * -----------------------------------------------------------------------------
 * 职责(刻意保持很薄):
 *   1. 接收 content script 上报的引擎状态,持久化到 chrome.storage.session。
 *   2. 转发用户从 popup 发出的开始/停止指令到内容脚本。
 *   3. 用 chrome.alarms 兜底调度(MV3 的 SW 会休眠,定时器不可靠)。
 *
 * 明确不做的事:
 *   - 不直接操控页面 DOM(SW 没有 DOM)。
 *   - 不发起任何对学习平台的请求(合规红线:上报行为全部由站点自己发出)。
 * ========================================================================== */

/** 已连接的内容脚本 tab。key = tabId,value = 该 tab 里的活跃 frame 消息端口。 */
const activeTabs = new Map();

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('watchdog', { periodInMinutes: 1 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'watchdog') {
    // 心跳:把已记录的活跃 tab 写回 session 存储,便于 popup 展示"当前在跑哪个标签页"
    chrome.storage.session.set({
      activeTabCount: activeTabs.size,
      lastHeartbeat: Date.now(),
    });
  }
});

/**
 * 消息协议(content script / popup → background):
 *   { type: 'ENGINE_STATUS', payload: EngineSnapshot }   — 内容脚本上报状态
 *   { type: 'GET_STATUS' }                               — popup 查询状态
 *   { type: 'START' } / { type: 'STOP' }                 — popup 下指令
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  switch (msg.type) {
    case 'ENGINE_STATUS': {
      const tabId = sender.tab?.id ?? null;
      if (tabId != null) {
        activeTabs.set(tabId, { at: Date.now(), payload: msg.payload });
        chrome.storage.session.set({ [`tab_${tabId}`]: msg.payload }).catch(() => {});
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'GET_STATUS': {
      chrome.storage.session.get(null).then((all) => {
        const tabs = [];
        for (const [k, v] of Object.entries(all)) {
          if (k.startsWith('tab_')) tabs.push({ tabId: Number(k.slice(4)), status: v });
        }
        sendResponse({ ok: true, tabs });
      }).catch(() => sendResponse({ ok: false, error: 'storage-unavailable' }));
      return true; // 异步 sendResponse
    }

    case 'START':
    case 'STOP': {
      // 指令需要转发到目标 tab 的内容脚本
      chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
        if (!tabs.length) {
          sendResponse({ ok: false, error: 'no-active-tab' });
          return;
        }
        chrome.tabs.sendMessage(tabs[0].id, { type: msg.type }).catch(() => {
          // 内容脚本可能尚未注入(例如用户刚打开页面)
          sendResponse({ ok: false, error: 'content-script-not-ready' });
        });
        sendResponse({ ok: true });
      });
      return true;
    }

    case 'NOTIFY': {
      /* 系统通知必须由 background 发起:内容脚本没有 notifications 权限。
       * 主要用途:被"未完成任务"拦住时提醒用户 —— 那时用户很可能
       * 已经切到别的窗口,只看页面上的面板是看不到的。 */
      const id = 'dsh-notify-' + Date.now();
      chrome.notifications.create(id, {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: String(msg.title || '网课自动播放'),
        message: String(msg.body || ''),
        priority: 1,
      }).then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: String(e && e.message) }));
      return true;
    }

    default:
      return false;
  }
});

// 保留空导出以满足 type:module 的规范(无实际导出也合法,这里仅作占位说明)
export {};
