(() => {
  function safeStorageGet(key) {
    try {
      return window.localStorage ? window.localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(key, value);
      }
    } catch {
      // Ignore storage errors (private mode / disabled storage / quota exceeded).
    }
  }

  function isTrustedOrigin(rawOrigin) {
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.protocol === "https:") return true;
      const host = parsed.hostname.toLowerCase();
      return (
        parsed.protocol === "http:" &&
        (host === "localhost" ||
          host === "127.0.0.1" ||
          host === "::1" ||
          host === "[::1]")
      );
    } catch {
      return false;
    }
  }

  const origin = window.location.origin;
  const trustedOrigin = isTrustedOrigin(origin) ? origin : "https://downtime.9ba.in";
  const baseLabel = document.getElementById("baseUrlLabel");
  if (baseLabel) {
    baseLabel.textContent = trustedOrigin;
  }

  // Replace placeholder base URLs dynamically:
  // - Read examples follow the current trusted origin.
  // - Write examples stay on the isolated local default unless explicitly overridden.
  const pres = document.querySelectorAll(".code-pre");
  for (const pre of pres) {
    pre.textContent = pre.textContent.replaceAll("__BASE_URL__", trustedOrigin);
  }

  // Theme support
  const themeToggle = document.getElementById("themeToggle");
  function applyTheme(theme) {
    const effective =
      theme ||
      (window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light");
    document.documentElement.setAttribute("data-theme", effective);
    if (themeToggle) {
      themeToggle.textContent = effective === "dark" ? "浅色" : "深色";
    }
  }
  applyTheme(safeStorageGet("dt_theme") || "");
  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-theme");
      const next = current === "dark" ? "light" : "dark";
      safeStorageSet("dt_theme", next);
      applyTheme(next);
    });
  }

  const toast = document.getElementById("toast");
  let toastTimer = null;
  function showToast(msg) {
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 2000);
  }

  const copyButtons = document.querySelectorAll("[data-copy-target]");
  for (const btn of copyButtons) {
    btn.addEventListener("click", async () => {
      const targetId = btn.getAttribute("data-copy-target");
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target) return;
      try {
        await navigator.clipboard.writeText(target.textContent || "");
        const prev = btn.textContent;
        btn.textContent = "已复制";
        showToast("已复制到剪贴板");
        setTimeout(() => {
          btn.textContent = prev;
        }, 1600);
      } catch {
        showToast("复制失败，请手动选中复制");
      }
    });
  }
})();
