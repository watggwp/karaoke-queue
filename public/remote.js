(() => {
  const $ = (id) => document.getElementById(id);
  const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);

  let state = { current: null, queue: [], paused: false, volume: 80, muted: false };
  let results = [];
  let sock = null;
  let activeTab = 'search';
  let draggingVol = false;
  let volTimer = null;

  const params = new URLSearchParams(location.search);
  const room = cleanCode(params.get('room') || store.get('karaokeRemoteRoom'));

  $('name').value = store.get('karaokeName') || '';
  $('name').addEventListener('change', () => store.set('karaokeName', $('name').value.trim()));

  /* ------------------------------ เข้าห้อง ------------------------------ */

  function showJoin(msg) {
    $('app').hidden = true;
    $('joinForm').hidden = false;
    $('joinMsg').hidden = !msg;
    $('joinMsg').textContent = msg || '';
    $('roomCode').textContent = '----';
  }

  function start(code) {
    $('joinForm').hidden = true;
    $('app').hidden = false;
    $('roomCode').textContent = code;
    if (sock) sock.stop();
    sock = openSocket({
      getJoin: () => ({ t: 'join', role: 'remote', room: code }),
      onStatus: (on) => $('dot').classList.toggle('on', on),
      onMessage: (m) => {
        if (m.t === 'state') {
          state = {
            ...state,
            ...m,
            paused: !!m.paused,
            volume: typeof m.volume === 'number' ? m.volume : 80,
            muted: !!m.muted,
          };
          store.set('karaokeRemoteRoom', m.room);
          renderQueue();
          renderAudioControls();
          renderMiniBar();
          renderResults();
        } else if (m.t === 'toast') {
          toast(m.msg);
        } else if (m.t === 'error') {
          if (m.fatal) {
            sock.stop();
            store.del('karaokeRemoteRoom');
            history.replaceState(null, '', location.pathname);
            showJoin(m.msg);
          } else {
            toast(m.msg);
          }
        }
      },
    });
  }

  $('joinF').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = cleanCode($('codeInput').value);
    if (code.length !== 4) return showJoin('รหัสห้องมี 4 ตัวอักษร');
    start(code);
  });

  if (room.length === 4) start(room);
  else showJoin('');

  /* -------------------------------- แท็บ -------------------------------- */

  function selectTab(name) {
    activeTab = name;
    const isSearch = name === 'search';
    $('paneSearch').hidden = !isSearch;
    $('paneQueue').hidden = isSearch;
    $('tabSearch').classList.toggle('active', isSearch);
    $('tabQueue').classList.toggle('active', !isSearch);
    renderMiniBar();
  }
  $('tabSearch').addEventListener('click', () => selectTab('search'));
  $('tabQueue').addEventListener('click', () => selectTab('queue'));

  /* ------------------------- ตัวควบคุมเสียง / มินิบาร์ ------------------------- */

  const volIcon = () => (state.muted || state.volume === 0 ? '🔇' : state.volume < 50 ? '🔉' : '🔊');

  function renderAudioControls() {
    $('rMuteBtn').textContent = volIcon();
    $('rVolVal').textContent = state.muted ? 'ปิดเสียง' : `${state.volume}%`;
    if (!draggingVol) $('rVolSlider').value = String(state.volume);
  }

  function renderMiniBar() {
    const c = state.current;
    const show = !!c && activeTab === 'search';
    $('miniBar').hidden = !show;
    if (!show) return;
    $('miniLabel').textContent = state.paused ? 'หยุดชั่วคราว' : 'กำลังเล่น';
    $('miniTitle').textContent = c.title;
    $('miniPauseBtn').textContent = state.paused ? '▶' : '⏸';
    $('miniMuteBtn').textContent = volIcon();
  }

  function sendVolume(val, immediate = false) {
    if (!sock) return;
    const v = Math.max(0, Math.min(100, Math.round(Number(val))));
    state.volume = v;
    if (v > 0 && state.muted) state.muted = false;
    renderAudioControls();
    renderMiniBar();
    if (immediate) {
      clearTimeout(volTimer);
      volTimer = null;
      sock.send({ t: 'volume', value: v });
      return;
    }
    if (!volTimer) {
      volTimer = setTimeout(() => {
        volTimer = null;
        sock.send({ t: 'volume', value: state.volume });
      }, 180);
    }
  }

  const rVol = $('rVolSlider');
  rVol.addEventListener('pointerdown', () => (draggingVol = true));
  rVol.addEventListener('input', (e) => sendVolume(e.target.value, false));
  rVol.addEventListener('change', (e) => {
    draggingVol = false;
    sendVolume(e.target.value, true);
  });
  window.addEventListener('pointerup', () => (draggingVol = false));

  $('rMuteBtn').addEventListener('click', () => sock && sock.send({ t: 'mute' }));
  $('clearBtn').addEventListener('click', () => {
    if (state.queue.length && confirm(`ล้างเพลงทั้งหมด ${state.queue.length} เพลงในคิว?`)) {
      sock.send({ t: 'clear' });
    }
  });

  $('miniInfo').addEventListener('click', () => selectTab('queue'));
  $('miniInfo').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') selectTab('queue');
  });
  $('miniMuteBtn').addEventListener('click', () => sock && sock.send({ t: 'mute' }));
  $('miniPauseBtn').addEventListener('click', () => sock && sock.send({ t: 'togglePause' }));
  $('miniSkipBtn').addEventListener('click', () => {
    if (sock && confirm('ข้ามเพลงที่กำลังเล่นอยู่?')) sock.send({ t: 'skip' });
  });

  /* ------------------------------- ค้นหา ------------------------------- */

  const isQueued = (videoId) =>
    (state.current && state.current.videoId === videoId) || state.queue.some((s) => s.videoId === videoId);

  $('searchF').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('q').value.trim();
    if (!q) return;
    $('q').blur();
    results = [];
    renderResults();
    setStatus('กำลังค้นหา…');
    try {
      const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'ค้นหาไม่สำเร็จ');
      results = data.items || [];
      setStatus(results.length ? '' : 'ไม่พบเพลงที่ค้นหา ลองเปลี่ยนคำค้นดู');
      renderResults();
    } catch (err) {
      setStatus(err.message);
    }
  });

  function setStatus(msg) {
    $('searchStatus').textContent = msg;
    $('searchStatus').hidden = !msg;
  }

  function renderResults() {
    const ul = $('results');
    ul.replaceChildren();
    for (const v of results) {
      const queued = isQueued(v.videoId);
      const btn = el('button', { class: 'small', type: 'button', disabled: queued }, queued ? 'อยู่ในคิว ✓' : '+ เพิ่ม');
      if (!queued) {
        btn.addEventListener('click', () => {
          btn.disabled = true;
          sock.send({ t: 'add', name: $('name').value.trim(), video: { videoId: v.videoId, title: v.title } });
        });
      }
      ul.append(
        el('li', { class: 'r-item' },
          el('img', { src: v.thumb, alt: '', loading: 'lazy' }),
          el('div', null,
            el('div', { class: 'r-title' }, v.title),
            el('div', { class: 'muted small-text' }, v.channel)
          ),
          btn
        )
      );
    }
  }

  /* -------------------------------- คิว -------------------------------- */

  function renderQueue() {
    $('qbadge').textContent = state.queue.length ? `(${state.queue.length})` : '';

    const now = $('nowCard');
    now.replaceChildren();
    const c = state.current;
    if (c) {
      now.append(
        el('div', { class: 'now-card' },
          el('div', { class: 'label' }, state.paused ? 'หยุดชั่วคราว' : 'กำลังเล่น'),
          el('div', { class: 'row' },
            el('img', { src: c.thumb, alt: '' }),
            el('div', null,
              el('div', { class: 'r-title' }, c.title),
              c.by ? el('div', { class: 'small-text' }, `ขอโดย ${c.by}`) : null
            )
          ),
          el('div', { class: 'playback-row' },
            el('button', {
              type: 'button', class: 'ghost small', title: 'ถอยหลัง 10 วินาที',
              onclick: () => sock.send({ t: 'seekBy', delta: -10 }),
            }, '⏪ -10s'),
            el('button', {
              type: 'button', class: 'small primary-ctrl',
              onclick: () => sock.send({ t: 'togglePause' }),
            }, state.paused ? '▶ เล่นต่อ' : '⏸ หยุด'),
            el('button', {
              type: 'button', class: 'ghost small', title: 'ไปข้างหน้า 10 วินาที',
              onclick: () => sock.send({ t: 'seekBy', delta: 10 }),
            }, '+10s ⏩')
          ),
          el('div', { class: 'playback-row two' },
            el('button', {
              type: 'button', class: 'ghost small',
              onclick: () => sock.send({ t: 'restart' }),
            }, '↺ เริ่มใหม่'),
            el('button', {
              type: 'button', class: 'ghost small',
              onclick: () => {
                if (confirm('ข้ามเพลงที่กำลังเล่นอยู่?')) sock.send({ t: 'skip' });
              },
            }, 'ข้ามเพลงนี้ ⏭')
          )
        )
      );
    } else {
      now.append(el('div', { class: 'status-line' }, 'ยังไม่มีเพลงที่เล่นอยู่ ไปที่แท็บค้นหาเพื่อเพิ่มเพลง'));
    }

    $('clearBtn').hidden = state.queue.length === 0;

    const ol = $('queue');
    ol.replaceChildren();
    state.queue.forEach((s, i) => {
      const btns = el('div', { class: 'btns' });
      if (i > 0) {
        btns.append(
          el('button', {
            type: 'button', class: 'ghost small', title: 'เล่นเป็นเพลงถัดไป',
            onclick: () => sock.send({ t: 'playnext', id: s.id }),
          }, '⬆ ถัดไป')
        );
      }
      btns.append(
        el('button', {
          type: 'button', class: 'danger small', title: 'ลบออกจากคิว', 'aria-label': 'ลบ ' + s.title,
          onclick: () => sock.send({ t: 'remove', id: s.id }),
        }, '✕')
      );
      ol.append(
        el('li', { class: 'rq-item' },
          el('span', { class: 'q-num' }, i + 1),
          el('div', null,
            el('div', { class: 'r-title' }, s.title),
            s.by ? el('div', { class: 'muted small-text' }, s.by) : null
          ),
          btns
        )
      );
    });
  }
})();
