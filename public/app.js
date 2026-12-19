(() => {
  const PAGE_SIZE = 100;

  const STATUS_META = {
    resolved: { label: "已恢复", cls: "badge-status-resolved", pulse: false },
    partial: { label: "部分恢复", cls: "badge-status-partial", pulse: false },
    ongoing: { label: "持续中", cls: "badge-status-ongoing", pulse: true },
    unknown: { label: "未知", cls: "badge-status-unknown", pulse: false }
  };

  const PRECISION_LABELS = {
    minute: "",
    hour: "约整点",
    day: "仅日期",
    approximate: "约计",
    first_report: "首报时间",
    unknown: "时间未知"
  };

  const SOURCE_TYPE_LABELS = {
    official_postmortem: "官方复盘",
    status_page: "状态页",
    media: "媒体报道",
    third_party: "第三方记录"
  };

  const ROOT_CAUSE_STATUS_LABELS = {
    confirmed: "已确认",
    preliminary: "初步说明",
    unknown: "待公布 / 未知"
  };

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

  const state = {
    q: "",
    year: "",
    provider: "",
    category: "",
    status: "",
    duration_basis: "",
    merged_only: false,
    nextCursor: null,
    loadedRevision: null,
    staleRevision: null,
    total: 0,
    incidents: [],
    meta: null,
    tz: safeStorageGet("dt_tz") === "local" ? "local" : "utc",
    theme: safeStorageGet("dt_theme") || "",
    loading: false,
    hasError: false,
    requestSeq: 0,
    abortController: null
  };

  const els = {
    tzToggle: document.getElementById("tzToggle"),
    themeToggle: document.getElementById("themeToggle"),
    kpiTotal: document.getElementById("kpiTotal"),
    kpiTotalSub: document.getElementById("kpiTotalSub"),
    kpiActive: document.getElementById("kpiActive"),
    kpiActiveSub: document.getElementById("kpiActiveSub"),
    kpiMerged: document.getElementById("kpiMerged"),
    kpiUpdated: document.getElementById("kpiUpdated"),
    kpiRevision: document.getElementById("kpiRevision"),
    searchInput: document.getElementById("searchInput"),
    searchClear: document.getElementById("searchClear"),
    providerSelect: document.getElementById("providerSelect"),
    statusSelect: document.getElementById("statusSelect"),
    basisSelect: document.getElementById("basisSelect"),
    mergedOnlyCheck: document.getElementById("mergedOnlyCheck"),
    resetFilters: document.getElementById("resetFilters"),
    yearPills: document.getElementById("yearPills"),
    categoryPills: document.getElementById("categoryPills"),
    resultSummary: document.getElementById("resultSummary"),
    timelineRoot: document.getElementById("timelineRoot"),
    updateBanner: document.getElementById("updateBanner"),
    updateBannerText: document.getElementById("updateBannerText"),
    updateRefreshBtn: document.getElementById("updateRefreshBtn"),
    loadMoreWrap: document.getElementById("loadMoreWrap"),
    loadMoreBtn: document.getElementById("loadMoreBtn"),
    toast: document.getElementById("toast")
  };

  let toastTimer = null;
  let searchDebounce = null;

  function showToast(msg) {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.classList.remove("visible");
    }, 2200);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function safeExternalUrl(raw) {
    if (typeof raw !== "string") return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.href;
      }
      return null;
    } catch {
      return null;
    }
  }

  function formatMinutes(minutes) {
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) {
      return null;
    }
    if (minutes === 0) return "不足 1 分钟";
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const mins = minutes % 60;
    const parts = [];
    if (days > 0) parts.push(`${days} 天`);
    if (hours > 0) parts.push(`${hours} 小时`);
    if (mins > 0) parts.push(`${mins} 分`);
    return parts.join(" ");
  }

  function formatDurationValue(minutes, text) {
    if (text && minutes !== null && minutes !== undefined) {
      return text;
    }
    if (text) return text;
    const computed = formatMinutes(minutes);
    return computed ?? null;
  }

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  function formatTimestamp(isoUtc, precision) {
    const d = new Date(isoUtc);
    if (Number.isNaN(d.getTime())) return isoUtc;
    const isDateOnly = precision === "day";
    const useUtc = isDateOnly || state.tz === "utc";
    const y = useUtc ? d.getUTCFullYear() : d.getFullYear();
    const m = pad2((useUtc ? d.getUTCMonth() : d.getMonth()) + 1);
    const day = pad2(useUtc ? d.getUTCDate() : d.getDate());
    if (isDateOnly) {
      return `${y}-${m}-${day}`;
    }
    const hh = pad2(useUtc ? d.getUTCHours() : d.getHours());
    const mm = pad2(useUtc ? d.getUTCMinutes() : d.getMinutes());
    const tzLabel = useUtc ? "UTC" : getLocalTzOffsetLabel(d);
    return `${y}-${m}-${day} ${hh}:${mm} ${tzLabel}`;
  }

  function getLocalTzOffsetLabel(date) {
    const offsetMin = -date.getTimezoneOffset();
    if (offsetMin === 0) return "UTC";
    const sign = offsetMin > 0 ? "+" : "-";
    const abs = Math.abs(offsetMin);
    const hh = pad2(Math.floor(abs / 60));
    const mm = pad2(abs % 60);
    return `UTC${sign}${hh}:${mm}`;
  }

  function getMonthKey(isoUtc, precision) {
    const d = new Date(isoUtc);
    if (Number.isNaN(d.getTime())) return "未知月份";
    const useUtc = precision === "day" || state.tz === "utc";
    const y = useUtc ? d.getUTCFullYear() : d.getFullYear();
    const m = pad2((useUtc ? d.getUTCMonth() : d.getMonth()) + 1);
    return `${y} 年 ${m} 月`;
  }

  function applyTheme(theme) {
    const effective =
      theme ||
      (window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light");
    document.documentElement.setAttribute("data-theme", effective);
    if (els.themeToggle) {
      els.themeToggle.textContent = effective === "dark" ? "浅色" : "深色";
    }
  }

  function applyTzLabel() {
    if (els.tzToggle) {
      els.tzToggle.textContent = state.tz === "utc" ? "UTC" : "本地时间";
    }
  }

  function readStateFromUrl() {
    const params = new URLSearchParams(window.location.search);
    state.q = params.get("q") || "";
    state.year = params.get("year") || "";
    state.provider = params.get("provider") || "";
    state.category = params.get("category") || "";
    state.status = params.get("status") || "";
    state.duration_basis = params.get("duration_basis") || "";
    state.merged_only = params.get("merged_only") === "1";

    els.searchInput.value = state.q;
    els.searchClear.classList.toggle("visible", state.q.length > 0);
    els.statusSelect.value = state.status;
    els.basisSelect.value = state.duration_basis;
    els.mergedOnlyCheck.checked = state.merged_only;
  }

  function writeStateToUrl() {
    const params = new URLSearchParams();
    if (state.q) params.set("q", state.q);
    if (state.year) params.set("year", state.year);
    if (state.provider) params.set("provider", state.provider);
    if (state.category) params.set("category", state.category);
    if (state.status) params.set("status", state.status);
    if (state.duration_basis) params.set("duration_basis", state.duration_basis);
    if (state.merged_only) params.set("merged_only", "1");
    const qs = params.toString();
    const target = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.replaceState(null, "", target);
  }

  function hasActiveFilters() {
    return Boolean(
      state.q ||
        state.year ||
        state.provider ||
        state.category ||
        state.status ||
        state.duration_basis ||
        state.merged_only
    );
  }

  function renderMeta() {
    const meta = state.meta;
    if (!meta) return;
    const stats = meta.stats || {};
    els.kpiTotal.textContent = String(stats.total_incidents ?? 0);
    els.kpiTotalSub.textContent = `实际时长 ${stats.actual_duration_count ?? 0} · 仅公告跨度 ${stats.announcement_span_only_count ?? 0} · 未知 ${stats.unknown_duration_count ?? 0}`;
    els.kpiActive.textContent = String(
      (stats.ongoing_count ?? 0) + (stats.partial_count ?? 0)
    );
    els.kpiActiveSub.textContent = `持续中 ${stats.ongoing_count ?? 0} · 部分恢复 ${stats.partial_count ?? 0} · 已恢复 ${stats.resolved_count ?? 0}`;
    els.kpiMerged.textContent = String(stats.merged_upstream_count ?? 0);
    els.kpiUpdated.textContent = meta.last_updated_at
      ? formatTimestamp(meta.last_updated_at, "minute")
      : "暂无写入";
    els.kpiRevision.textContent = `数据版本 rev #${meta.revision ?? 0}`;

    // Year pills
    const years = meta.filters?.years || [];
    els.yearPills.replaceChildren();
    els.yearPills.appendChild(el("span", "pill-group-label", "年份"));
    els.yearPills.appendChild(
      createPill("全部", "", state.year === "", stats.total_incidents ?? 0, (val) => {
        state.year = val;
        refresh(true);
      })
    );
    for (const item of years) {
      const val = String(item.value);
      els.yearPills.appendChild(
        createPill(val, val, state.year === val, item.count, (next) => {
          state.year = next;
          refresh(true);
        })
      );
    }

    // Category pills
    const categories = meta.filters?.categories || [];
    els.categoryPills.replaceChildren();
    els.categoryPills.appendChild(el("span", "pill-group-label", "类别"));
    els.categoryPills.appendChild(
      createPill(
        "全部",
        "",
        state.category === "",
        stats.total_incidents ?? 0,
        (val) => {
          state.category = val;
          refresh(true);
        }
      )
    );
    for (const item of categories) {
      els.categoryPills.appendChild(
        createPill(
          item.value,
          item.value,
          state.category === item.value,
          item.count,
          (next) => {
            state.category = next;
            refresh(true);
          }
        )
      );
    }

    // Provider select
    const providers = meta.filters?.providers || [];
    const currentProvider = state.provider;
    els.providerSelect.replaceChildren();
    const defaultOpt = el("option", "", "所有服务商（含下游）");
    defaultOpt.value = "";
    els.providerSelect.appendChild(defaultOpt);
    let foundCurrent = false;
    for (const item of providers) {
      const opt = el("option", "", `${item.value} (${item.count})`);
      opt.value = item.value;
      if (item.value === currentProvider) {
        opt.selected = true;
        foundCurrent = true;
      }
      els.providerSelect.appendChild(opt);
    }
    if (currentProvider && !foundCurrent) {
      const extraOpt = el("option", "", `${currentProvider} (0)`);
      extraOpt.value = currentProvider;
      extraOpt.selected = true;
      els.providerSelect.appendChild(extraOpt);
    }
  }

  function createPill(label, value, active, count, onClick) {
    const btn = el("button", `filter-pill${active ? " active" : ""}`);
    btn.type = "button";
    btn.appendChild(document.createTextNode(label));
    if (typeof count === "number") {
      btn.appendChild(el("span", "filter-pill-count", String(count)));
    }
    btn.addEventListener("click", () => onClick(value));
    return btn;
  }

  function renderLoadingSkeleton() {
    els.timelineRoot.replaceChildren();
    const wrap = el("div", "timeline");
    for (let i = 0; i < 3; i += 1) {
      const sk = el("div", "skeleton-card");
      const l1 = el("div", "skeleton-line skeleton-line-short");
      const l2 = el("div", "skeleton-line skeleton-line-title");
      const l3 = el("div", "skeleton-line skeleton-line-long");
      sk.append(l1, l2, l3);
      wrap.appendChild(sk);
    }
    els.timelineRoot.appendChild(wrap);
  }

  function hideUpdateBanner() {
    if (els.updateBanner) {
      els.updateBanner.hidden = true;
    }
  }

  function showUpdateBanner(newRevision) {
    if (!els.updateBanner) return;
    if (els.updateBannerText) {
      els.updateBannerText.textContent =
        `检测到新数据版本（rev #${newRevision}），已暂停续页以避免混用不同版本；点击刷新获取最新列表与统计。`;
    }
    els.updateBanner.hidden = false;
  }

  function cancelPendingSearch() {
    if (searchDebounce) {
      clearTimeout(searchDebounce);
      searchDebounce = null;
    }
  }

  function renderErrorState(message) {
    state.hasError = true;
    els.timelineRoot.replaceChildren();
    const panel = el("div", "state-panel");
    panel.appendChild(el("h2", "", "数据加载失败"));
    panel.appendChild(el("p", "", message || "无法连接到只读接口，请稍后重试。"));
    const actions = el("div", "state-actions");
    const retryBtn = el("button", "btn-primary", "重新加载");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => refresh(true));
    actions.appendChild(retryBtn);
    panel.appendChild(actions);
    els.timelineRoot.appendChild(panel);
    els.loadMoreWrap.hidden = true;
  }

  function renderEmptyState(isInitialEmpty) {
    els.timelineRoot.replaceChildren();
    const panel = el("div", "state-panel");
    if (isInitialEmpty) {
      panel.appendChild(el("h2", "", "时间线已就绪，等待写入事故数据"));
      panel.appendChild(
        el(
          "p",
          "",
          "当前 D1 数据库为空，尚未导入历史或最新事故记录。外部助手可通过鉴权后的 HTTPS 写入接口批量新增或按事件 ID 幂等更新，无需重新部署网站。"
        )
      );
      const actions = el("div", "state-actions");
      const docsLink = el("a", "btn-primary", "查看接口文档与写入示例");
      docsLink.href = "/docs/";
      const healthLink = el("a", "btn-secondary", "查看 /api/health");
      healthLink.href = "/api/health";
      healthLink.target = "_blank";
      healthLink.rel = "noopener noreferrer";
      actions.append(docsLink, healthLink);
      panel.appendChild(actions);
    } else {
      panel.appendChild(el("h2", "", "未找到匹配的事故记录"));
      panel.appendChild(
        el("p", "", "请尝试调整搜索关键词，或清除年份、服务商、类别及口径筛选条件。")
      );
      const actions = el("div", "state-actions");
      const clearBtn = el("button", "btn-primary", "重置所有筛选");
      clearBtn.type = "button";
      clearBtn.addEventListener("click", resetAllFilters);
      actions.appendChild(clearBtn);
      panel.appendChild(actions);
    }
    els.timelineRoot.appendChild(panel);
    els.loadMoreWrap.hidden = true;
  }

  function renderDurationBox(label, badgeText, badgeCls, boxCls, valueText) {
    const box = el("div", `duration-box ${boxCls}`);
    const header = el("div", "duration-box-label");
    header.appendChild(el("span", "", label));
    header.appendChild(el("span", `badge ${badgeCls}`, badgeText));
    const val = el(
      "div",
      `duration-box-value${valueText ? "" : " is-unknown"}`,
      valueText || "未知"
    );
    box.append(header, val);
    return box;
  }

  function renderIncidentCard(item) {
    const statusInfo = STATUS_META[item.recovery_status] || STATUS_META.unknown;
    const card = el("article", `incident-card status-${item.recovery_status}`);

    // Top metadata row
    const top = el("div", "card-meta-top");
    const timeGroup = el("div", "card-time-group");
    const formattedStart = formatTimestamp(
      item.started_at,
      item.started_at_precision
    );
    const primaryTime = item.started_at_label || formattedStart;
    timeGroup.appendChild(el("span", "card-time", primaryTime));
    if (item.started_at_label) {
      timeGroup.appendChild(el("span", "card-time-secondary", `(${formattedStart})`));
    }
    const precLabel = PRECISION_LABELS[item.started_at_precision];
    if (precLabel) {
      timeGroup.appendChild(el("span", "badge badge-neutral", precLabel));
    }

    const badges = el("div", "card-badges");
    const statusBadge = el("span", `badge ${statusInfo.cls}`);
    if (statusInfo.pulse) {
      statusBadge.appendChild(el("span", "pulse-dot"));
    }
    statusBadge.appendChild(document.createTextNode(statusInfo.label));
    badges.appendChild(statusBadge);
    badges.appendChild(el("span", "badge badge-neutral", item.category));
    badges.appendChild(el("span", "badge badge-neutral", item.provider));

    const idBtn = el("button", "id-chip", item.id);
    idBtn.type = "button";
    idBtn.title = "点击复制事件 ID";
    idBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(item.id);
        showToast(`已复制事件 ID：${item.id}`);
      } catch {
        showToast(`事件 ID：${item.id}`);
      }
    });
    badges.appendChild(idBtn);

    top.append(timeGroup, badges);
    card.appendChild(top);

    // Title row
    const titleRow = el("div", "card-title-row");
    titleRow.appendChild(el("h3", "card-title", item.service));
    if (item.is_merged_upstream && item.downstream_impacts.length > 0) {
      titleRow.appendChild(
        el(
          "span",
          "badge badge-merge",
          `合并上游 · 含 ${item.downstream_impacts.length} 个下游 · 计 1 起`
        )
      );
    }
    card.appendChild(titleRow);

    // Explicit duration strip separating Actual vs Announcement Span vs Unknown
    const durationStrip = el("div", "duration-strip");
    const actualValue = formatDurationValue(
      item.actual_duration_minutes,
      item.actual_duration_text
    );
    const spanValue = formatDurationValue(
      item.announcement_span_minutes,
      item.announcement_span_text
    );

    const hasActual = Boolean(
      actualValue &&
        (item.duration_basis === "actual" || item.duration_basis === "both")
    );
    const hasSpan = Boolean(
      spanValue &&
        (item.duration_basis === "announcement_span" ||
          item.duration_basis === "both")
    );

    durationStrip.appendChild(
      renderDurationBox(
        "实际影响时长",
        hasActual ? "实际影响" : "未知",
        hasActual ? "badge-basis-actual" : "badge-basis-unknown",
        hasActual ? "is-actual" : "",
        hasActual ? actualValue : "未知（未披露或待核实）"
      )
    );
    durationStrip.appendChild(
      renderDurationBox(
        "公告跨度（首报至结案）",
        hasSpan ? "公告跨度" : "未单列",
        hasSpan ? "badge-basis-span" : "badge-basis-unknown",
        hasSpan ? "is-span" : "",
        hasSpan ? spanValue : "未知 / 未单列"
      )
    );
    card.appendChild(durationStrip);

    if (item.duration_note) {
      card.appendChild(el("p", "duration-note", `时长说明：${item.duration_note}`));
    }

    // Details grid
    const details = el("div", "details-grid");

    // Affected regions & features
    const scopeRow = el("div", "detail-row");
    scopeRow.appendChild(el("div", "detail-label", "影响地区/功能"));
    const scopeContent = el("div", "detail-content");
    const hasScopeTags =
      (item.affected_regions && item.affected_regions.length > 0) ||
      (item.affected_features && item.affected_features.length > 0);
    if (hasScopeTags) {
      const tags = el("div", "tag-list");
      for (const region of item.affected_regions || []) {
        tags.appendChild(el("span", "tag", `地区：${region}`));
      }
      for (const feature of item.affected_features || []) {
        tags.appendChild(el("span", "tag", `功能：${feature}`));
      }
      scopeContent.appendChild(tags);
    }
    if (item.impact_summary) {
      scopeContent.appendChild(el("p", "detail-text", item.impact_summary));
    } else if (!hasScopeTags) {
      scopeContent.appendChild(el("p", "detail-text muted", "未知"));
    }
    scopeRow.appendChild(scopeContent);
    details.appendChild(scopeRow);

    // Root cause
    const causeRow = el("div", "detail-row");
    causeRow.appendChild(el("div", "detail-label", "根因说明"));
    const causeContent = el("div", "detail-content");
    const causeStatusText =
      ROOT_CAUSE_STATUS_LABELS[item.root_cause_status] || "未知";
    if (item.root_cause) {
      const causeLine = el("p", "detail-text");
      causeLine.appendChild(
        el("span", "badge badge-neutral", causeStatusText)
      );
      causeLine.appendChild(document.createTextNode(` ${item.root_cause}`));
      causeContent.appendChild(causeLine);
    } else {
      causeContent.appendChild(el("p", "detail-text muted", `未知（${causeStatusText}）`));
    }
    if (item.upstream_note) {
      causeContent.appendChild(
        el("p", "detail-text muted", `归属说明：${item.upstream_note}`)
      );
    }
    causeRow.appendChild(causeContent);
    details.appendChild(causeRow);

    // Ended time row when present
    if (item.ended_at) {
      const endRow = el("div", "detail-row");
      endRow.appendChild(el("div", "detail-label", "恢复/结案时间"));
      const endContent = el("div", "detail-content");
      endContent.appendChild(
        el(
          "span",
          "card-time-secondary",
          formatTimestamp(item.ended_at, item.ended_at_precision || "minute")
        )
      );
      endRow.appendChild(endContent);
      details.appendChild(endRow);
    }

    card.appendChild(details);

    // Merged downstream impacts panel
    if (item.downstream_impacts && item.downstream_impacts.length > 0) {
      const panel = el("div", "downstream-panel");
      const header = el("div", "downstream-header");
      header.appendChild(
        el(
          "span",
          "",
          `已合并的下游受波及服务（${item.downstream_impacts.length}）`
        )
      );
      header.appendChild(el("span", "", "归属同一起上游事故 · 不重复计数"));
      panel.appendChild(header);

      const list = el("ul", "downstream-list");
      for (const ds of item.downstream_impacts) {
        const li = el("li", "downstream-item");
        const dsTop = el("div", "downstream-item-top");
        dsTop.appendChild(el("strong", "", ds.service));
        if (ds.provider) {
          dsTop.appendChild(el("span", "badge badge-neutral", ds.provider));
        }
        const dsDurText = formatDurationValue(
          ds.duration_minutes,
          ds.duration_text
        );
        const dsBasisCls =
          ds.duration_basis === "actual"
            ? "badge-basis-actual"
            : ds.duration_basis === "announcement_span"
              ? "badge-basis-span"
              : "badge-basis-unknown";
        const dsBasisLabel =
          ds.duration_basis === "actual"
            ? "实际影响"
            : ds.duration_basis === "announcement_span"
              ? "公告跨度"
              : "时长未知";
        dsTop.appendChild(
          el(
            "span",
            `badge ${dsBasisCls}`,
            dsDurText ? `${dsBasisLabel}：${dsDurText}` : dsBasisLabel
          )
        );
        li.appendChild(dsTop);

        const metaParts = [];
        if (ds.affected_scope) metaParts.push(ds.affected_scope);
        const dsUrl = safeExternalUrl(ds.source_url);
        if (metaParts.length > 0 || dsUrl) {
          const metaLine = el("div", "downstream-item-meta");
          if (metaParts.length > 0) {
            metaLine.appendChild(document.createTextNode(metaParts.join(" · ")));
          }
          if (dsUrl) {
            if (metaParts.length > 0) {
              metaLine.appendChild(document.createTextNode(" · "));
            }
            const a = el("a", "", `${ds.source_label || "下游来源"} ↗`);
            a.href = dsUrl;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            metaLine.appendChild(a);
          }
          li.appendChild(metaLine);
        }
        list.appendChild(li);
      }
      panel.appendChild(list);
      card.appendChild(panel);
    }

    // Footer: sources & verified date
    const footer = el("div", "card-footer");
    const linksWrap = el("div", "source-links");
    for (const src of item.sources || []) {
      const safe = safeExternalUrl(src.url);
      if (!safe) continue;
      const typeLabel = SOURCE_TYPE_LABELS[src.type] || "";
      const label = typeLabel ? `${src.label}（${typeLabel}）` : src.label;
      const a = el("a", "source-link", `${label} ↗`);
      a.href = safe;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      linksWrap.appendChild(a);
    }
    footer.appendChild(linksWrap);

    if (item.verified_at) {
      footer.appendChild(
        el(
          "span",
          "verified-stamp",
          `核实于 ${formatTimestamp(item.verified_at, item.verified_at_precision || "day")}`
        )
      );
    }

    card.appendChild(footer);
    return card;
  }

  function renderTimeline() {
    const totalAll = state.meta?.stats?.total_incidents ?? 0;
    if (state.incidents.length === 0) {
      renderEmptyState(totalAll === 0 && !hasActiveFilters());
      els.resultSummary.textContent =
        totalAll === 0
          ? "当前共 0 条已核实事故（等待写入）"
          : "当前筛选匹配 0 条记录";
      return;
    }

    els.resultSummary.textContent = hasActiveFilters()
      ? `匹配 ${state.total} 起独立事故（已加载 ${state.incidents.length} 起 · 总库 ${totalAll} 起）`
      : `共 ${state.total} 起已核实独立事故（已加载 ${state.incidents.length} 起）`;

    const groups = new Map();
    for (const item of state.incidents) {
      const key = getMonthKey(item.started_at, item.started_at_precision);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }

    const timeline = el("div", "timeline");
    for (const [month, items] of groups.entries()) {
      const group = el("section", "month-group");
      const heading = el("h2", "month-heading");
      heading.appendChild(document.createTextNode(month));
      heading.appendChild(el("span", "month-count", `${items.length} 起`));
      group.appendChild(heading);

      const rail = el("div", "month-rail");
      for (const item of items) {
        rail.appendChild(renderIncidentCard(item));
      }
      group.appendChild(rail);
      timeline.appendChild(group);
    }

    els.timelineRoot.replaceChildren(timeline);
    els.loadMoreWrap.hidden =
      state.staleRevision !== null || !state.nextCursor;
  }

  function appendUniqueIncidents(existing, incoming) {
    const seen = new Set(existing.map((item) => item.id));
    const merged = [...existing];
    for (const item of incoming) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  }

  function setLoadMoreBusy(busy) {
    if (!els.loadMoreBtn) return;
    els.loadMoreBtn.disabled = busy;
    els.loadMoreBtn.textContent = busy ? "加载中…" : "加载更多记录";
  }

  async function refresh(resetPage, options) {
    const forceMeta = Boolean(options && options.forceMeta);
    if (resetPage) {
      state.nextCursor = null;
      state.staleRevision = null;
      hideUpdateBanner();
      writeStateToUrl();
    } else if (!state.nextCursor || state.staleRevision !== null) {
      return;
    }

    if (state.abortController) {
      state.abortController.abort();
    }
    const controller =
      typeof AbortController === "function" ? new AbortController() : null;
    state.abortController = controller;

    const seq = ++state.requestSeq;
    state.loading = true;
    if (resetPage && state.incidents.length === 0) {
      renderLoadingSkeleton();
    }
    if (!resetPage) {
      setLoadMoreBusy(true);
    }

    const requestMeta = forceMeta || state.meta === null;
    const params = new URLSearchParams();
    if (state.q) params.set("q", state.q);
    if (state.year) params.set("year", state.year);
    if (state.provider) params.set("provider", state.provider);
    if (state.category) params.set("category", state.category);
    if (state.status) params.set("status", state.status);
    if (state.duration_basis) params.set("duration_basis", state.duration_basis);
    if (state.merged_only) params.set("merged_only", "1");
    params.set("limit", String(PAGE_SIZE));
    if (!resetPage && state.nextCursor) {
      params.set("cursor", state.nextCursor);
    }
    if (!requestMeta) {
      params.set("include_meta", "0");
    }

    try {
      const fetchOpts = {
        headers: { Accept: "application/json" }
      };
      if (controller) {
        fetchOpts.signal = controller.signal;
      }
      const res = await fetch(`/api/incidents?${params.toString()}`, fetchOpts);
      if (!res.ok) {
        let errDetail = `HTTP ${res.status}`;
        try {
          const errBody = await res.json();
          if (errBody && errBody.error && errBody.error.message) {
            errDetail = `${errDetail} · ${errBody.error.message}`;
          }
        } catch {
          // Keep HTTP status fallback when response is not JSON.
        }
        throw new Error(errDetail);
      }
      const data = await res.json();
      if (seq !== state.requestSeq) return;

      const responseRevision =
        typeof data.revision === "number"
          ? data.revision
          : data.meta && typeof data.meta.revision === "number"
            ? data.meta.revision
            : null;

      if (!resetPage) {
        // Never mix pages across revisions; discard stale page and prompt refresh.
        if (
          state.loadedRevision !== null &&
          responseRevision !== null &&
          responseRevision !== state.loadedRevision
        ) {
          state.staleRevision = responseRevision;
          els.loadMoreWrap.hidden = true;
          showUpdateBanner(responseRevision);
          showToast("检测到数据已更新，请刷新查看最新内容");
          return;
        }
        state.total = data.total ?? state.total;
        state.nextCursor = data.next_cursor ?? null;
        state.incidents = appendUniqueIncidents(
          state.incidents,
          data.incidents || []
        );
        if (data.meta) {
          state.meta = data.meta;
          renderMeta();
        }
        renderTimeline();
        return;
      }

      // On filter switch with include_meta=0, if revision drifted, re-fetch with full meta
      // so list and global statistics remain on the same revision.
      if (
        !requestMeta &&
        state.loadedRevision !== null &&
        responseRevision !== null &&
        responseRevision !== state.loadedRevision
      ) {
        state.loading = false;
        return refresh(true, { forceMeta: true });
      }

      if (data.meta) {
        state.meta = data.meta;
      }
      state.loadedRevision = responseRevision;
      state.staleRevision = null;
      state.hasError = false;
      state.total = data.total ?? 0;
      state.nextCursor = data.next_cursor ?? null;
      state.incidents = data.incidents || [];
      hideUpdateBanner();
      renderMeta();
      renderTimeline();
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (seq !== state.requestSeq) return;
      if (!resetPage && state.incidents.length > 0) {
        showToast(
          `加载更多失败：${err instanceof Error ? err.message : "网络错误"}`
        );
      } else {
        state.incidents = [];
        state.total = 0;
        state.nextCursor = null;
        state.staleRevision = null;
        hideUpdateBanner();
        renderErrorState(
          `读取 /api/incidents 失败：${err instanceof Error ? err.message : "网络错误"}`
        );
        els.resultSummary.textContent = "加载失败";
      }
    } finally {
      if (seq === state.requestSeq) {
        state.loading = false;
        state.abortController = null;
        setLoadMoreBusy(false);
      }
    }
  }

  function resetAllFilters() {
    cancelPendingSearch();
    state.q = "";
    state.year = "";
    state.provider = "";
    state.category = "";
    state.status = "";
    state.duration_basis = "";
    state.merged_only = false;

    els.searchInput.value = "";
    els.searchClear.classList.remove("visible");
    els.providerSelect.value = "";
    els.statusSelect.value = "";
    els.basisSelect.value = "";
    els.mergedOnlyCheck.checked = false;
    refresh(true);
  }

  function bindEvents() {
    els.themeToggle.addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-theme");
      const next = current === "dark" ? "light" : "dark";
      state.theme = next;
      safeStorageSet("dt_theme", next);
      applyTheme(next);
    });

    els.tzToggle.addEventListener("click", () => {
      state.tz = state.tz === "utc" ? "local" : "utc";
      safeStorageSet("dt_tz", state.tz);
      applyTzLabel();
      renderMeta();
      if (!state.hasError) {
        renderTimeline();
      }
    });

    els.searchInput.addEventListener("input", () => {
      const val = els.searchInput.value.trim();
      els.searchClear.classList.toggle("visible", els.searchInput.value.length > 0);
      cancelPendingSearch();
      searchDebounce = setTimeout(() => {
        searchDebounce = null;
        if (val !== state.q) {
          state.q = val;
          refresh(true);
        }
      }, 220);
    });

    els.searchClear.addEventListener("click", () => {
      cancelPendingSearch();
      els.searchInput.value = "";
      els.searchClear.classList.remove("visible");
      state.q = "";
      refresh(true);
      els.searchInput.focus();
    });

    els.providerSelect.addEventListener("change", () => {
      state.provider = els.providerSelect.value;
      refresh(true);
    });

    els.statusSelect.addEventListener("change", () => {
      state.status = els.statusSelect.value;
      refresh(true);
    });

    els.basisSelect.addEventListener("change", () => {
      state.duration_basis = els.basisSelect.value;
      refresh(true);
    });

    els.mergedOnlyCheck.addEventListener("change", () => {
      state.merged_only = els.mergedOnlyCheck.checked;
      refresh(true);
    });

    els.resetFilters.addEventListener("click", resetAllFilters);

    els.loadMoreBtn.addEventListener("click", () => {
      if (state.loading || !state.nextCursor || state.staleRevision !== null) return;
      refresh(false);
    });

    if (els.updateRefreshBtn) {
      els.updateRefreshBtn.addEventListener("click", () => {
        refresh(true, { forceMeta: true });
      });
    }

    document.addEventListener("keydown", (event) => {
      if (
        event.key === "/" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA" &&
        document.activeElement?.tagName !== "SELECT"
      ) {
        event.preventDefault();
        els.searchInput.focus();
      }
    });
  }

  applyTheme(state.theme);
  applyTzLabel();
  readStateFromUrl();
  bindEvents();
  refresh(true);
})();
