/*
 * AudioMirroring 커스텀 Cast Web Receiver — 그룹 싱크 버전
 *
 * 폰은 캡처한 모든 소리를 "캡처 시각 + delay" 에 재생하도록 각 스피커에 요구한다.
 * AirPlay 스피커는 폰이 재생 시각을 직접 지정하고, Cast 는 이 리시버가 스스로 맞춘다.
 *
 * 폰의 GET /sync 응답:
 *   { nowUs, mediaUs, captureUs, delayUs }
 *   - nowUs     : 응답 시점의 폰 시계
 *   - mediaUs   : 스트림의 어느 재생 위치가
 *   - captureUs : 폰 시계로 언제 캡처된 소리인지
 *   - delayUs   : 캡처 후 재생까지 지켜야 할 지연. 음수면 조정하지 않는다(Cast 단독 재생)
 *
 * 동작:
 *   1) /sync 왕복 시간으로 폰 시계와 이 기기 시계의 차이를 구한다
 *   2) 지금 나오는 소리가 캡처 후 얼마나 지났는지 계산해 delay 와 비교한다
 *   3) 차이만큼 재생 속도를 올리거나 내려서 맞춘다 (seek 나 pause 는 쓰지 않는다)
 *   4) 상태(st)와 측정한 오차를 다음 /sync 요청의 query 로 폰에 알려 로그에 남긴다
 */

(function () {
  'use strict';

  const POLL_MS = 1000;           // 싱크 중 /sync 조회 주기
  const IDLE_POLL_MS = 5000;      // 조정 대상이 아닐 때 조회 주기
  const BURST_POLL_MS = 100;      // 시계 샘플이 모자랄 때 조회 주기
  const MIN_CLOCK_SAMPLES = 5;    // 이만큼 모이기 전에는 조정하지 않는다
  const MAX_CLOCK_SAMPLES = 30;   // 최근 N개 중 왕복이 가장 짧은 샘플을 믿는다

  const CONTROL_MS = 200;         // 보정 주기
  const DEADBAND_MS = 3;          // 이 안쪽이면 정속 재생
  const FINE_LIMIT_MS = 80;       // 이 안쪽은 미세 조정, 바깥은 큰 조정
  const FINE_MAX_RATE = 0.05;     // 미세 조정 최대 ±5%
  const COARSE_FAST_RATE = 2.0;   // 많이 늦을 때
  const COARSE_SLOW_RATE = 0.5;   // 많이 이를 때

  const context = cast.framework.CastReceiverContext.getInstance();
  const playerManager = context.getPlayerManager();

  let origin = null;      // 폰 HTTP 서버 주소 (LOAD 된 URL 에서 얻는다)
  let clockSamples = [];  // { rtt, offset }  offset = 폰 시계 - 이 기기 performance.now()
  let sync = null;        // 마지막 /sync 응답 (ms 단위)
  let lastErrMs = null;   // 마지막으로 계산한 오차. +면 이 스피커가 늦다
  let status = 'boot';    // 'ok' 또는 보정하지 않는 이유. 폰 로그에서 원인을 구분하는 데 쓴다
  let pollTimer = null;

  function mediaElement() {
    const player = document.querySelector('cast-media-player');
    return player && player.getMediaElement ? player.getMediaElement() : null;
  }

  // ---------------------------------------------------------------------------
  // 폰 시계 동기화 + 싱크 정보 조회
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
    if (lastErrMs !== null && el) {
      const ahead = el.buffered.length ? el.buffered.end(el.buffered.length - 1) - el.currentTime : 0;
      url += '&e=' + lastErrMs.toFixed(1) +
        '&r=' + el.playbackRate.toFixed(3) +
        '&rtt=' + clockOffsetMs().rtt.toFixed(1) +
        '&buf=' + ahead.toFixed(2);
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
        sync = {
          mediaMs: json.mediaUs / 1000,
          captureMs: json.captureUs / 1000,
          delayMs: json.mediaUs >= 0 ? json.delayUs / 1000 : -1,
        };
      })
      .catch(() => {
        // /sync 가 없는 폰(구버전)이거나 일시적 실패: 조정 없이 그냥 재생한다
        sync = null;
        // fetch 만 막힌 경우(HTTPS 페이지 → 폰 HTTP)를 폰 로그로 알 수 있게 이미지 요청으로 알린다
        new Image().src = origin + '/sync?st=fetchfail&t=' + Date.now();
      })
      .then(() => schedulePoll(nextPollDelay()));
  }

  // ---------------------------------------------------------------------------
  // 재생 속도 보정
  // ---------------------------------------------------------------------------
  function setRate(el, rate) {
    if (Math.abs(el.playbackRate - rate) > 0.001) el.playbackRate = rate;
  }

  function rateFor(errMs) {
    const abs = Math.abs(errMs);
    if (abs < DEADBAND_MS) return 1;
    if (abs > FINE_LIMIT_MS) return errMs > 0 ? COARSE_FAST_RATE : COARSE_SLOW_RATE;
    // 오차(초)만큼 속도를 바꾸면 약 1초에 걸쳐 수렴한다
    const delta = Math.min(FINE_MAX_RATE, abs / 1000);
    return errMs > 0 ? 1 + delta : 1 - delta;
  }

  function idleReason(el) {
    if (!el) return 'noelement';
    if (!sync) return 'nosync';                                    // /sync 응답을 못 받았다
    if (sync.delayMs < 0) return 'solo';                           // 폰이 지연을 지정하지 않았다
    if (clockSamples.length < MIN_CLOCK_SAMPLES) return 'clock';
    if (el.paused) return 'paused';
    return null;
  }

  function control() {
    const el = mediaElement();
    const reason = idleReason(el);
    if (reason) {
      status = reason;
      lastErrMs = null;
      if (el) setRate(el, 1);
      return;
    }
    status = 'ok';

    const phoneNowMs = performance.now() + clockOffsetMs().offset;
    // 지금 나오는 소리가 폰에서 캡처된 시각
    const capturedMs = sync.captureMs + (el.currentTime * 1000 - sync.mediaMs);
    lastErrMs = (phoneNowMs - capturedMs) - sync.delayMs;
    setRate(el, rateFor(lastErrMs));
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
        lastErrMs = null;
        schedulePoll(0);
      } catch (e) {
        console.error('[AM-Receiver] LOAD without a usable URL', e);
        origin = null;
      }
      return request;
    }
  );

  setInterval(control, CONTROL_MS);

  const options = new cast.framework.CastReceiverOptions();
  options.disableIdleTimeout = true;
  context.start(options);
  console.log('[AM-Receiver] sync receiver started');
})();
