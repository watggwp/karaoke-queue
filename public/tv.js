(() => {
  const $ = (id) => document.getElementById(id);

  let state = { current: null, queue: [], paused: false, volume: 80, muted: false };
  let player = null;
  let ready = false;
  let started = false; // ผู้ใช้กดปุ่มเริ่มแล้วหรือยัง (เพื่อปลดล็อกเสียงอัตโนมัติ)
  let playingId = null; // id ของเพลงที่โหลดอยู่ในเพลเยอร์ตอนนี้
  let lastPaused = false;
  let shownRoom = null;
  let draggingVol = false;
  let volTimer = null;

  const sock = openSocket({
    getJoin: () => ({ t: 'join', role: 'tv', room: store.get('karaokeRoom') || '' }),
    onStatus: (on) => {
      $('dot').classList.toggle('on', on);
      $('conn').textContent = on ? 'เชื่อมต่อแล้ว' : 'หลุดการเชื่อมต่อ กำลังต่อใหม่…';
    },
    onMessage: (m) => {
      if (m.t === 'state') {
        state = {
          ...state,
          ...m,
          paused: !!m.paused,
          volume: typeof m.volume === 'number' ? m.volume : 80,
          muted: !!m.muted,
        };
        store.set('karaokeRoom', m.room);
        renderRoom(m.room);
        renderQueue();
        renderControls();
        syncPlayback();
      } else if (m.t === 'cmd') {
        handleCmd(m);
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

  function renderControls() {
    const hasCurrent = !!state.current;
    $('pauseBtn').disabled = !hasCurrent;
    $('restartBtn').disabled = !hasCurrent;
    $('skipBtn').disabled = !hasCurrent;
    $('pauseBtn').textContent = state.paused ? '▶ เล่นต่อ' : '⏸ หยุด';
    $('muteBtn').textContent = state.muted || state.volume === 0 ? '🔇' : state.volume < 50 ? '🔉' : '🔊';
    if (!draggingVol) $('volSlider').value = String(state.volume);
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

  function applyAudio() {
    if (!ready || !player) return;
    if (typeof player.setVolume === 'function') player.setVolume(state.volume);
    if (state.muted) {
      if (typeof player.mute === 'function') player.mute();
    } else if (typeof player.unMute === 'function') {
      player.unMute();
    }
  }

  function handleCmd(m) {
    if (!ready || !player || !started || !state.current) return;
    if (m.cmd === 'restart') {
      player.seekTo(0, true);
      player.playVideo();
      lastPaused = false;
    } else if (m.cmd === 'seekBy') {
      const cur = typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : 0;
      const dur = typeof player.getDuration === 'function' ? player.getDuration() : 0;
      let target = Math.max(0, cur + (Number(m.delta) || 0));
      if (dur > 0) target = Math.min(dur - 1, target);
      player.seekTo(Math.max(0, target), true);
    }
  }

  function syncPlayback() {
    const overlay = $('overlay');
    if (!started) {
      overlay.classList.remove('hidden');
      return;
    }
    if (!ready) return;

    applyAudio();

    const c = state.current;
    if (!c) {
      overlay.classList.remove('hidden');
      $('startBtn').hidden = true;
      $('overlayMsg').textContent = 'ยังไม่มีเพลงในคิว สแกน QR ที่ด้านขวาเพื่อขอเพลงได้เลย';
      if (playingId) {
        player.stopVideo();
        playingId = null;
        lastPaused = false;
      }
      return;
    }

    overlay.classList.add('hidden');
    if (c.id !== playingId) {
      playingId = c.id;
      lastPaused = state.paused;
      player.loadVideoById(c.videoId);
      if (state.paused) {
        setTimeout(() => {
          if (state.paused && playingId === c.id) player.pauseVideo();
        }, 300);
      }
      return;
    }

    if (state.paused !== lastPaused) {
      lastPaused = state.paused;
      if (state.paused) player.pauseVideo();
      else player.playVideo();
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
          renderControls();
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
  const togglePause = () => {
    if (state.current) sock.send({ t: 'togglePause' });
  };
  const restart = () => {
    if (state.current) sock.send({ t: 'restart' });
  };
  const toggleMute = () => sock.send({ t: 'mute' });
  const sendVolume = (val, immediate = false) => {
    const v = Math.max(0, Math.min(100, Math.round(Number(val))));
    state.volume = v;
    if (v > 0 && state.muted) state.muted = false;
    applyAudio();
    renderControls();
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
  };
  const fullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
  };

  $('pauseBtn').addEventListener('click', togglePause);
  $('restartBtn').addEventListener('click', restart);
  $('skipBtn').addEventListener('click', skip);
  $('muteBtn').addEventListener('click', toggleMute);
  $('fsBtn').addEventListener('click', fullscreen);

  const volSlider = $('volSlider');
  volSlider.addEventListener('pointerdown', () => (draggingVol = true));
  volSlider.addEventListener('input', (e) => sendVolume(e.target.value, false));
  volSlider.addEventListener('change', (e) => {
    draggingVol = false;
    sendVolume(e.target.value, true);
  });
  window.addEventListener('pointerup', () => (draggingVol = false));

  document.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.key === ' ') {
      e.preventDefault();
      togglePause();
    } else if (e.key === 'n' || e.key === 'N' || e.key === 'ArrowRight') skip();
    else if (e.key === 'ArrowLeft') {
      if (state.current) sock.send({ t: 'seekBy', delta: -10 });
    } else if (e.key === 'r' || e.key === 'R') restart();
    else if (e.key === 'm' || e.key === 'M') toggleMute();
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      sendVolume(state.volume + 5, true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      sendVolume(state.volume - 5, true);
    } else if (e.key === 'f' || e.key === 'F') fullscreen();
  });

  renderControls();
})();
