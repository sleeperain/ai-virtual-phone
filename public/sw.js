const CACHE_VERSION = "ai-phone-pwa-v15";
const STATIC_CACHE = `${CACHE_VERSION}-static`;
const RUNTIME_CACHE = `${CACHE_VERSION}-runtime`;

// 导航请求等网络的时长上限。超过就走缓存。
//
// 为什么必须有这个上限：APK 与手机浏览器在信号不稳时（2G 回落、地铁、电梯）
// fetch 不报错也不返回，能挂到几十秒，这期间用户看到的是一整片空白。
// 宁可早一点把上次的页面拿出来，也不要让人对着白屏等。
const NAVIGATION_NETWORK_TIMEOUT_MS = 4000;

// 缺一个就装不上的那几个：离线时全靠它们。
const CRITICAL_URLS = [
  "/",
  "/icon-192.png",
  "/icon-512.png",
];

// 尽力而为的那几个。
//
// ⚠️ 这两组必须分开：`cache.addAll` 是「一个失败，整批失败」，而 install 一旦
// 抛错，**Service Worker 就装不上**——离线能力整个没有（比缓存了旧页面糟得多）。
// /manifest.webmanifest 是动态路由（app/manifest.webmanifest/route.ts），
// 比静态文件更容易因为部署状态而失败，绝不能让它连累整个安装。
// layout.tsx 里 <link rel="manifest"> 指向的是这个路由，不是 /manifest.json，
// 以前只预缓存了后者，等于缓存了一份没人用的文件。
const BEST_EFFORT_URLS = [
  "/manifest.webmanifest",
  "/manifest.json",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then(async (cache) => {
        await cache.addAll(CRITICAL_URLS);
        await Promise.all(
          BEST_EFFORT_URLS.map((url) => cache.add(url).catch(() => {}))
        );
      })
      .then(() => self.skipWaiting())
      .catch((error) => {
        // 关键资源都没拿到时不要硬失败：装一个空的 SW 也比没有强——
        // 有 SW 才谈得上下次联网时把壳补回来，也才有 activate 里的重取逻辑。
        console.warn("[SW] precache failed, installing anyway:", error);
        return self.skipWaiting();
      })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => !key.startsWith(CACHE_VERSION))
          .map((key) => caches.delete(key))
      ))
      // 刷新预缓存的 "/" 快照：它是离线导航的最终兜底，若停留在旧部署版本，
      // 引用的旧 hash CSS/JS 已 404，会渲染出无样式页面（文字堆在左上角）。
      .then(() => caches.open(STATIC_CACHE))
      .then((cache) => cache.add(new Request("/", { cache: "reload" })).catch(() => {}))
      .then(() => self.clients.claim())
  );
});

function isCacheableRequest(request) {
  if (request.method !== "GET") return false;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/api/")) return false;
  if (url.pathname.startsWith("/_next/static/")) return true;
  return ["font", "image", "script", "style", "worker"].includes(request.destination);
}

/**
 * 等 promise，超时就抛。只用来看门导航请求，不干预 fetch 本身。
 * 注意：超时后那个 fetch 仍在后台跑完（浏览器不允许从外部取消），
 * 结果会落到 HTTP 缓存里，下次命中时照样是新的。
 */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

// 连缓存都没有时的兜底页。纯内联、不引用任何外部资源——
// 断网时任何 <link>/<script> 都会失败，引用它们等于再白一次。
// 只讲一件事：你的数据在本机，网络回来就好。
const OFFLINE_FALLBACK_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>离线</title>
<style>
html,body{margin:0;height:100%;background:#10131f;color:#e8e8ef;
font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",system-ui,sans-serif}
.wrap{height:100%;display:flex;align-items:center;justify-content:center;padding:0 32px}
.box{max-width:300px;text-align:center}
h1{font-size:17px;font-weight:600;margin:0 0 12px}
p{font-size:13px;line-height:1.8;opacity:.72;margin:0 0 22px}
button{appearance:none;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.08);
color:inherit;font:inherit;font-size:14px;padding:10px 28px;border-radius:20px;cursor:pointer}
button:active{transform:scale(.96)}
</style></head>
<body><div class="wrap"><div class="box">
<h1>现在没有网络</h1>
<p>页面这次没能加载出来。你的聊天记录和角色都保存在这台设备上，没有丢。</p>
<button onclick="location.reload()">重试</button>
</div></div></body></html>`;

function offlineFallbackResponse() {
  return new Response(OFFLINE_FALLBACK_HTML, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

async function networkFirst(request) {
  const cache = await caches.open(RUNTIME_CACHE);
  try {
    const response = await withTimeout(fetch(request), NAVIGATION_NETWORK_TIMEOUT_MS);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (error) {
    // 顺序有讲究：先找这个 URL 自己的缓存（可能是深链），再退到 "/" 的壳。
    const cached = await cache.match(request);
    if (cached) return cached;
    const fallback = await caches.match("/");
    if (fallback) return fallback;
    // 真正的一次性安装（从没联网跑过）：连壳都没有，别把浏览器的
    // 「无法访问此网站」丢给用户，给一张能看懂、能重试的页面。
    return offlineFallbackResponse();
  }
}

// 静态资源（字体/图片/脚本/样式/模型）用 cache-first：命中缓存直接返回，
// 不再每次都在后台把整份文件重新拉一遍校验。字体动辄 7~24MB，旧的
// stale-while-revalidate 会持续重下，是带宽爆掉的主因之一。
// 需要更新缓存内容时，升 CACHE_VERSION 即可让旧缓存在 activate 时清空。
async function cacheFirst(request) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) cache.put(request, response.clone());
  return response;
}

// 离线推送：App 被杀后由系统唤起 SW 弹通知。payload 由服务端 JSON 编码。
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (error) {
    data = { body: event.data ? event.data.text() : "" };
  }
  const declarative = data.web_push === 8030 && data.notification && typeof data.notification === "object"
    ? data.notification
    : null;
  const notificationData = declarative && declarative.data && typeof declarative.data === "object"
    ? declarative.data
    : data;
  const title = (declarative && declarative.title) || data.title || "小手机";
  event.waitUntil((async () => {
    if (notificationData.type === "chat_outbox") {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const visible = windows.filter((client) => client.visibilityState === "visible");
      if (visible.length > 0) {
        visible.forEach((client) => client.postMessage({ type: "push_outbox_ready" }));
        return;
      }
    }
    // 来电推送：页面可见时直接进页面振铃（来电横幅），不弹系统通知
    if (notificationData.type === "incoming_call") {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const visible = windows.filter((client) => client.visibilityState === "visible");
      if (visible.length > 0) {
        visible.forEach((client) => client.postMessage({
          type: "incoming_call_push",
          sessionId: notificationData.sessionId || "",
          callTs: notificationData.callTs || 0,
        }));
        visible.forEach((client) => client.postMessage({ type: "push_outbox_ready" }));
        return;
      }
    }
    await self.registration.showNotification(title, {
      body: (declarative && declarative.body) || data.body || "",
      icon: (declarative && declarative.icon) || data.icon || "/icon-192.png",
      badge: (declarative && declarative.badge) || "/icon-192.png",
      tag: (declarative && declarative.tag) || data.tag || `push-${Date.now()}`,
      data: {
        url: (declarative && declarative.navigate) || notificationData.url || "/",
        type: notificationData.type || "",
        commandId: notificationData.commandId || "",
        sessionId: notificationData.sessionId || "",
        callTs: notificationData.callTs || 0,
      },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const notificationData = event.notification.data || {};
  const targetUrl = notificationData.url || "/";
  if (notificationData.type === "shortcut_command") {
    // iOS silently ignores custom URL schemes passed to clients.openWindow().
    event.waitUntil((async () => {
      const absoluteUrl = new URL(targetUrl, self.location.origin).href;
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // 有活窗口：不导航（navigate 会杀掉 SPA，回来一片空白、进行中的生成全断）。
      // 交给页面自己 location 到 /shortcut-run——302 到 shortcuts:// 属于外部 App
      // 启动，WebKit 不会卸载当前页面，聊天界面与本地生成原地保留。
      for (const client of windows) {
        if ("focus" in client) {
          client.postMessage({ type: "run_shortcut", url: absoluteUrl });
          return client.focus();
        }
      }
      // App 已被杀：没有页面可保，开新窗口走 /shortcut-run 跳转
      return self.clients.openWindow(absoluteUrl);
    })());
    return;
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          if (notificationData.type === "chat_outbox") {
            client.postMessage({ type: "push_outbox_ready" });
          }
          if (notificationData.type === "incoming_call") {
            // 有活窗口：不导航（会杀掉 SPA），交给页面弹来电横幅 + 合并 outbox
            client.postMessage({
              type: "incoming_call_push",
              sessionId: notificationData.sessionId || "",
              callTs: notificationData.callTs || 0,
            });
            client.postMessage({ type: "push_outbox_ready" });
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request));
    return;
  }
  if (isCacheableRequest(request)) {
    event.respondWith(cacheFirst(request));
  }
});
