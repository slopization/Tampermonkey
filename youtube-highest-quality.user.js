// ==UserScript==
// @name         YouTube 최고 화질 자동 선택
// @namespace    local.youtube.highest-quality
// @author       slopization
// @version      1.1.0
// @description  최고 화질을 자동 선택하고 광고와 텔레메트리 요청을 제거합니다.
// @match        https://www.youtube.com/*
// @match        https://youtube.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(() => {
  "use strict";

  const HIGHEST_QUALITY = 4320;
  const PREFERENCE_LIFETIME = 31104000000;
  const SKIP_INTERVAL = 250;
  const MENU_SETTLE_DELAY = 100;

  const SKIP_BUTTONS = ".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern";
  const WATCH_PATH = /^\/(?:watch$|(?:embed|live)\/[^/])/;

  const TRACKED_HINT =
    /google-analytics|googletagmanager|googleadservices|googlesyndication|doubleclick|\/pagead\/|\/log_event|\/att\/log|\/api\/stats\//i;
  const TRACKED_HOSTS = [
    "google-analytics.com",
    "googletagmanager.com",
    "googleadservices.com",
    "googlesyndication.com",
    "doubleclick.net",
  ];
  const ATTESTATION_PATH = /\/youtubei\/v1\/att\/log\b/;
  const TRACKED_PATHS = [
    /^\/pagead\//,
    /^\/youtubei\/v1\/log_event\b/,
    /^\/youtubei\/v1\/att\/log\b/,
    /^\/api\/stats\//,
  ];

  const trackedUrl = (url) => {
    try {
      if (!TRACKED_HINT.test(url)) return false;
      const parsed = new URL(url, location.href);
      const host = parsed.hostname;
      if (TRACKED_HOSTS.some((base) => host === base || host.endsWith(`.${base}`))) return true;
      return TRACKED_PATHS.some((pattern) => pattern.test(parsed.pathname));
    } catch {
      return false;
    }
  };

  const nativeFetch = window.fetch;
  window.fetch = (input, init) => {
    const url = input?.url ?? input;
    if (!trackedUrl(url)) return nativeFetch(input, init);
    return Promise.resolve(ATTESTATION_PATH.test(url)
      ? Response.json({}, { status: 400 })
      : new Response(null, { status: 204 }));
  };

  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.youtubeTracked = trackedUrl(url);
    return nativeOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    if (this.youtubeTracked) return;
    return nativeSend.apply(this, args);
  };

  const nativeBeacon = navigator.sendBeacon;
  navigator.sendBeacon = (url, data) => (trackedUrl(url) ? true : nativeBeacon.call(navigator, url, data));

  const ignoreTrackedSource = (prototype) => {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "src");
    Object.defineProperty(prototype, "src", {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set: function (value) {
        if (trackedUrl(value)) return;
        descriptor.set.call(this, value);
      },
    });
  };
  ignoreTrackedSource(HTMLImageElement.prototype);
  ignoreTrackedSource(HTMLScriptElement.prototype);

  const hiddenStyles = new CSSStyleSheet();
  hiddenStyles.replaceSync(`
    ytd-promoted-sparkles-web-renderer,
    ytd-promoted-sparkles-text-renderer,
    ytd-display-ad-renderer,
    ytd-survey-renderer { display: none !important; }
  `);
  document.adoptedStyleSheets.push(hiddenStyles);

  let player = null;
  let requestedOption = "";
  let skipTimer = 0;

  const visible = (element) => Boolean(element?.checkVisibility({ visibilityProperty: true }));

  const adShowing = () => player.classList.contains("ad-showing");

  const watching = () => !document.hidden && WATCH_PATH.test(location.pathname);

  const rememberHighest = () => {
    const creation = Date.now();
    const data = JSON.stringify({ quality: HIGHEST_QUALITY, previousQuality: HIGHEST_QUALITY });
    try {
      localStorage.setItem("yt-player-quality",
        JSON.stringify({ data, expiration: creation + PREFERENCE_LIFETIME, creation }));
    } catch {
      return;
    }
  };

  const highestOption = (options) => {
    let highest = null;
    let highestRank = 0;
    for (const option of options) {
      const match = option.isPlayable && option.qualityLabel?.match(/(\d{3,5})p\s*(\d{2,3})?/i);
      if (!match) continue;
      const premium = /premium|프리미엄/i.test(option.qualityLabel);
      const rank = Number(match[1]) * 10000 + Number(premium) * 1000 + Number(match[2] || 0);
      if (rank > highestRank) {
        highest = option;
        highestRank = rank;
      }
    }
    return highest;
  };

  const skipAd = () => {
    if (!watching() || !adShowing() || ![...player.querySelectorAll(SKIP_BUTTONS)].some(visible)) return;
    const video = player.querySelector("video");
    if (Number.isFinite(video?.duration)) video.currentTime = video.duration;
  };

  const trackAd = () => {
    if (adShowing() === Boolean(skipTimer)) return;
    if (skipTimer) {
      clearInterval(skipTimer);
      skipTimer = 0;
      selectHighest();
    } else {
      skipTimer = setInterval(skipAd, SKIP_INTERVAL);
      skipAd();
    }
  };
  const adObserver = new MutationObserver(trackAd);

  const findPlayer = () => {
    if (player?.isConnected) return player;
    const found = document.getElementById("movie_player");
    if (!found) return null;
    player = found;
    adObserver.disconnect();
    adObserver.observe(player, { attributeFilter: ["class"] });
    trackAd();
    return player;
  };

  const selectHighest = () => {
    if (!watching() || !findPlayer()?.getAvailableQualityData || adShowing()) return;
    const highest = highestOption(player.getAvailableQualityData());
    if (!highest) return;
    const { quality, qualityLabel, formatId } = highest;
    const option = `${player.getVideoData().video_id} ${qualityLabel}`;
    if (player.getPreferredQuality() === quality &&
        (!formatId || requestedOption === option || player.getPlaybackQualityLabel() === qualityLabel)) return;
    requestedOption = option;
    player.setPlaybackQualityRange(quality, quality, formatId);
  };

  const settleMenu = () => {
    if (!findPlayer()) return;
    const menu = player.querySelector(".ytp-settings-menu");
    const choicesOpen = menu?.querySelector('.ytp-panel:last-child .ytp-menuitem[role="menuitemradio"]');
    if (visible(menu) && !choicesOpen) player.querySelector(".ytp-settings-button")?.click();
    requestedOption = "";
    selectHighest();
    rememberHighest();
  };

  for (const type of ["loadedmetadata", "playing"]) {
    document.addEventListener(type, selectHighest, true);
  }
  document.addEventListener("yt-navigate-finish", selectHighest);
  document.addEventListener("visibilitychange", selectHighest);
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('#movie_player .ytp-menuitem[role="menuitemradio"]')) {
      setTimeout(settleMenu, MENU_SETTLE_DELAY);
    }
  }, true);

  rememberHighest();
  selectHighest();
})();
