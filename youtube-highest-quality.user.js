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

  const RECHECK_INTERVAL = 60000;

  const TRACKED_HOSTS = [
    "google-analytics.com",
    "googletagmanager.com",
    "googleadservices.com",
    "googlesyndication.com",
    "doubleclick.net",
  ];
  const TRACKED_PATHS = [
    /^\/pagead\//,
    /^\/youtubei\/v1\/log_event\b/,
    /^\/youtubei\/v1\/att\/log\b/,
    /^\/api\/stats\//,
  ];

  const trackedUrl = (url) => {
    try {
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
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || "";
    if (trackedUrl(url)) return Promise.resolve(new Response(null, { status: 204 }));
    return nativeFetch(input, init);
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
  navigator.sendBeacon = (url) => (trackedUrl(url) ? true : nativeBeacon.call(navigator, url));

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

  const HIDDEN_SELECTORS = [
    "ytd-promoted-sparkles-web-renderer",
    "ytd-promoted-sparkles-text-renderer",
    "ytd-display-ad-renderer",
    "ytd-survey-renderer",
  ];

  const injectHideStyles = () => {
    if (!document.documentElement || document.getElementById("youtube-hide-styles")) return;
    const style = document.createElement("style");
    style.id = "youtube-hide-styles";
    style.textContent = HIDDEN_SELECTORS.map((selector) => `${selector} { display: none !important; }`).join("\n");
    (document.head || document.documentElement).appendChild(style);
  };

  let state = null;
  let busy = false;
  let navigating = false;
  let interaction = 0;
  let automaticInteraction = 0;
  let lastInteraction = -Infinity;
  let scrollInteraction = 0;
  let lastScrollInteraction = -Infinity;

  const restoreScroll = (position) => {
    if (scrollX !== position.x || scrollY !== position.y) {
      window.scrollTo({ left: position.x, top: position.y, behavior: "instant" });
    }
  };

  const interact = (action) => {
    const position = { x: scrollX, y: scrollY };
    const focused = document.activeElement;
    const revision = interaction;
    const scrollRevision = scrollInteraction;
    const url = location.href;
    const preservePosition = () => {
      if (navigating || location.href !== url || interaction !== revision ||
          scrollInteraction !== scrollRevision) return;
      if (focused instanceof HTMLElement && focused.isConnected &&
          !focused.closest("#movie_player") && document.activeElement !== focused) {
        focused.focus({ preventScroll: true });
      }
      restoreScroll(position);
    };
    automaticInteraction += 1;
    try {
      return action();
    } finally {
      preservePosition();
      setTimeout(preservePosition, 0);
      automaticInteraction -= 1;
    }
  };

  const click = (element) => interact(() => element.click());

  const visible = (element) =>
    element instanceof HTMLElement &&
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== "hidden";

  const items = (player) =>
    [...player.querySelectorAll(".ytp-settings-menu .ytp-menuitem")].filter(visible);

  const menuVisible = (player) =>
    [...player.querySelectorAll(".ytp-settings-menu")].some(visible);

  const playerInView = (player) => {
    const rect = player.getBoundingClientRect();
    const height = Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0);
    return rect.width > 0 && rect.height > 0 &&
      height >= Math.min(rect.height, innerHeight) / 2;
  };

  const qualityItems = (player) =>
    items(player)
      .filter((item) => item.getAttribute("role") === "menuitemradio")
      .filter((item) => item.getAttribute("aria-checked") === "true" ||
        (item.getAttribute("aria-disabled") !== "true" &&
          !item.classList.contains("ytp-menuitem-disabled")))
      .map((item) => {
        const match = item.textContent.match(/(\d{3,5})p\s*(\d{2,3})?/i);
        return {
          item,
          height: Number(match?.[1] || 0),
          fps: Number(match?.[2] || 0),
          premium: /premium|프리미엄/i.test(`${item.textContent} ${item.getAttribute("aria-label") || ""}`),
        };
      })
      .filter((option) => option.height > 0)
      .sort((a, b) => b.height - a.height || Number(b.premium) - Number(a.premium) || b.fps - a.fps);

  const videoKey = () => {
    const url = new URL(location.href);
    if (url.pathname === "/watch") return url.searchParams.get("v");
    return url.pathname.match(/^\/(?:embed|live)\/([^/]+)/)?.[1] || null;
  };

  const skipAd = (player) => {
    if (!player.classList.contains("ad-showing") && !player.classList.contains("ad-interrupting")) return;
    const button = [...player.querySelectorAll(".ytp-ad-skip-button, .ytp-ad-skip-button-modern")]
      .find((element) => visible(element));
    if (button) click(button);
  };

  const waitFor = async (read, valid, timeout = 1500) => {
    const deadline = performance.now() + timeout;
    while (valid() && performance.now() < deadline) {
      const result = read();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  };

  const closeMenu = async (player, settings, valid) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!valid()) return false;
    if (!menuVisible(player)) return true;
    click(settings);
    if (await waitFor(() => !menuVisible(player), valid, 500)) return true;
    if (!valid()) return false;
    const target = player.querySelector(".ytp-settings-menu") || settings;
    interact(() => target.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true,
    })));
    return Boolean(await waitFor(() => !menuVisible(player), valid, 500));
  };

  const openQuality = async (player, settings, valid) => {
    if (!valid()) return null;
    if (!menuVisible(player)) click(settings);
    const quality = await waitFor(() => {
      const available = qualityItems(player);
      if (available.length) return available;
      return items(player).find((item) => {
        if (item.getAttribute("aria-haspopup") !== "true") return false;
        const label = item.querySelector(".ytp-menuitem-label")?.textContent.trim();
        const value = item.querySelector(".ytp-menuitem-content")?.textContent || "";
        return /^(?:화질|quality)$/i.test(label || "") || /\d{3,5}p/i.test(value);
      });
    }, valid);
    if (!quality || !valid()) return null;
    if (Array.isArray(quality)) return quality;
    click(quality);
    return waitFor(() => {
      const available = qualityItems(player);
      return available.length ? available : null;
    }, valid);
  };

  const selectHighest = async () => {
    const key = videoKey();
    const player = document.querySelector("#movie_player");
    const video = player?.querySelector("video");
    if (busy || navigating || !key || !player || !video || document.hidden) return;
    if (!playerInView(player) || performance.now() - lastScrollInteraction < 2000) return;
    if (player.matches(".ad-showing, .ad-interrupting")) {
      skipAd(player);
      return;
    }

    if (!state || state.key !== key || state.player !== player || state.video !== video) {
      state = { key, player, video, passes: 0, next: 0, premiumRejected: false };
    }

    const alreadyOpen = menuVisible(player);
    if (alreadyOpen && !qualityItems(player).length) return;
    if ((!alreadyOpen && performance.now() < state.next) || video.readyState < 1) return;
    if (player.matches(".ad-showing, .ad-interrupting")) return;
    if (performance.now() - lastInteraction < 2000) return;

    const settings = player.querySelector(".ytp-settings-button");
    if (!visible(settings)) return;

    const current = state;
    const revision = interaction;
    const scrollRevision = scrollInteraction;
    const position = { x: scrollX, y: scrollY };
    const focused = document.activeElement;
    const valid = () =>
      !navigating &&
      state === current &&
      videoKey() === key &&
      player.isConnected &&
      player.querySelector("video") === video &&
      interaction === revision &&
      scrollInteraction === scrollRevision &&
      playerInView(player) &&
      !player.matches(".ad-showing, .ad-interrupting");

    busy = true;
    current.next = performance.now() + 2000;
    const hiddenMenus = alreadyOpen ? [] : [...player.querySelectorAll(".ytp-settings-menu")].map((menu) => ({
      menu,
      opacity: menu.style.getPropertyValue("opacity"),
      opacityPriority: menu.style.getPropertyPriority("opacity"),
      pointerEvents: menu.style.getPropertyValue("pointer-events"),
      pointerEventsPriority: menu.style.getPropertyPriority("pointer-events"),
    }));

    try {
      for (const { menu } of hiddenMenus) {
        menu.style.setProperty("opacity", "0", "important");
        menu.style.setProperty("pointer-events", "none", "important");
      }
      let options = await openQuality(player, settings, valid);
      if (!options || !valid()) return;

      let best = options.find((option) => !current.premiumRejected || !option.premium);
      if (!best) return;
      const selected = best.item.getAttribute("aria-checked") === "true";
      if (!selected) click(best.item);

      if (!selected) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (!valid()) return;
        if (!(await closeMenu(player, settings, valid))) return;
        options = await openQuality(player, settings, valid);
        if (!options || !valid()) return;
        const applied = options.some((option) =>
          option.premium === best.premium && option.height === best.height && option.fps === best.fps &&
          option.item.getAttribute("aria-checked") === "true",
        );
        if (!applied && best.premium) {
          current.premiumRejected = true;
          best = options.find((option) => !option.premium);
          if (!best) return;
          if (best.item.getAttribute("aria-checked") !== "true") click(best.item);
          await new Promise((resolve) => setTimeout(resolve, 250));
          if (!valid() || !(await closeMenu(player, settings, valid))) return;
          options = await openQuality(player, settings, valid);
          if (!options || !valid()) return;
          if (!options.some((option) => !option.premium && option.height === best.height &&
            option.item.getAttribute("aria-checked") === "true")) return;
        } else if (!applied) {
          return;
        }
      }
      current.passes += 1;
      current.next = performance.now() + RECHECK_INTERVAL;
    } finally {
      try {
        await closeMenu(player, settings, () => interaction === revision && player.isConnected);
      } finally {
        for (const { menu, opacity, opacityPriority, pointerEvents, pointerEventsPriority } of hiddenMenus) {
          if (opacity) menu.style.setProperty("opacity", opacity, opacityPriority);
          else menu.style.removeProperty("opacity");
          if (pointerEvents) menu.style.setProperty("pointer-events", pointerEvents, pointerEventsPriority);
          else menu.style.removeProperty("pointer-events");
        }
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (!navigating && videoKey() === key && interaction === revision &&
            scrollInteraction === scrollRevision) {
          if (focused instanceof HTMLElement && focused.isConnected &&
              !focused.closest("#movie_player") && document.activeElement !== focused) {
            focused.focus({ preventScroll: true });
          }
          restoreScroll(position);
        }
        busy = false;
      }
    }
  };

  const run = () => {
    void selectHighest().catch(() => {
      if (state) state.next = performance.now() + 5000;
    });
  };

  const trackInteraction = (event) => {
    if (automaticInteraction || !event.isTrusted || !(event.target instanceof Element)) return;
    if (!event.target.closest(".ytp-settings-button, .ytp-settings-menu")) return;
    interaction += 1;
    lastInteraction = performance.now();
  };

  const trackScrollInteraction = (event) => {
    if (automaticInteraction || !event.isTrusted) return;
    if (event.type === "pointermove" && !event.buttons) return;
    if (event.type === "keydown" &&
        !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Tab"].includes(event.key)) return;
    scrollInteraction += 1;
    lastScrollInteraction = performance.now();
  };

  document.addEventListener("wheel", trackScrollInteraction, { capture: true, passive: true });
  document.addEventListener("touchmove", trackScrollInteraction, { capture: true, passive: true });
  document.addEventListener("pointerdown", trackScrollInteraction, true);
  document.addEventListener("pointermove", trackScrollInteraction, { capture: true, passive: true });
  document.addEventListener("keydown", trackScrollInteraction, true);
  document.addEventListener("scroll", () => {
    if (!automaticInteraction) lastScrollInteraction = performance.now();
  }, { capture: true, passive: true });
  document.addEventListener("pointerdown", trackInteraction, true);
  document.addEventListener("keydown", trackInteraction, true);
  document.addEventListener("click", (event) => {
    if (automaticInteraction) return;
    trackInteraction(event);
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const item = event.target.closest('.ytp-menuitem[role="menuitemradio"]');
    const player = item?.closest("#movie_player");
    const settings = player?.querySelector(".ytp-settings-button");
    if (!settings) return;
    const revision = interaction;
    const key = videoKey();
    void closeMenu(player, settings, () =>
      interaction === revision && player.isConnected && videoKey() === key,
    ).then(() => {
      if (interaction !== revision || state?.key !== key) return;
      state.passes = 0;
      state.premiumRejected = false;
      state.next = performance.now() + 2000;
    }).catch(() => {});
  }, true);
  document.addEventListener("yt-navigate-start", () => {
    navigating = true;
    state = null;
  });
  document.addEventListener("yt-navigate-finish", () => {
    navigating = false;
    run();
  });
  document.addEventListener("loadedmetadata", run, true);
  document.addEventListener("loadeddata", run, true);
  document.addEventListener("playing", run, true);
  document.addEventListener("DOMContentLoaded", injectHideStyles);
  document.addEventListener("visibilitychange", run);
  setInterval(run, 2000);
  injectHideStyles();
  run();
})();
