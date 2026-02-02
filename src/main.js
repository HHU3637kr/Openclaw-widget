const { getCurrentWindow, LogicalSize, LogicalPosition } = window.__TAURI__.window;

// 配置
const CONFIG = {
  wsUrl: 'ws://127.0.0.1:18789',
  token: '08ea19882fd7236dc6e2487cfbdf13dcd9876ff94a7ae83f',
  sessionKey: 'agent:main:main'
};

// 协议版本
const PROTOCOL_VERSION = 3;

// 获取当前窗口
const appWindow = getCurrentWindow();

// DOM 元素
const input = document.getElementById('input');
const chatContainer = document.getElementById('chat-container');
const chatMessages = document.getElementById('chat-messages');
const status = document.getElementById('status');

let ws = null;
let requestId = 0;
let isAuthenticated = false;
let pendingRequests = new Map();
let currentAssistantMessage = null;  // 当前正在接收的 AI 消息元素

// 窗口位置存储 key
const POSITION_KEY = 'openclaw-widget-position';

// 保存窗口位置
async function saveWindowPosition() {
  try {
    const position = await appWindow.outerPosition();
    localStorage.setItem(POSITION_KEY, JSON.stringify({ x: position.x, y: position.y }));
  } catch (e) {
    console.error('保存窗口位置失败:', e);
  }
}

// 恢复窗口位置
async function restoreWindowPosition() {
  try {
    const saved = localStorage.getItem(POSITION_KEY);
    if (saved) {
      const { x, y } = JSON.parse(saved);
      await appWindow.setPosition(new LogicalPosition(x, y));
    }
  } catch (e) {
    console.error('恢复窗口位置失败:', e);
  }
}

// 生成唯一 ID
function generateId() {
  return `req-${++requestId}-${Date.now()}`;
}

// 添加消息到聊天历史
function addMessage(role, text) {
  const messageDiv = document.createElement('div');
  messageDiv.className = `message ${role}`;

  const roleLabel = document.createElement('div');
  roleLabel.className = 'message-role';
  roleLabel.textContent = role === 'user' ? '你' : 'AI';

  const contentDiv = document.createElement('div');
  contentDiv.className = 'message-content';
  contentDiv.textContent = text;

  messageDiv.appendChild(roleLabel);
  messageDiv.appendChild(contentDiv);
  chatMessages.appendChild(messageDiv);

  // 显示聊天区域
  chatContainer.classList.remove('hidden');

  // 滚动到底部
  chatContainer.scrollTop = chatContainer.scrollHeight;

  // 调整窗口大小
  adjustWindowSize();

  return contentDiv;
}

// 更新最后一条 AI 消息
function updateAssistantMessage(text) {
  if (currentAssistantMessage) {
    currentAssistantMessage.textContent = text;
    chatContainer.scrollTop = chatContainer.scrollHeight;
    adjustWindowSize();
  }
}

// 连接 WebSocket
function connect() {
  return new Promise((resolve, reject) => {
    if (ws && ws.readyState === WebSocket.OPEN && isAuthenticated) {
      resolve();
      return;
    }

    if (ws) {
      ws.close();
      ws = null;
    }

    isAuthenticated = false;

    try {
      console.log('[WS] Connecting to', CONFIG.wsUrl);
      ws = new WebSocket(CONFIG.wsUrl);

      let authResolve = resolve;
      let authReject = reject;
      let authTimeout = setTimeout(() => {
        authReject(new Error('认证超时'));
      }, 10000);

      ws.onopen = () => {
        console.log('[WS] Connected, waiting for challenge...');
      };

      ws.onmessage = (event) => {
        try {
          const frame = JSON.parse(event.data);
          console.log('[WS] Received:', frame.type, frame.event || frame.method || '');

          if (frame.type === 'event') {
            handleEvent(frame);

            if (frame.event === 'connect.challenge') {
              const nonce = frame.payload?.nonce;
              console.log('[WS] Got challenge, sending connect request...');
              sendConnectRequest(nonce);
            }
          }

          if (frame.type === 'res') {
            handleResponse(frame, authResolve, authReject, authTimeout);
          }

        } catch (e) {
          console.error('[WS] Parse error:', e);
        }
      };

      ws.onerror = (error) => {
        console.error('[WS] Error:', error);
        clearTimeout(authTimeout);
        authReject(error);
      };

      ws.onclose = (event) => {
        console.log('[WS] Disconnected:', event.code, event.reason);
        ws = null;
        isAuthenticated = false;
        for (const [id, pending] of pendingRequests) {
          pending.reject(new Error('连接断开'));
        }
        pendingRequests.clear();
      };
    } catch (e) {
      reject(e);
    }
  });
}

// 发送 connect 请求
function sendConnectRequest(nonce) {
  const id = generateId();
  const connectRequest = {
    type: 'req',
    id: id,
    method: 'connect',
    params: {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: 'webchat-ui',
        displayName: 'R&K Spotlight Widget',
        version: '0.1.0',
        platform: 'windows',
        mode: 'webchat'
      },
      auth: {
        token: CONFIG.token
      },
      caps: []
    }
  };

  pendingRequests.set(id, {
    method: 'connect',
    resolve: null,
    reject: null
  });

  ws.send(JSON.stringify(connectRequest));
  console.log('[WS] Sent connect request');
}

// 订阅 session 以接收 chat 事件
function subscribeSession() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;

  const subscribeEvent = {
    type: 'event',
    event: 'chat.subscribe',
    payload: {
      sessionKey: CONFIG.sessionKey
    }
  };

  ws.send(JSON.stringify(subscribeEvent));
  console.log('[WS] Subscribed to session:', CONFIG.sessionKey);
}

// 加载聊天历史
async function loadChatHistory() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !isAuthenticated) return;

  const id = generateId();

  const historyRequest = {
    type: 'req',
    id: id,
    method: 'chat.history',
    params: {
      sessionKey: CONFIG.sessionKey,
      limit: 100
    }
  };

  return new Promise((resolve, reject) => {
    pendingRequests.set(id, {
      method: 'chat.history',
      resolve: resolve,
      reject: reject
    });

    ws.send(JSON.stringify(historyRequest));
    console.log('[WS] Requesting chat history...');

    setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        reject(new Error('获取历史超时'));
      }
    }, 10000);
  });
}

// 渲染历史消息
function renderHistoryMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return;

  // 清空现有消息
  chatMessages.innerHTML = '';

  for (const msg of messages) {
    const role = msg.role;
    if (role !== 'user' && role !== 'assistant') continue;

    // 提取文本内容
    let text = '';
    if (typeof msg.content === 'string') {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .filter(item => item.type === 'text' && item.text)
        .map(item => item.text)
        .join('');
    }

    if (text) {
      addMessageToDOM(role, text);
    }
  }

  // 显示聊天区域并滚动到底部
  if (chatMessages.children.length > 0) {
    chatContainer.classList.remove('hidden');
    chatContainer.scrollTop = chatContainer.scrollHeight;
    adjustWindowSize();
  }
}

// 添加消息到 DOM（不触发滚动和调整大小）
function addMessageToDOM(role, text) {
  const messageDiv = document.createElement('div');
  messageDiv.className = `message ${role}`;

  const contentDiv = document.createElement('div');
  contentDiv.className = 'message-content';
  contentDiv.textContent = text;

  messageDiv.appendChild(contentDiv);
  chatMessages.appendChild(messageDiv);

  return contentDiv;
}

// 处理响应帧
function handleResponse(frame, authResolve, authReject, authTimeout) {
  const pending = pendingRequests.get(frame.id);

  if (pending) {
    pendingRequests.delete(frame.id);

    if (pending.method === 'connect') {
      clearTimeout(authTimeout);
      if (frame.ok && frame.payload?.type === 'hello-ok') {
        console.log('[WS] Authenticated! Server:', frame.payload.server?.version);
        isAuthenticated = true;
        subscribeSession();
        // 认证成功后加载历史消息
        loadChatHistory().then(res => {
          if (res?.messages) {
            renderHistoryMessages(res.messages);
          }
        }).catch(err => {
          console.error('加载历史失败:', err);
        });
        authResolve();
      } else {
        const error = frame.error?.message || 'Authentication failed';
        console.error('[WS] Auth failed:', error);
        authReject(new Error(error));
      }
      return;
    }

    if (pending.method === 'chat.history') {
      if (frame.ok) {
        console.log('[WS] Got chat history:', frame.payload?.messages?.length, 'messages');
        pending.resolve(frame.payload);
      } else {
        pending.reject(new Error(frame.error?.message || 'Failed to get history'));
      }
      return;
    }

    if (pending.method === 'agent') {
      if (frame.ok) {
        console.log('[WS] Agent request accepted');
        if (frame.payload?.status === 'ok' && frame.payload?.result) {
          const result = frame.payload.result;
          const text = extractText(result);
          updateAssistantMessage(text);
          pending.resolve({ text });
        }
      } else {
        const error = frame.error?.message || 'Agent request failed';
        updateAssistantMessage(`❌ 错误: ${error}`);
        pending.reject(new Error(error));
      }
      return;
    }

    if (frame.ok) {
      pending.resolve?.(frame.payload);
    } else {
      pending.reject?.(new Error(frame.error?.message || 'Request failed'));
    }
  }
}

// 处理事件帧
function handleEvent(frame) {
  const event = frame.event;
  const payload = frame.payload || {};

  if (event !== 'tick') {
    console.log('[WS] Event:', event, JSON.stringify(payload).slice(0, 200));
  }

  switch (event) {
    case 'tick':
      break;

    case 'chat':
      console.log('[WS] chat event, state:', payload.state);

      if (payload.state === 'delta' || payload.state === 'final') {
        const text = extractChatText(payload);
        if (text) {
          status.classList.add('hidden');
          updateAssistantMessage(text);
        }

        if (payload.state === 'final') {
          console.log('[WS] Response complete (final)');
          currentAssistantMessage = null;
        }
      }
      break;

    case 'chat.delta':
      if (payload.text || payload.delta) {
        status.classList.add('hidden');
        if (currentAssistantMessage) {
          currentAssistantMessage.textContent += (payload.delta || payload.text || '');
          chatContainer.scrollTop = chatContainer.scrollHeight;
          adjustWindowSize();
        }
      }
      break;

    case 'chat.end':
    case 'agent.end':
      console.log('[WS] Response complete');
      status.classList.add('hidden');
      currentAssistantMessage = null;
      break;

    case 'agent.error':
    case 'chat.error':
      status.classList.add('hidden');
      updateAssistantMessage(`❌ 错误: ${payload.message || payload.error || 'Unknown error'}`);
      currentAssistantMessage = null;
      break;

    default:
      if (event.startsWith('agent.') || event.startsWith('chat.')) {
        console.log('[WS] Unhandled agent/chat event:', event, payload);
      }
  }
}

// 从 chat payload 中提取文本
function extractChatText(payload) {
  if (!payload.message) return '';

  const content = payload.message.content;
  if (!Array.isArray(content)) return '';

  return content
    .filter(item => item.type === 'text' && item.text)
    .map(item => item.text)
    .join('');
}

// 提取文本
function extractText(result) {
  if (!result) return '';

  if (Array.isArray(result.payloads)) {
    return result.payloads
      .map(p => p.text || '')
      .filter(t => t)
      .join('\n');
  }

  if (result.text) return result.text;
  if (result.content) return result.content;
  if (result.message) return result.message;

  return JSON.stringify(result, null, 2);
}

// 发送消息给 Agent
async function sendMessage(message) {
  if (!message.trim()) return;

  // 添加用户消息到聊天历史
  addMessage('user', message);

  // 添加 AI 消息占位符
  currentAssistantMessage = addMessage('assistant', '...');

  // 显示加载状态
  status.classList.remove('hidden');

  try {
    await connect();

    const id = generateId();
    const idempotencyKey = `widget-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const agentRequest = {
      type: 'req',
      id: id,
      method: 'agent',
      params: {
        sessionKey: CONFIG.sessionKey,
        idempotencyKey: idempotencyKey,
        message: message,
        deliver: false
      }
    };

    return new Promise((resolve, reject) => {
      pendingRequests.set(id, {
        method: 'agent',
        resolve: resolve,
        reject: reject
      });

      ws.send(JSON.stringify(agentRequest));
      console.log('[WS] Sent agent request:', message.slice(0, 50));

      setTimeout(() => {
        if (pendingRequests.has(id)) {
          pendingRequests.delete(id);
          reject(new Error('请求超时'));
        }
      }, 120000);
    });

  } catch (error) {
    console.error('发送消息失败:', error);
    updateAssistantMessage(`❌ 发送失败: ${error.message}\n\n请检查 OpenClaw Gateway 是否运行中。`);
    currentAssistantMessage = null;
  }
}

// 调整窗口大小
async function adjustWindowSize() {
  const spotlight = document.getElementById('spotlight');
  const height = Math.min(Math.max(spotlight.scrollHeight + 20, 104), 500);

  try {
    const size = await appWindow.innerSize();
    await appWindow.setSize(new LogicalSize(size.width, height));
  } catch (e) {
    console.error('调整窗口大小失败:', e);
  }
}

// 重置窗口（只清空输入，保留历史）
function resetWindow() {
  input.value = '';
  input.focus();
}

// 清空聊天历史
function clearChat() {
  chatMessages.innerHTML = '';
  chatContainer.classList.add('hidden');
  status.classList.add('hidden');
  currentAssistantMessage = null;
  appWindow.setSize(new LogicalSize(600, 104)).catch(console.error);
}

// 键盘事件
input.addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    resetWindow();
    appWindow.hide();
    return;
  }

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const message = input.value.trim();
    if (message) {
      input.value = '';
      await sendMessage(message);
    }
  }
});

// Escape 隐藏窗口 (全局备用)
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    resetWindow();
    appWindow.hide();
  }
}, true);

// 窗口获得焦点时聚焦输入框
appWindow.onFocusChanged(({ payload: focused }) => {
  if (focused) {
    input.focus();
  }
});

// 拖拽条点击开始拖动窗口
const dragHandle = document.getElementById('drag-handle');
if (dragHandle) {
  dragHandle.addEventListener('mousedown', (e) => {
    if (e.button === 0) {
      e.preventDefault();
      appWindow.startDragging();
    }
  });

  dragHandle.addEventListener('mouseup', () => {
    setTimeout(saveWindowPosition, 100);
  });
}

// 窗口移动后保存位置
appWindow.onMoved(() => {
  saveWindowPosition();
});

// 初始化
restoreWindowPosition();
input.focus();
connect().catch(err => {
  console.error('Initial connection failed:', err);
});
console.log('R&K Spotlight loaded! ®️');
