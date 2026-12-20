(() => {
  const $ = (id) => document.getElementById(id);

  let state = { current: null, queue: [] };
  let player = null;
  let ready = false;
  let started = false; // ผู้ใช้กดปุ่มเริ่มแล้วหรือยัง (เพื่อปลดล็อกเสียงอัตโนมัติ)
  let playingId = null; // id ของเพลงที่โหลดอยู่ในเพลเยอร์ตอนนี้
  let shownRoom = null;

  const sock = openSocket({
    getJoin: () => ({ t: 'join', role: 'tv', room: store.get('karaokeRoom') || '' }),
    onStatus: (on) => {
      $('dot').classList.toggle('on', on);
      $('conn').textContent = on ? 'เชื่อมต่อแล้ว' : 'หลุดการเชื่อมต่อ กำลังต่อใหม่…';
    },
    onMessage: (m) => {
      if (m.t === 'state') {
        state = m;
        store.set('karaokeRoom', m.room);
        renderRoom(m.room);
        renderQueue();
        syncPlayback();
      } else if (m.t === 'toast') {
        toast(m.msg);
      }
    },
  });

  function renderRoom(code) {
    if (code === shownRoom) return;
    shownRoom = code;
    $('code').textContent = code;
    const url = `${location.origin}/remote.html?room=${code}`;
    $('qr').src = `/api/qr?text=${encodeURIComponent(url)}`;
    $('joinUrl').textContent = `หรือเปิด ${location.host}/remote.html แล้วใส่รหัส`;
  }

  function renderQueue() {
    const c = state.current;
    $('nowTitle').textContent = c ? c.title : 'ยังไม่มีเพลง';
    $('nowBy').textContent = c && c.by ? `ขอโดย ${c.by}` : '';
    $('qcount').textContent = state.queue.length ? `(${state.queue.length})` : '';

    const ol = $('queue');
    ol.replaceChildren();
    if (!state.queue.length) {
      ol.append(el('li', { class: 'empty' }, 'ยังไม่มีเพลงในคิว'));
      return;
    }
    state.queue.forEach((s, i) => {
      ol.append(
        el('li', { class: 'q-item' },
          el('span', { class: 'q-num' }, i + 1),
          el('img', { src: s.thumb, alt: '', loading: 'lazy' }),
          el('div', null,
            el('div', { class: 'q-title' }, s.title),
            s.by ? el('div', { class: 'muted small-text' }, s.by) : null
          )
        )
      );
    });
  }

  function syncPlayback() {
    const overlay = $('overlay');
    if (!started) {
      overlay.classList.remove('hidden');
      return;
    }
    if (!ready) return;

    const c = state.current;
    if (!c) {
      overlay.classList.remove('hidden');
      $('startBtn').hidden = true;
      $('overlayMsg').textContent = 'ยังไม่มีเพลงในคิว สแกน QR ที่ด้านขวาเพื่อขอเพลงได้เลย';
      if (playingId) {
        player.stopVideo();
        playingId = null;
      }
      return;
    }

    overlay.classList.add('hidden');
    if (c.id !== playingId) {
      playingId = c.id;
      player.loadVideoById(c.videoId);
    }
  }

  function initPlayer() {
    if (player) return;
    player = new YT.Player('player', {
      width: '100%',
      height: '100%',
      playerVars: { autoplay: 1, playsinline: 1, rel: 0, fs: 0, iv_load_policy: 3 },
      events: {
        onReady: () => {
          ready = true;
          syncPlayback();
        },
        onStateChange: (e) => {
          if (e.data === YT.PlayerState.ENDED && state.current) {
            sock.send({ t: 'ended', id: state.current.id });
          }
        },
        onError: () => {
          // วิดีโอนี้เล่นไม่ได้ (ห้ามฝัง / ถูกลบ / ไม่เปิดให้ดู) ข้ามไปเพลงถัดไปอัตโนมัติ
          const id = state.current && state.current.id;
          toast('เล่นเพลงนี้ไม่ได้ ข้ามให้แล้ว');
          if (id) setTimeout(() => sock.send({ t: 'ended', id }), 1500);
        },
      },
    });
  }

  window.onYouTubeIframeAPIReady = initPlayer;
  if (window.YT && window.YT.Player) initPlayer();

  $('startBtn').addEventListener('click', async () => {
    started = true;
    $('startBtn').hidden = true;
    $('overlayMsg').textContent = 'กำลังโหลด…';
    syncPlayback();
    try {
      // กันหน้าจอดับระหว่างร้อง (ถ้าเบราว์เซอร์รองรับ)
      if (navigator.wakeLock) await navigator.wakeLock.request('screen');
    } catch {
      /* ไม่เป็นไร */
    }
  });

  const skip = () => sock.send({ t: 'skip' });
  const fullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
  };
  $('skipBtn').addEventListener('click', skip);
  $('fsBtn').addEventListener('click', fullscreen);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'n' || e.key === 'N' || e.key === 'ArrowRight') skip();
    if (e.key === 'f' || e.key === 'F') fullscreen();
  });
})();
