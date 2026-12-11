import { JMA_PORTAL_URL, selectChartForOffset } from '../data/jmaWeatherMap.js';

const SLOTS = [
  { slot: 'now', label: '実況', offset: 0 },
  { slot: 'ft24', label: '24h', offset: 24 },
  { slot: 'ft48', label: '48h', offset: 48 },
  { slot: 'ft72', label: '72h', offset: 72 },
];

const CENTER_PREFIX = {
  H: '高',
  L: '低',
  T: '台',
};

function inferSlotFromOffset(offsetHours) {
  if (offsetHours <= 12) return 'now';
  if (offsetHours <= 36) return 'ft24';
  if (offsetHours <= 60) return 'ft48';
  return 'ft72';
}

function formatHorizonLabel(offsetHours, activeSlot) {
  if (offsetHours < -12) return { text: '過去解析', cls: 'is-past' };
  if (activeSlot === 'now' || Math.abs(offsetHours) <= 12) return { text: '実況解析', cls: 'is-now' };
  if (activeSlot === 'ft24') return { text: '24時間予想', cls: '' };
  if (activeSlot === 'ft48') return { text: '48時間予想', cls: '' };
  return { text: '72時間予想', cls: '' };
}

export class JmaDrawer {
  /**
   * @param {{ containerEl: HTMLElement, modalEl?: HTMLElement, callbacks?: object }} config
   */
  constructor({ containerEl, modalEl = null, callbacks = {} }) {
    this.containerEl = containerEl;
    this.modalEl = modalEl;
    this.callbacks = callbacks;

    this.isOpen = typeof window !== 'undefined' ? window.innerWidth >= 1100 : true;
    this.autoSync = true;
    this.manualSlot = 'now';
    this.jmaState = { available: false, charts: [], reasonJa: '気象庁天気図を確認中…' };

    this._failedUrls = new Set();
    this._loadedUrls = new Set();
    this._currentImageUrl = '';
    this._lastSummarySig = '';
    this._lastOffsetHours = -24;
    this._lastFeatures = null;

    this._buildDom();
    this._syncCollapsed();
  }

  _buildDom() {
    this.containerEl.textContent = '';

    this.cardEl = document.createElement('div');
    this.cardEl.className = 'jma-card glass-card';

    // Header
    const header = document.createElement('div');
    header.className = 'jma-header';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'jma-title-group';
    const title = document.createElement('h2');
    title.className = 'jma-title';
    title.textContent = '気象庁 発表天気図';
    this.statusBadge = document.createElement('span');
    this.statusBadge.className = 'jma-badge is-fallback';
    this.statusBadge.textContent = '同期解説';
    titleGroup.append(title, this.statusBadge);

    this.toggleBtn = document.createElement('button');
    this.toggleBtn.type = 'button';
    this.toggleBtn.id = 'btn-toggle-jma';
    this.toggleBtn.className = 'jma-toggle-btn';
    this.toggleBtn.title = '気象庁天気図パネルを開閉 (Mキー)';
    this.toggleBtn.addEventListener('click', () => {
      this.toggle();
    });

    header.append(titleGroup, this.toggleBtn);

    // Body
    this.bodyEl = document.createElement('div');
    this.bodyEl.className = 'jma-body';

    // Slot Tabs
    const tabsRow = document.createElement('div');
    tabsRow.className = 'jma-tabs-row';
    tabsRow.setAttribute('role', 'tablist');
    this.tabBtns = new Map();
    for (const item of SLOTS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'jma-tab tabular-nums';
      btn.setAttribute('role', 'tab');
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        this.autoSync = false;
        this.manualSlot = item.slot;
        this._refreshView();
      });
      tabsRow.appendChild(btn);
      this.tabBtns.set(item.slot, btn);
    }

    // Auto-sync indicator row
    const syncRow = document.createElement('div');
    syncRow.className = 'jma-sync-row';
    this.syncHintEl = document.createElement('span');
    this.syncHintEl.textContent = 'タイムラインと自動連動中';
    this.syncBtn = document.createElement('button');
    this.syncBtn.type = 'button';
    this.syncBtn.className = 'jma-sync-btn is-auto';
    this.syncBtn.textContent = '自動連動';
    this.syncBtn.addEventListener('click', () => {
      this.autoSync = !this.autoSync;
      this._refreshView();
    });
    syncRow.append(this.syncHintEl, this.syncBtn);

    // Official PNG Wrapper (stays hidden unless image loads cleanly)
    this.imgWrapEl = document.createElement('div');
    this.imgWrapEl.className = 'jma-img-wrap hidden';
    this.imgWrapEl.title = 'クリックで天気図を拡大表示';
    this.imgWrapEl.tabIndex = 0;
    this.imgWrapEl.setAttribute('role', 'button');

    this.imgEl = document.createElement('img');
    this.imgEl.className = 'jma-img';
    this.imgEl.alt = '気象庁 発表天気図';
    this.imgEl.decoding = 'async';

    this.imgEl.addEventListener('load', () => {
      if (!this._currentImageUrl) return;
      this._loadedUrls.add(this._currentImageUrl);
      this._refreshView();
    });

    this.imgEl.addEventListener('error', () => {
      if (this._currentImageUrl) {
        this._failedUrls.add(this._currentImageUrl);
      }
      this.imgEl.removeAttribute('src');
      this._refreshView();
    });

    const imgCaption = document.createElement('div');
    imgCaption.className = 'jma-img-caption tabular-nums';
    this.imgCaptionLabel = document.createElement('span');
    this.imgCaptionLabel.textContent = '実況天気図';
    const expandHint = document.createElement('span');
    expandHint.textContent = '拡大 ⤢';
    imgCaption.append(this.imgCaptionLabel, expandHint);

    this.imgWrapEl.append(this.imgEl, imgCaption);

    const openModal = () => {
      if (this._currentImageUrl && this._loadedUrls.has(this._currentImageUrl)) {
        this._openLightbox(this._currentImageUrl, this.imgCaptionLabel.textContent);
      }
    };
    this.imgWrapEl.addEventListener('click', openModal);
    this.imgWrapEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openModal();
      }
    });

    // Synchronous Synoptic Summary Card (primary view when PNG unavailable/loading, plus concise info)
    this.summaryCardEl = document.createElement('div');
    this.summaryCardEl.className = 'jma-summary-card';

    const sumHead = document.createElement('div');
    sumHead.className = 'jma-summary-head';
    this.summaryTitleEl = document.createElement('span');
    this.summaryTitleEl.className = 'jma-summary-title';
    this.summaryTitleEl.textContent = '同期天気図サマリー';
    this.horizonBadgeEl = document.createElement('span');
    this.horizonBadgeEl.className = 'jma-horizon-badge';
    this.horizonBadgeEl.textContent = '実況解析';
    sumHead.append(this.summaryTitleEl, this.horizonBadgeEl);

    this.summaryTextEl = document.createElement('p');
    this.summaryTextEl.className = 'jma-summary-text';
    this.summaryTextEl.textContent = '気圧配置と前線の解析データを同期しています。';

    this.centersListEl = document.createElement('div');
    this.centersListEl.className = 'jma-centers-list tabular-nums';

    this.summaryCardEl.append(sumHead, this.summaryTextEl, this.centersListEl);

    // Footer with Official JMA Link
    const footerRow = document.createElement('div');
    footerRow.className = 'jma-footer-row';
    this.footerNoteEl = document.createElement('span');
    this.footerNoteEl.style.fontSize = '0.6rem';
    this.footerNoteEl.style.color = 'var(--text-muted)';
    this.footerNoteEl.textContent = '出典：気象庁ホームページ';

    const portalLink = document.createElement('a');
    portalLink.className = 'jma-portal-link';
    portalLink.href = JMA_PORTAL_URL;
    portalLink.target = '_blank';
    portalLink.rel = 'noopener noreferrer';
    portalLink.textContent = '気象庁 公式天気図 ↗';

    footerRow.append(this.footerNoteEl, portalLink);

    this.bodyEl.append(tabsRow, syncRow, this.imgWrapEl, this.summaryCardEl, footerRow);
    this.cardEl.append(header, this.bodyEl);
    this.containerEl.appendChild(this.cardEl);
  }

  _syncCollapsed() {
    this.cardEl.classList.toggle('is-collapsed', !this.isOpen);
    this.toggleBtn.textContent = this.isOpen ? '閉じる' : '開く';
    this.toggleBtn.setAttribute('aria-expanded', String(this.isOpen));
  }

  toggle(forceState) {
    this.isOpen = typeof forceState === 'boolean' ? forceState : !this.isOpen;
    this._syncCollapsed();
  }

  setChartsState(jmaState) {
    this.jmaState = jmaState || { available: false, charts: [] };
    this._refreshView();
  }

  update(offsetHours, features) {
    this._lastOffsetHours = offsetHours;
    this._lastFeatures = features;
    this._refreshView();
  }

  _resolveActiveSlotAndChart() {
    const charts = Array.isArray(this.jmaState?.charts) ? this.jmaState.charts : [];
    if (this.autoSync) {
      const matched = charts.length ? selectChartForOffset(charts, this._lastOffsetHours) : null;
      const slot = matched?.slot || inferSlotFromOffset(this._lastOffsetHours);
      return { slot, chart: matched };
    }
    const manualChart = charts.find((c) => c.slot === this.manualSlot) || null;
    return { slot: this.manualSlot, chart: manualChart };
  }

  _refreshView() {
    const { slot, chart } = this._resolveActiveSlotAndChart();

    for (const [s, btn] of this.tabBtns.entries()) {
      const active = s === slot;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }

    this.syncBtn.classList.toggle('is-auto', this.autoSync);
    this.syncBtn.textContent = this.autoSync ? '自動連動' : '連動に戻す';
    this.syncHintEl.textContent = this.autoSync
      ? 'タイムラインと自動連動中'
      : '手動タブ表示中';

    // Determine whether an official JMA PNG is cleanly usable
    const candidateUrl = this.jmaState?.available && chart?.imageUrl ? chart.imageUrl : '';
    const isBroken = candidateUrl && this._failedUrls.has(candidateUrl);

    if (candidateUrl && !isBroken) {
      if (this._currentImageUrl !== candidateUrl) {
        this._currentImageUrl = candidateUrl;
        this.imgEl.src = candidateUrl;
      }
      const isReady =
        this._loadedUrls.has(candidateUrl) ||
        (this.imgEl.complete && this.imgEl.naturalWidth > 0);
      if (isReady) {
        this._loadedUrls.add(candidateUrl);
        this.imgWrapEl.classList.remove('hidden');
        this.imgCaptionLabel.textContent = `${chart.labelJa || slot} ${chart.timestampJa || ''}`.trim();
        this.statusBadge.classList.remove('is-fallback');
        this.statusBadge.textContent = '公式PNG';
      } else {
        this.imgWrapEl.classList.add('hidden');
        this.statusBadge.classList.add('is-fallback');
        this.statusBadge.textContent = '読込中';
      }
    } else {
      this._currentImageUrl = '';
      if (this.imgEl.hasAttribute('src')) {
        this.imgEl.removeAttribute('src');
      }
      this.imgWrapEl.classList.add('hidden');
      this.statusBadge.classList.add('is-fallback');
      this.statusBadge.textContent = '同期解説';
    }

    // Always keep synchronous summary card populated when PNG is absent/loading, and compactly visible
    const showFullSummary = this.imgWrapEl.classList.contains('hidden');
    this.summaryCardEl.classList.toggle('hidden', !showFullSummary);
    if (showFullSummary) {
      this._renderSummaryCard(slot);
    }

    this.footerNoteEl.textContent = !this.jmaState?.available
      ? '公式図オフライン時・モデル同期中'
      : '出典: 気象庁天気図';
  }

  _renderSummaryCard(activeSlot) {
    const features = this._lastFeatures;
    const horizon = formatHorizonLabel(this._lastOffsetHours, activeSlot);
    const centers = Array.isArray(features?.centers) ? features.centers : [];
    const summaryJa =
      features?.summaryJa ||
      '等圧線と高・低気圧・前線の配置から日本周辺の気圧分布を解析表示しています。';

    const sig =
      `${horizon.text}|${summaryJa}|` +
      centers.map((c) => `${c.type}:${Math.round(c.mslp)}`).join(',');
    if (sig === this._lastSummarySig) return;
    this._lastSummarySig = sig;

    this.horizonBadgeEl.textContent = horizon.text;
    this.horizonBadgeEl.className = `jma-horizon-badge ${horizon.cls}`.trim();
    this.summaryTextEl.textContent = summaryJa;

    this.centersListEl.textContent = '';
    const visibleCenters = centers.slice(0, 6);
    for (const c of visibleCenters) {
      const chip = document.createElement('span');
      chip.className = `jma-center-chip is-${c.type || 'L'}`;
      const prefix = CENTER_PREFIX[c.type] || c.labelJa || c.type;
      chip.textContent = `${prefix} ${Math.round(c.mslp)} hPa`;
      this.centersListEl.appendChild(chip);
    }
  }

  _openLightbox(url, caption) {
    if (!this.modalEl) return;
    this.modalEl.textContent = '';

    const panel = document.createElement('div');
    panel.className = 'jma-modal-panel glass-card';

    const head = document.createElement('div');
    head.className = 'jma-modal-head';
    const title = document.createElement('strong');
    title.style.fontSize = '0.86rem';
    title.textContent = `気象庁 発表天気図 — ${caption}`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'jma-toggle-btn';
    closeBtn.textContent = '閉じる (Esc)';
    closeBtn.addEventListener('click', () => this.closeModal());

    head.append(title, closeBtn);

    const img = document.createElement('img');
    img.className = 'jma-modal-img';
    img.src = url;
    img.alt = title.textContent;
    img.addEventListener('error', () => {
      this._failedUrls.add(url);
      this.closeModal();
      this._refreshView();
    });

    panel.append(head, img);
    this.modalEl.appendChild(panel);
    this.modalEl.classList.remove('hidden');

    this._modalBackdropHandler = (e) => {
      if (e.target === this.modalEl) {
        this.closeModal();
      }
    };
    this.modalEl.addEventListener('click', this._modalBackdropHandler);
  }

  closeModal() {
    if (!this.modalEl || this.modalEl.classList.contains('hidden')) return;
    this.modalEl.classList.add('hidden');
    this.modalEl.textContent = '';
    if (this._modalBackdropHandler) {
      this.modalEl.removeEventListener('click', this._modalBackdropHandler);
      this._modalBackdropHandler = null;
    }
  }

  destroy() {
    this.closeModal();
    this.containerEl.textContent = '';
  }
}
