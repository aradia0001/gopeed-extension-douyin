(function () {
  const shortHost = "v.douyin.com";
  const desktopHost = "www.douyin.com";
  const videoPath = /^\/(?:share\/)?video\/(\d{16,20})\/?$/;
  const videoIdPattern = /^\d{16,20}$/;
  const redirects = new Set([301, 302, 303, 307, 308]);

  function secureUrl(value, base) {
    try {
      const url = new URL(value, base);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port) {
        return url;
      }
    } catch (_) {
      // Invalid URLs are handled with the same message as unsupported links.
    }
    return null;
  }

  function canonicalUrl(id) {
    return "https://" + desktopHost + "/video/" + id;
  }

  function parsePageLink(value, base) {
    const url = secureUrl(value, base);
    if (!url) return null;

    const host = url.hostname;
    if (host === shortHost && /^\/[A-Za-z0-9_-]{1,64}\/?$/.test(url.pathname)) {
      return { short: url.origin + url.pathname };
    }
    if (host !== desktopHost && host !== "douyin.com" &&
        host !== "www.iesdouyin.com" && host !== "iesdouyin.com") {
      return null;
    }

    const match = videoPath.exec(url.pathname);
    if (match) return { id: match[1] };
    if (host !== desktopHost) return null;
    if (!/^\/(?:user\/[^/]+|jingxuan|discover)\/?$/.test(url.pathname)) return null;

    const modalId = url.searchParams.get("modal_id");
    return videoIdPattern.test(modalId || "") ? { id: modalId } : null;
  }

  async function resolveShortLink(start) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 5500);
    let next = start;
    try {
      for (let hop = 0; hop < 4; hop++) {
        const response = await fetch(next, {
          redirect: "manual",
          credentials: "omit",
          signal: timeout.signal,
        });
        const location = redirects.has(response.status) && response.headers.get("location");
        if (!location) break;
        const target = parsePageLink(location, next);
        if (!target) break;
        if (target.id) return target.id;
        next = target.short;
      }
    } catch (_) {
      // Preserve a readable error and keep external URLs out of extension logs.
    } finally {
      clearTimeout(timer);
      timeout.abort();
    }
    throw new MessageError("抖音分享链接未能打开，请试试对应的作品页链接。");
  }

  // Runs inside the extension's own WebView when the public page loads.
  function observePlayback() {
    if (location.origin !== "https://www.douyin.com") return;
    const pageMatch = /^\/video\/(\d{16,20})\/?$/.exec(location.pathname);
    if (!pageMatch) return;
    const id = pageMatch[1];
    const detailPath = "/aweme/v1/web/aweme/detail";

    function isDetailRequest(address) {
      try {
        const target = new URL(address, location.href);
        return target.protocol === "https:" &&
          !target.username &&
          !target.password &&
          !target.port &&
          /(?:^|\.)douyin\.com$/i.test(target.hostname) &&
          (target.pathname === detailPath || target.pathname === detailPath + "/");
      } catch (_) {
        return false;
      }
    }

    function readPlaybackAddresses(source) {
      const addresses = new Set();
      function append(source, depth = 0) {
        if (!source || depth > 4 || addresses.size >= 15) return;
        if (typeof source === "string") {
          try {
            const address = new URL(source, location.href);
            if (/^(?:https:)?\/\//i.test(source) && address.protocol === "https:") {
              addresses.add(address.href);
            }
          } catch (_) {}
        } else if (Array.isArray(source)) {
          for (const value of source.slice(0, 12)) append(value, depth + 1);
        } else if (typeof source === "object") {
          for (const field of ["url_list", "urlList", "url", "src"]) {
            append(source[field], depth + 1);
          }
        }
      }

      append(source);
      return [...addresses];
    }

    function acceptDetail(body) {
      const detail = body && body.aweme_detail;
      if (!detail || String(detail.aweme_id) !== id || !detail.video) return;
      const video = detail.video;
      const variants = [];
      function add(addr, rate, h264) {
        if (!addr) return;
        const urls = readPlaybackAddresses(addr);
        if (!urls.length) return;
        const width = Number(addr.width || rate.width || 0);
        const height = Number(addr.height || rate.height || 0);
        const gear = /(?:^|_)([0-9]{3,4})(?:p|_|$)/i.exec(rate.gear_name || rate.gearName || "");
        variants.push({
          urls, width, height, tier: gear ? Number(gear[1]) : Math.min(width, height),
          bitrate: Number(rate.bit_rate || rate.bitRate || 0), h264,
        });
      }
      const rates = video.bit_rate || video.bitRate;
      if (Array.isArray(rates)) {
        for (const rate of rates.slice(0, 64)) {
          if (!rate || rate.is_dash || rate.isDash || (rate.format && rate.format !== "mp4")) continue;
          add(rate.play_addr || rate.playAddr, rate,
            !(rate.is_h265 || rate.is_bytevc1 || rate.isH265 || rate.isBytevc1));
        }
      }
      add(video.play_addr_h264 || video.playAddrH264, {}, true);
      add(video.play_addr || video.playAddr, {}, false);
      if (variants.length) {
        // Keep only fields needed for this download. The response stays on the page.
        window.__gopeedDouyinPlayback = { id, title: detail.desc, variants };
      }
    }

    const originalFetch = window.fetch;
    window.fetch = function (...args) {
      return originalFetch.apply(this, args).then((response) => {
        if (response.ok && isDetailRequest(response.url)) {
          response.clone().json().then(acceptDetail, () => {}).catch(() => {});
        }
        return response;
      });
    };

    const requestUrls = new WeakMap();
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (...args) {
      requestUrls.set(this, args[1]);
      return originalOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (isDetailRequest(requestUrls.get(this))) {
        this.addEventListener("load", () => {
          if (this.status !== 200 || !isDetailRequest(this.responseURL)) return;
          try {
            acceptDetail(this.responseType === "json" ? this.response : JSON.parse(this.responseText));
          } catch (_) {}
        }, { once: true });
      }
      return originalSend.apply(this, args);
    };
  }

  async function readPlayback(webview, id) {
    let page;
    try {
      page = await webview.open({ headless: true, title: "抖音视频下载" });
      await page.addInitScript("(" + observePlayback.toString() + ")()");
      await page.goto(canonicalUrl(id), { waitUntil: "domcontentloaded", timeoutMs: 12000 });

      for (let attempt = 0; attempt < 18; attempt++) {
        const view = await page.execute(() => ({
          origin: location.origin,
          path: location.pathname,
          playback: window.__gopeedDouyinPlayback || null,
        }));
        const match = videoPath.exec(view.path);
        if (view.origin !== "https://" + desktopHost || !match || match[1] !== id) {
          break;
        }
        if (view.playback && view.playback.id === id && Array.isArray(view.playback.variants)) {
          return view.playback;
        }
        if (attempt < 17) await new Promise((resolve) => setTimeout(resolve, 450));
      }
    } catch (_) {
      // A page that cannot load and a page with no public playback data both fail here.
    } finally {
      if (page) {
        try { await page.close(); } catch (_) {}
      }
    }
    throw new MessageError("没有读到这条公开作品的视频。请确认链接有效，且退出抖音账号后也能播放。");
  }

  function mediaLink(value, base) {
    const url = secureUrl(value, base);
    if (!url) return null;
    const cdn = /(?:^|\.)(?:douyinvod\.com|douyincdn\.com)$/i.test(url.hostname);
    const player = url.hostname === desktopHost && /^\/aweme\/v\d+\/play\/?$/.test(url.pathname);
    return (cdn || player) ? url.href : null;
  }

  async function mediaPrefixIsMp4(stream) {
    if (!stream || typeof stream.getReader !== "function") return false;
    const reader = stream.getReader();
    const prefix = [];
    try {
      while (prefix.length < 12) {
        const { value, done } = await reader.read();
        if (done) return false;
        for (const byte of value.subarray(0, 12 - prefix.length)) prefix.push(byte);
      }
      const boxSize = prefix[0] * 0x1000000 + prefix[1] * 0x10000 + prefix[2] * 0x100 + prefix[3];
      return boxSize >= 12 && String.fromCharCode(...prefix.slice(4, 8)) === "ftyp";
    } finally {
      try { await reader.cancel(); } catch (_) {}
    }
  }

  async function checkMedia(start, referer, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let url = start;
    try {
      for (let hop = 0; hop < 3; hop++) {
        const response = await fetch(url, {
          redirect: "manual",
          credentials: "omit",
          signal: controller.signal,
          headers: { Referer: referer, Range: "bytes=0-63" },
        });
        if (redirects.has(response.status)) {
          const location = response.headers.get("location");
          if (response.body) await response.body.cancel();
          url = location && mediaLink(location, url);
          if (!url) return null;
          continue;
        }
        if ((response.status !== 200 && response.status !== 206) ||
            !await mediaPrefixIsMp4(response.body)) return null;
        const totalLength = response.status === 206
          ? /\/(\d+)$/.exec(response.headers.get("content-range") || "")?.[1]
          : response.headers.get("content-length");
        const bytes = Number(totalLength);
        return { url, size: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0 };
      }
    } catch (_) {
      // Another official media address can still be tried.
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    return null;
  }

  function fileTitle(value) {
    if (typeof value !== "string") return "抖音视频";
    const safe = value.replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
      .replace(/\s+/g, " ").replace(/^[ .]+|[ .]+$/g, "");
    return [...safe].slice(0, 70).join("").trim() || "抖音视频";
  }

  function qualityGroups(variants) {
    const groups = new Map();
    const seen = new Set();
    for (const v of variants) {
      const tier = Number.isInteger(v.tier) && v.tier > 0 && v.tier <= 9999 ? v.tier : 0;
      for (const raw of v.urls.slice(0, 15)) {
        const url = mediaLink(raw);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        if (!groups.has(tier)) groups.set(tier, []);
        groups.get(tier).push({ ...v, url });
      }
    }
    for (const group of groups.values()) {
      group.sort((a, b) => Number(b.h264) - Number(a.h264) || b.bitrate - a.bitrate);
    }
    return groups;
  }

  function label(tier) {
    return tier ? tier + "P" : "原播放地址（档位未知）";
  }

  gopeed.events.onResolve(async (ctx) => {
    const deadline = Date.now() + 55000;
    const target = parsePageLink(ctx.req.url);
    if (!target) throw new MessageError("请粘贴一条国内抖音的 HTTPS 视频链接。");
    const webview = gopeed.runtime && gopeed.runtime.webview;
    if (!webview || !webview.isAvailable()) {
      throw new MessageError("需要支持内置网页的 Gopeed 2.0 或更新版本。");
    }

    const id = target.id || await resolveShortLink(target.short);
    const playback = await readPlayback(webview, id);
    const referer = canonicalUrl(id);
    const groups = qualityGroups(playback.variants);
    const tiers = [...groups.keys()].sort((a, b) => b - a);
    const quality = gopeed.settings?.quality || "auto";
    const auto = quality === "auto";
    const available = tiers.map(label).join("、") || "无";
    const selected = tiers.filter(t => auto || (t && String(t) === quality));
    if (!auto && !selected.length) {
      throw new MessageError("指定画质不可用。可选档位：" + available + "。请重新选择。");
    }
    // Share the remaining event time across tiers, reserving time for lower ones.
    for (const [index, tier] of selected.entries()) {
      const remaining = deadline - Date.now();
      const until = Date.now() + Math.floor(remaining / (selected.length - index));
      for (const v of groups.get(tier).slice(0, 4)) {
        const timeoutMs = Math.min(3500, until - Date.now());
        if (timeoutMs < 1) break;
        const media = await checkMedia(v.url, referer, timeoutMs);
        if (!media) continue;
        const downgraded = auto && tier < tiers[0];
        const dimensions = v.width && v.height ? " " + v.width + "x" + v.height : "";
        const suffix = tier || downgraded
          ? " [" + (downgraded ? "自动降档 " : "") + label(tier) + dimensions + "]" : "";
        const filename = fileTitle(playback.title) + " [" + id + "]" + suffix + ".mp4";
        ctx.res = {
          name: filename,
          files: [{
            name: filename, size: media.size,
            req: {
              url: media.url, extra: { header: { Referer: referer } },
            },
          }],
        };
        return;
      }
    }
    throw new MessageError(auto ? "所有可尝试的画质均失败，请稍后重试。"
      : "指定画质的地址检查失败。页面提供：" + available + "。请重新选择。");
  });
})();
