/* ตัวช่วยที่ใช้ร่วมกันทั้งหน้า TV และหน้ารีโมต */

// สร้าง DOM element แบบปลอดภัย (ใช้ textContent เสมอ ไม่มีการ inject HTML จากชื่อเพลง)
function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) {
    if (c == null || c === false) continue;
    n.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return n;
}

const store = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* ไม่เป็นไร ถ้าเบราว์เซอร์ไม่ให้เก็บ */
    }
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  },
};

let toastTimer;
function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) {
    t = el('div', { class: 'toast', role: 'status' });
    document.body.append(t);
  }
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.style.display = 'none'), 3500);
}

// WebSocket ที่ต่อใหม่เองเมื่อหลุด และส่ง ping กันถูกตัดการเชื่อมต่อ
function openSocket({ getJoin, onMessage, onStatus }) {
  let ws = null;
  let retry = 0;
  let stopped = false;
  let pingTimer = null;
  const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function connect() {
    if (stopped) return;
    ws = new WebSocket(url);
    ws.onopen = () => {
      retry = 0;
      if (onStatus) onStatus(true);
      send(getJoin());
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ t: 'ping' }), 25000);
    };
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      onMessage(m);
    };
    ws.onclose = () => {
      clearInterval(pingTimer);
      if (onStatus) onStatus(false);
      if (!stopped) setTimeout(connect, Math.min(1000 * 2 ** retry++, 10000));
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  }

  connect();

  return {
    send,
    stop() {
      stopped = true;
      clearInterval(pingTimer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    },
  };
}
