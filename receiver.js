/*
 * AudioMirroring 커스텀 Cast Web Receiver — 그룹 싱크 버전
 *
 * 폰은 캡처한 모든 소리를 "캡처 시각 + delay" 에 재생하도록 각 스피커에 요구한다.
 * AirPlay 스피커는 폰이 재생 시각을 직접 지정한다. Cast 는 이 리시버가 얼마나 어긋났는지
 * 재서 폰에 알리고, 폰이 스트림에 무음을 넣거나 소리를 빼서 맞춘다.
 * 리시버는 재생에 손대지 않는다(재생 속도를 바꾸면 Cast 오디오 기기에서 재생이 끊긴다).
 *
 * 폰의 GET /sync 응답:
 *   { nowUs, mediaUs, captureUs, serial, delayUs, track }
 *   - nowUs     : 응답 시점의 폰 시계
 *   - mediaUs   : 스트림의 어느 재생 위치가
 *   - captureUs : 폰 시계로 언제 캡처된 소리인지
 *   - serial    : 폰이 이 스트림을 보정한 횟수. 어느 기준으로 잰 오차인지 폰이 구분하는 데 쓴다
 *   - delayUs   : 캡처 후 재생까지 지켜야 할 지연. 음수면 맞추지 않는다(Cast 단독 재생)
 *   - track     : { title, artist, album, art } 스트림을 다시 시작하지 않고 바뀐 곡. 없을 수 있다
 *                 (그룹 재생 중에는 곡이 바뀌어도 폰이 스트림을 이어 보낸다: 다시 시작하면 맞춰 둔
 *                 싱크가 몇 초 동안 틀어진다)
 *
 * 동작:
 *   1) /sync 왕복 시간으로 폰 시계와 이 기기 시계의 차이를 구한다
 *   2) 지금 나오는 소리가 캡처 후 얼마나 지났는지 계산해 delay 와 비교한다
 *   3) 최근 측정값의 중앙값을 다음 /sync 요청의 query 로 폰에 알린다
 *        st  : 'ok' 또는 측정하지 않는 이유
 *        e   : 오차(ms). +면 이 스피커가 늦다
 *        q   : 오차를 잴 때 쓴 응답의 serial
 *        j   : 측정값의 흔들림(최대 - 최소, ms)
 *        rtt : 폰과의 왕복 시간(ms)
 *        t   : 재생 위치(초)
 *        w   : 재생할 데이터가 없어 멈춘 횟수 (원인 분석용)
 *        r   : 재생 속도 (원인 분석용: 이 리시버는 바꾸지 않는다)
 *        g   : 지난 보고 이후 타이머가 가장 늦게 깬 정도(ms). 크면 기기가 바쁘다 (원인 분석용)
 *
 * Cast 오디오 기기의 재생 위치(currentTime)는 FLAC 프레임 단위(약 100ms)로 계단처럼 올라간다.
 * 그래서 위치가 막 바뀐 직후에 잰 값만 정확하고, 그 사이에 잰 값은 바뀐 뒤 지난 시간만큼
 * "늦다"고 나온다. 측정할 때마다 위치가 바뀌는 순간을 짧은 간격으로 지켜봤다가 그때 재는 이유다.
 */

(function () {
  'use strict';

  const POLL_MS = 1000;           // 싱크 중 /sync 조회 주기
  const IDLE_POLL_MS = 5000;      // 맞출 대상이 아닐 때 조회 주기
  const BURST_POLL_MS = 100;      // 시계 샘플이 모자랄 때 조회 주기
  const MIN_CLOCK_SAMPLES = 5;    // 이만큼 모이기 전에는 측정하지 않는다
  const MAX_CLOCK_SAMPLES = 30;   // 최근 N개 중 왕복이 가장 짧은 샘플을 믿는다

  const MEASURE_MS = 250;         // 오차 측정 주기
  const WATCH_MS = 5;             // 재생 위치가 바뀌는 순간을 지켜보는 간격
  const WATCH_LIMIT_MS = 300;     // 이 안에 위치가 안 바뀌면 이번 측정은 건너뛴다
  const MAX_WATCH_GAP_MS = 12;    // 지켜보던 타이머가 이보다 늦게 깨면 그 값은 버린다
  const MIN_ERROR_SAMPLES = 3;    // 이만큼 모이기 전에는 오차를 알리지 않는다
  const MAX_ERROR_SAMPLES = 5;    // 최근 N개의 중앙값을 알린다

  const context = cast.framework.CastReceiverContext.getInstance();
  const playerManager = context.getPlayerManager();

  let origin = null;      // 폰 HTTP 서버 주소 (LOAD 된 URL 에서 얻는다)
  let clockSamples = [];  // { rtt, offset }  offset = 폰 시계 - 이 기기 performance.now()
  let sync = null;        // 마지막 /sync 응답 (ms 단위)
  let errorSamples = [];  // sync.serial 기준으로 잰 최근 오차. +면 이 스피커가 늦다
  let status = 'boot';    // 'ok' 또는 측정하지 않는 이유. 폰 로그에서 원인을 구분하는 데 쓴다
  let pollTimer = null;
  let watchedElement = null;
  let waitingCount = 0;   // 재생할 데이터가 없어 멈춘 횟수
  let maxTimerLagMs = 0;  // 지난 보고 이후 타이머가 가장 늦게 깬 정도
  let shownTrack = null;  // 마지막으로 화면에 반영한 /sync 의 track

  function mediaElement() {
    const player = document.querySelector('cast-media-player');
    return player && player.getMediaElement ? player.getMediaElement() : null;
  }

  // ---------------------------------------------------------------------------
  // 폰 시계 동기화 + 싱크 정보 조회 + 오차 보고
  // ---------------------------------------------------------------------------
  function clockOffsetMs() {
    let best = clockSamples[0];
    for (const s of clockSamples) if (s.rtt < best.rtt) best = s;
    return best;
  }

  function schedulePoll(delayMs) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, delayMs);
  }

  function nextPollDelay() {
    if (clockSamples.length < MIN_CLOCK_SAMPLES) return BURST_POLL_MS;
    return sync && sync.delayMs >= 0 ? POLL_MS : IDLE_POLL_MS;
  }

  function poll() {
    if (!origin) return;
    const el = mediaElement();
    let url = origin + '/sync?st=' + status;
    if (status === 'ok' && el && errorSamples.length >= MIN_ERROR_SAMPLES) {
      const sorted = errorSamples.slice().sort((a, b) => a - b);
      url += '&e=' + sorted[sorted.length >> 1].toFixed(1) +
        '&q=' + sync.serial +
        '&j=' + (sorted[sorted.length - 1] - sorted[0]).toFixed(1) +
        '&rtt=' + clockOffsetMs().rtt.toFixed(1) +
        '&t=' + el.currentTime.toFixed(2) +
        '&w=' + waitingCount +
        '&r=' + el.playbackRate.toFixed(2) +
        '&g=' + maxTimerLagMs.toFixed(0);
      maxTimerLagMs = 0;
    }

    let start = performance.now();
    let end = start;
    fetch(url, { cache: 'no-store' })
      .then((response) => {
        end = performance.now();
        return response.json();
      })
      .then((json) => {
        // 연결 수립 시간을 뺀 순수 요청~응답 구간이 있으면 그쪽이 더 정확하다
        const entry = performance.getEntriesByName(url).pop();
        if (entry && entry.requestStart > 0 && entry.responseStart > 0) {
          start = entry.requestStart;
          end = entry.responseStart;
        }
        performance.clearResourceTimings();

        clockSamples.push({ rtt: end - start, offset: json.nowUs / 1000 - (start + end) / 2 });
        if (clockSamples.length > MAX_CLOCK_SAMPLES) clockSamples.shift();
        // 폰이 스트림을 보정했으면 그 전 기준으로 잰 값은 버린다
        if (!sync || sync.serial !== json.serial) errorSamples = [];
        sync = {
          mediaMs: json.mediaUs / 1000,
          captureMs: json.captureUs / 1000,
          serial: json.serial,
          delayMs: json.mediaUs >= 0 ? json.delayUs / 1000 : -1,
        };
        if (json.track) showTrack(json.track);
      })
      .catch(() => {
        // /sync 가 없는 폰(구버전)이거나 일시적 실패: 측정 없이 그냥 재생한다
        sync = null;
        // fetch 만 막힌 경우(HTTPS 페이지 → 폰 HTTP)를 폰 로그로 알 수 있게 이미지 요청으로 알린다
        new Image().src = origin + '/sync?st=fetchfail&t=' + Date.now();
      })
      .then(() => schedulePoll(nextPollDelay()));
  }

  // 스트림은 그대로 두고 곡 정보만 바꾼다
  function showTrack(track) {
    const key = JSON.stringify(track);
    if (key === shownTrack) return;
    shownTrack = key;
    try {
      const info = playerManager.getMediaInformation();
      if (!info) return;
      const metadata = new cast.framework.messages.MusicTrackMediaMetadata();
      metadata.title = track.title;
      if (track.artist) metadata.artist = track.artist;
      if (track.album) metadata.albumName = track.album;
      if (track.art) metadata.images = [new cast.framework.messages.Image(track.art)];
      info.metadata = metadata;
      playerManager.setMediaInformation(info, true);
    } catch (e) {
      console.error('[AM-Receiver] track info not shown', e);
    }
  }

  // ---------------------------------------------------------------------------
  // 오차 측정 (재생에는 손대지 않는다)
  // ---------------------------------------------------------------------------
  function idleReason(el) {
    if (!el) return 'noelement';
    if (!sync) return 'nosync';                                    // /sync 응답을 못 받았다
    if (sync.delayMs < 0) return 'solo';                           // 폰이 지연을 지정하지 않았다
    if (clockSamples.length < MIN_CLOCK_SAMPLES) return 'clock';
    if (el.paused) return 'paused';
    if (el.readyState < 3) return 'buffering';                     // 재생할 데이터를 기다리는 중
    return null;
  }

  function measure() {
    const el = mediaElement();
    if (el && el !== watchedElement) {
      watchedElement = el;
      el.addEventListener('waiting', () => waitingCount++);
    }
    const reason = idleReason(el);
    if (reason) {
      status = reason;
      errorSamples = [];
      setTimeout(measure, MEASURE_MS);
      return;
    }
    status = 'ok';
    const nowMs = performance.now();
    watch(el, el.currentTime, nowMs, nowMs);
  }

  // 재생 위치가 position 에서 바뀌는 순간을 기다렸다가 오차를 잰다
  function watch(el, position, startMs, lastMs) {
    const nowMs = performance.now();
    if (lastMs !== startMs) maxTimerLagMs = Math.max(maxTimerLagMs, nowMs - lastMs - WATCH_MS);
    if (el.currentTime === position) {
      if (nowMs - startMs < WATCH_LIMIT_MS) {
        setTimeout(() => watch(el, position, startMs, nowMs), WATCH_MS);
        return;
      }
      errorSamples = [];  // 재생이 멈춰 있다: 전에 잰 값도 더는 맞지 않는다
    } else if (nowMs - lastMs <= MAX_WATCH_GAP_MS && !idleReason(el)) {
      const phoneNowMs = nowMs + clockOffsetMs().offset;
      // 지금 나오는 소리가 폰에서 캡처된 시각
      const capturedMs = sync.captureMs + (el.currentTime * 1000 - sync.mediaMs);
      errorSamples.push((phoneNowMs - capturedMs) - sync.delayMs);
      if (errorSamples.length > MAX_ERROR_SAMPLES) errorSamples.shift();
    }
    setTimeout(measure, MEASURE_MS);
  }

  // ---------------------------------------------------------------------------
  // LOAD: 폰 서버 주소를 얻고 조회를 시작한다. 요청 자체는 건드리지 않는다.
  // ---------------------------------------------------------------------------
  playerManager.setMessageInterceptor(
    cast.framework.messages.MessageType.LOAD,
    (request) => {
      try {
        const media = request.media || {};
        const newOrigin = new URL(media.contentUrl || media.contentId).origin;
        if (newOrigin !== origin) clockSamples = [];
        origin = newOrigin;
        sync = null;
        errorSamples = [];
        shownTrack = null;
        schedulePoll(0);
      } catch (e) {
        console.error('[AM-Receiver] LOAD without a usable URL', e);
        origin = null;
      }
      return request;
    }
  );

  measure();

  const options = new cast.framework.CastReceiverOptions();
  options.disableIdleTimeout = true;
  context.start(options);
  console.log('[AM-Receiver] measuring receiver started');
})();
