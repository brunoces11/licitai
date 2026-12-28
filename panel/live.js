(() => {
  'use strict';

  const $ = (selector) => document.querySelector(selector);
  const number = new Intl.NumberFormat('pt-BR');
  const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const human = (date, options) => date ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC', ...options }).format(new Date(`${date.slice(0, 10)}T12:00:00Z`)) : 'Não informada';
  const shortDate = (date) => human(date, { day: '2-digit', month: '2-digit', year: 'numeric' });
  const shifted = (date, days) => { const value = new Date(`${date}T12:00:00Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); };
  const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const labels = { potential: 'Sinal direto', insufficient: 'Atenção · revisar contexto', pending: 'Sem sinal textual' };
  const routes = { radar: '#radar', opportunities: '#oportunidades', highlights: '#destaques', alerts: '#alertas' };
  const routeTitles = { radar: 'Radar diário', opportunities: 'Funil', highlights: 'Destaques', alerts: 'Funil' };
  const state = { meta: null, filter: null, route: 'radar', stage: 'base', days: [], shown: 0, dayStates: new Map(), generation: 0, busy: false, observer: null, opener: null, detailRequest: 0, detailId: null, config: null, relatedConfig: null, relatedDraft: null, lastFocusTarget: null, lastPointerTarget: null, renderTarget: null, monthView: null, focusedDate: null, navigationRequest: 0, navigationLoadedKey: '', navigationMonth: '' };
  const feedSection = $('#opportunities-view') || $('#oportunidades');
  const radarSections = [$('.intro'), $('.overview'), $('.chart-card')];
  const APPEARANCE_KEY = 'radar-opportunity-appearance-v1';
  const SEARCH_STATE_KEY = 'radar-opportunity-search-v1';
  const DATA_CACHE_DB = 'radar-opportunity-cache-v1';
  const DATA_CACHE_STORE = 'responses';
  const DATA_CACHE_MAX_AGE = 30_000;
  const DATA_CACHE_MAX_ENTRIES = 240;
  const DATA_CACHEABLE = new Set(['bootstrap', 'days', 'records', 'record', 'funnel-config', 'ai-report', 'ai-chat']);
  const responseCache = new Map();
  const responseRefreshes = new Map();
  let responseDbPromise;
  let responseCacheGeneration = 0;
  let cacheRefreshTimer;
  let appearance = { theme: 'dark', palette: 'ingroupe' };

  function persistSearchState() {
    if (!state.filter) return;
    try {
      localStorage.setItem(SEARCH_STATE_KEY, JSON.stringify({
        filter: state.filter, route: state.route, monthView: state.monthView, focusedDate: state.focusedDate,
      }));
    } catch { /* A busca continua disponível durante esta sessão. */ }
  }

  function apiUrl(path, params) {
    const query = new URLSearchParams();
    Object.keys(params).sort().forEach((key) => query.set(key, params[key]));
    return `/api/${path}?${query}`;
  }
  function responseCacheKey(path, params) {
    return `${path}:${apiUrl(path, params)}`;
  }
  function responseDb() {
    if (!('indexedDB' in window)) return Promise.resolve(null);
    if (!responseDbPromise) responseDbPromise = new Promise((resolve) => {
      const request = indexedDB.open(DATA_CACHE_DB, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DATA_CACHE_STORE)) {
          const store = db.createObjectStore(DATA_CACHE_STORE, { keyPath: 'key' });
          store.createIndex('savedAt', 'savedAt');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    }).catch(() => null);
    return responseDbPromise;
  }
  async function readCachedResponse(key) {
    if (responseCache.has(key)) return responseCache.get(key);
    const db = await responseDb();
    if (!db) return null;
    try {
      return await new Promise((resolve) => {
        const transaction = db.transaction(DATA_CACHE_STORE, 'readonly');
        const request = transaction.objectStore(DATA_CACHE_STORE).get(key);
        request.onsuccess = () => {
          const value = request.result || null;
          if (value && Date.now() - value.savedAt > 14 * 24 * 60 * 60 * 1000) {
            resolve(null);
            return;
          }
          if (value) responseCache.set(key, value);
          resolve(value);
        };
        request.onerror = () => resolve(null);
      });
    } catch { return null; }
  }
  async function saveCachedResponse(key, value) {
    const entry = { key, value, savedAt: Date.now() };
    responseCache.set(key, entry);
    const memoryEntries = [...responseCache.values()].sort((a, b) => b.savedAt - a.savedAt);
    memoryEntries.slice(DATA_CACHE_MAX_ENTRIES).forEach((item) => responseCache.delete(item.key));
    const db = await responseDb();
    if (!db) return;
    try {
      await new Promise((resolve) => {
        const transaction = db.transaction(DATA_CACHE_STORE, 'readwrite');
        transaction.objectStore(DATA_CACHE_STORE).put(entry);
        transaction.oncomplete = resolve;
        transaction.onerror = resolve;
        transaction.onabort = resolve;
      });
      await pruneCachedResponses(db);
    } catch { /* O cache é uma aceleração; falhas de armazenamento não bloqueiam a consulta. */ }
  }
  async function pruneCachedResponses(db) {
    try {
      await new Promise((resolve) => {
        const transaction = db.transaction(DATA_CACHE_STORE, 'readwrite');
        const store = transaction.objectStore(DATA_CACHE_STORE);
        const request = store.getAll();
        request.onsuccess = () => {
          const entries = request.result.sort((a, b) => b.savedAt - a.savedAt);
          const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
          entries.forEach((entry, index) => {
            if (entry.savedAt < cutoff || index >= DATA_CACHE_MAX_ENTRIES) {
              store.delete(entry.key);
              responseCache.delete(entry.key);
            }
          });
        };
        transaction.oncomplete = resolve;
        transaction.onerror = resolve;
        transaction.onabort = resolve;
      });
    } catch { /* O limite em memória continua ativo se o navegador recusar a limpeza. */ }
  }
  async function clearResponseCache() {
    responseCacheGeneration++;
    responseCache.clear();
    const db = await responseDb();
    if (!db) return;
    try {
      await new Promise((resolve) => {
        const transaction = db.transaction(DATA_CACHE_STORE, 'readwrite');
        transaction.objectStore(DATA_CACHE_STORE).clear();
        transaction.oncomplete = resolve;
        transaction.onerror = resolve;
        transaction.onabort = resolve;
      });
    } catch { /* A geração em memória já invalidou a sessão atual. */ }
  }
  async function fetchApiValue(path, params) {
    const response = await fetch(apiUrl(path, params), { cache: 'no-store' });
    let value;
    try { value = await response.json(); }
    catch { throw new Error('O painel precisa ser aberto pelo servidor de dados.'); }
    if (!response.ok) throw new Error(value.error || 'Falha na consulta.');
    return value;
  }
  function cachedValueChanged(path, previous, next) {
    if (path !== 'bootstrap') return JSON.stringify(previous) !== JSON.stringify(next);
    const stable = (value) => {
      const copy = { ...value };
      if (copy.pipeline) {
        copy.pipeline = { ...copy.pipeline };
        for (const key of ['state', 'message', 'updated_at', 'last_error', 'retry_in_seconds', 'worker_alive']) delete copy.pipeline[key];
      }
      return JSON.stringify(copy);
    };
    return stable(previous) !== stable(next);
  }
  function cachedResponseInvalidatesOthers(path, previous, next) {
    if (path !== 'bootstrap') return true;
    return previous.pipeline?.search_revision !== next.pipeline?.search_revision
      || previous.pipeline?.imported !== next.pipeline?.imported;
  }
  async function refreshCachedResponse(key, path, params, previous) {
    if (responseRefreshes.has(key)) return responseRefreshes.get(key);
    const generation = responseCacheGeneration;
    const task = fetchApiValue(path, params).then(async (value) => {
      if (generation !== responseCacheGeneration) return value;
      const changed = cachedValueChanged(path, previous.value, value);
      if (changed) {
        if (cachedResponseInvalidatesOthers(path, previous.value, value)) {
          responseCacheGeneration++;
          responseCache.clear();
          const db = await responseDb();
          if (db) {
            try {
              await new Promise((resolve) => {
                const transaction = db.transaction(DATA_CACHE_STORE, 'readwrite');
                const store = transaction.objectStore(DATA_CACHE_STORE);
                const request = store.getAllKeys();
                request.onsuccess = () => request.result.forEach((storedKey) => {
                  if (storedKey !== key) store.delete(storedKey);
                });
                transaction.oncomplete = resolve;
                transaction.onerror = resolve;
                transaction.onabort = resolve;
              });
            } catch { /* O resultado novo continua visível mesmo sem limpeza persistente. */ }
          }
        }
        await saveCachedResponse(key, value);
        document.dispatchEvent(new Event('radar-data-cache-updated'));
      } else await saveCachedResponse(key, value);
      return value;
    }).catch(() => null).finally(() => responseRefreshes.delete(key));
    responseRefreshes.set(key, task);
    return task;
  }
  async function api(path, params = {}, options = {}) {
    const cacheable = DATA_CACHEABLE.has(path) && (path !== 'ai-chat' || Boolean(params.conversationId));
    if (!cacheable) return fetchApiValue(path, params);
    const key = responseCacheKey(path, params);
    const cached = await readCachedResponse(key);
    if (cached) {
      if (options.refresh || Date.now() - cached.savedAt > DATA_CACHE_MAX_AGE) {
        refreshCachedResponse(key, path, params, cached);
      }
      return cached.value;
    }
    const generation = responseCacheGeneration;
    const value = await fetchApiValue(path, params);
    if (generation === responseCacheGeneration) await saveCachedResponse(key, value);
    return value;
  }
  const errorText = (error) => esc(error.message || 'Falha na consulta. Tente novamente.');
  const currentParams = () => ({ ...state.filter, stage: state.stage });
  function saoPauloToday() {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date()).reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  function monthBounds(month) {
    const [year, index] = month.split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, index, 0)).getUTCDate();
    return { start: `${month}-01`, end: `${month}-${String(lastDay).padStart(2, '0')}`, lastDay };
  }
  function monthShift(month, offset) {
    const [year, index] = month.split('-').map(Number);
    const date = new Date(Date.UTC(year, index - 1 + offset, 1));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  function monthLabel(month, options = { month: 'long', year: 'numeric' }) {
    const date = `${month}-01`;
    const value = human(date, options);
    return value.charAt(0).toLocaleUpperCase('pt-BR') + value.slice(1);
  }
  function menuDayLabel(date) {
    const parts = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'UTC', day: '2-digit', month: 'short', year: '2-digit',
    }).formatToParts(new Date(`${date}T12:00:00Z`));
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    const month = (values.month || '').replace(/\./g, '');
    return `${values.day} ${month.charAt(0).toLocaleUpperCase('pt-BR')}${month.slice(1)} ${values.year}`;
  }
  function periodEndForMonth(month, today = saoPauloToday()) {
    const bounds = monthBounds(month);
    return month === today.slice(0, 7) ? today : bounds.end;
  }
  function countPills(day = {}, { loading = false, unavailable = false } = {}) {
    const value = (count) => loading ? '<span class="funnel-count-spinner" aria-hidden="true"></span>'
      : unavailable ? '—' : number.format(count || 0);
    const label = loading ? 'Carregando contagens' : unavailable ? 'Contagens indisponíveis'
      : `${number.format(day.related || 0)} relacionados, ${number.format(day.relevant || 0)} relevantes, ${number.format(day.ai || 0)} analisados pela IA`;
    return `<span class="funnel-week-counts" aria-label="${label}"><span class="nav-count" title="Relacionados"><small>R</small>${value(day.related)}</span><span class="nav-count" title="Relevantes"><small>Rv</small>${value(day.relevant)}</span><span class="nav-count" title="Analisados pela IA"><small>IA</small>${value(day.ai)}</span></span>`;
  }
  function renderFunnelMarkup(days, { loading = false, unavailable = false, today, currentMonth, bounds, periods } = {}) {
    const sum = (entries) => entries.reduce((total, day) => ({
      related: total.related + (day.related || 0), relevant: total.relevant + (day.relevant || 0), ai: total.ai + (day.ai || 0),
    }), { related: 0, relevant: 0, ai: 0 });
    const currentMonthDays = days.filter((day) => day.date >= bounds.start && day.date <= periodEndForMonth(currentMonth, today));
    const currentMonthTotals = sum(currentMonthDays);
    let markup = `<a class="nav-sublink funnel-month-link ${state.monthView === currentMonth ? 'active' : ''}" href="#mes-${esc(currentMonth)}" data-funnel-month="${esc(currentMonth)}"><span>${esc(monthLabel(currentMonth, { month: 'long' }))}</span>${countPills(currentMonthTotals, { loading, unavailable })}</a>`;
    const currentWeek = Math.min(4, Math.ceil(Number(today.slice(8, 10)) * 4 / bounds.lastDay));
    const weekOrder = [...Array.from({ length: currentWeek }, (_, i) => currentWeek - i), ...Array.from({ length: 4 - currentWeek }, (_, i) => currentWeek + i + 1)];
    for (const week of weekOrder) {
      const firstDay = Math.floor((week - 1) * bounds.lastDay / 4) + 1;
      const lastDay = Math.floor(week * bounds.lastDay / 4);
      const weekStart = `${currentMonth}-${String(firstDay).padStart(2, '0')}`;
      const weekEnd = `${currentMonth}-${String(lastDay).padStart(2, '0')}`;
      const entries = days.filter((day) => day.date >= weekStart && day.date <= weekEnd).sort((a, b) => b.date.localeCompare(a.date));
      if (!entries.length && !loading && !unavailable) continue;
      const totals = sum(entries), open = today >= weekStart && today <= weekEnd;
      const daily = entries.map((day) => `<a class="nav-sublink ${state.focusedDate === day.date ? 'active' : ''}" href="#dia-${esc(day.date)}" data-funnel-day="${esc(day.date)}"><span>${esc(menuDayLabel(day.date))}</span>${countPills(day, { loading, unavailable })}</a>`).join('');
      markup += `<details class="funnel-week" data-week="${week}" ${open ? 'open' : ''}><summary><span class="funnel-week-label">Semana ${week}/4</span>${countPills(totals, { loading, unavailable })}</summary><div class="funnel-period-days">${daily}</div></details>`;
    }
    for (const period of periods.slice(1)) {
      const monthDays = days.filter((day) => day.date >= period.start && day.date <= period.end);
      const totals = sum(monthDays);
      markup += `<a class="nav-sublink funnel-month-link ${state.monthView === period.month ? 'active' : ''}" href="#mes-${esc(period.month)}" data-funnel-month="${esc(period.month)}"><span>${esc(monthLabel(period.month, { month: 'long' }))}</span>${countPills(totals, { loading, unavailable })}</a>`;
    }
    if (unavailable) markup += '<p class="funnel-nav-error" role="status">Contagens indisponíveis.</p>';
    return markup;
  }
  function renderFunnelNavigation() {
    const target = $('#funnel-period-nav');
    if (!target || !state.meta?.last) return;
    const request = ++state.navigationRequest;
    const today = saoPauloToday(), currentMonth = today.slice(0, 7), bounds = monthBounds(currentMonth);
    state.navigationMonth = currentMonth;
    const periods = [currentMonth, monthShift(currentMonth, -1), monthShift(currentMonth, -2), monthShift(currentMonth, -3)]
      .map((month) => ({ month, ...monthBounds(month), end: periodEndForMonth(month, today) }));
    const filter = state.filter || {};
    const key = JSON.stringify([today, filter.query || '', filter.uf || '', filter.area || '']);
    const loadingDays = Array.from({ length: Number(today.slice(8, 10)) }, (_, i) => ({
      date: `${currentMonth}-${String(i + 1).padStart(2, '0')}`,
    }));
    const hasData = state.navigationLoadedKey === key;
    if (!hasData) {
      target.setAttribute('aria-busy', 'true');
      target.innerHTML = renderFunnelMarkup(loadingDays, { loading: true, today, currentMonth, bounds, periods });
    }
    api('days', { start: periods[3].start, end: today, stage: 'base', query: filter.query || '', uf: filter.uf || '', area: filter.area || '' }).then(({ days }) => {
      if (request !== state.navigationRequest) return;
      state.navigationLoadedKey = key;
      target.setAttribute('aria-busy', 'false');
      target.innerHTML = renderFunnelMarkup(days, { today, currentMonth, bounds, periods });
    }).catch(() => {
      if (request !== state.navigationRequest) return;
      if (!hasData) {
        target.setAttribute('aria-busy', 'false');
        target.innerHTML = renderFunnelMarkup(loadingDays, { unavailable: true, today, currentMonth, bounds, periods });
      }
    });
  }

  function prepareInterface() {
    $('.intro-date span').textContent = 'Consultando as bases…';
    $('#overview-title').textContent = 'Última data com publicações';
    $('.section-aside').textContent = 'Dados coletados do PNCP';
    $('.metric-total > p').textContent = 'Publicações na última data disponível';
    $('.metric-direct .card-label').textContent = 'SINAIS DIRETOS';
    $('.metric-direct > p').textContent = 'Registros com sinal textual do perfil';
    $('.metric-direct .metric-footer').lastChild.textContent = 'Classificação determinística';
    $('.metric-attention .card-label').textContent = 'ATENÇÃO';
    $('.metric-attention > p').textContent = 'Quase aderentes; revisar o contexto';
    $('.metric-attention .metric-footer').lastChild.textContent = 'Revisão de contexto';
    $('.chart-legend span:last-child').textContent = 'Dados coletados';
    $('.page-footer span:last-child').textContent = 'Consulta às bases locais · situação conforme a coleta';
    $('.dialog-head .overline').textContent = 'PUBLICAÇÃO DO PNCP';
    $('#query').placeholder = 'Objeto, órgão, município ou número PNCP';
    $('#query').maxLength = 200;
    $('#filter-panel').style.maxHeight = '80vh';
    $('#filter-panel').style.overflowY = 'auto';
    $('#filter-form .field-hint').textContent = 'Carregando cobertura das bases…';
    $('[data-preset="1"]').textContent = 'Última data';
    $('#feed-title').textContent = 'Funil';
    $('#load-more').hidden = true;
    $('#feed-end-text').hidden = true;
    // Compatível também com a estrutura anterior, sem as rotas da sidebar.
    document.querySelectorAll('.side-nav > .nav-link').forEach((link, i) => { if (!link.dataset.route) link.dataset.route = i ? 'opportunities' : 'radar'; });
    const brand = $('.brand');
    if (!brand.dataset.route) brand.dataset.route = 'radar';
  }

  function renderMetadata(meta) {
    state.meta = meta;
    $('.intro-date span').textContent = meta.last ? `Última publicação: ${shortDate(meta.last)}` : 'Preparando catálogo local…';
    $('#overview-title').textContent = meta.last ? `Publicações de ${human(meta.last, { day: '2-digit', month: 'long', year: 'numeric' })}` : 'Preparando catálogo local';
    $('#total-count').textContent = number.format(meta.latestTotal);
    $('#processed-count').textContent = `${number.format(meta.total)} registros únicos nas bases`;
    $('#direct-count').textContent = '—';
    $('#direct-percent').textContent = '';
    $('#attention-count').textContent = '…';
    $('#attention-percent').textContent = '';
    $('#nav-highlights-count')?.replaceChildren(document.createTextNode('—'));
    $('#nav-alerts-count')?.replaceChildren(document.createTextNode('—'));
    const ranges = meta.ranges.map((r) => r.start === r.end ? shortDate(r.start) : `${shortDate(r.start)} a ${shortDate(r.end)}`).join('; ');
    const collected = meta.lastCollected ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(new Date(meta.lastCollected)) : 'não informada';
    $('#partial-note').textContent = meta.total
      ? `Datas indexadas: ${ranges}. ${meta.pendingDays.length} base(s) ainda em importação. Atualizado em ${collected}. A triagem textual é exploratória e não confirma aderência nem situação atual.`
      : 'O catálogo local está sendo preparado em segundo plano; a tela exibirá os registros conforme os lotes forem persistidos.';
    if (meta.profileError) $('#partial-note').textContent += ` ${meta.profileError}`;
    const max = Math.max(...meta.week.map((day) => day.total), 1);
    $('#chart').innerHTML = meta.week.map((day) => {
      const coverage = day.coverage === 'complete' ? 'coleta marcada como concluída' : day.coverage === 'partial' ? 'coleta parcial' : 'cobertura não confirmada';
      const title = `${shortDate(day.date)}: ${number.format(day.total)} publicações; ${coverage}`;
      return `<div class="chart-bar-item ${day.date === meta.last ? 'today' : ''}" tabindex="0" title="${esc(title)}" aria-label="${esc(title)}"><div class="chart-track"><div class="chart-bar" style="--bar:${Math.round(day.total * 100 / max)}%"></div></div><span class="chart-date">${human(day.date, { day: '2-digit', month: '2-digit' })}${day.coverage !== 'complete' ? '*' : ''}</span></div>`;
    }).join('');
    $('#filter-area').innerHTML = '<option value="">Todas as áreas</option>' + meta.categories.map((c) => `<option value="${c.id}">${esc(c.title)} · ${c.weight}%</option>`).join('');
    $('#filter-area').disabled = !meta.categories.length;
    $('#filter-uf').innerHTML = '<option value="">Todas as UFs</option>' + meta.states.map((uf) => `<option>${esc(uf)}</option>`).join('');
    for (const id of ['date-start', 'date-end']) {
      $(`#${id}`).min = meta.first || ''; $(`#${id}`).max = meta.last || '';
    }
    $('#filter-form .field-hint').textContent = meta.first && meta.last
      ? `Bases locais entre ${shortDate(meta.first)} e ${shortDate(meta.last)}. Áreas são sinais do objeto e da informação complementar.`
      : 'Aguarde a indexação inicial das bases locais.';
  }

  async function renderCandidateCount(meta) {
    if (meta.profileError) { $('#attention-count').textContent = '—'; $('#direct-count').textContent = '—'; return; }
    try {
      const [direct, attention] = await Promise.all([
        api('days', { start: meta.last, end: meta.last, stage: 'relevant', classification: 'relevant' }),
        api('days', { start: meta.last, end: meta.last, stage: 'attention' })
      ]);
      if (state.meta !== meta) return;
      $('#attention-count').textContent = number.format(attention.total);
      $('#direct-count').textContent = number.format(direct.total);
      $('#direct-percent').textContent = '';
      $('#attention-percent').textContent = '';
    } catch {
      if (state.meta === meta) { $('#attention-count').textContent = '—'; $('#direct-count').textContent = '—'; }
    }
  }

  let collectorPollBusy = false;
  async function pollCollectorStatus() {
    if (collectorPollBusy) return;
    collectorPollBusy = true;
    const badge = $('#collector-status');
    const label = $('#collector-status-label');
    try {
      const status = await api('collector');
      const stateName = status.worker_alive === false && status.state !== 'iniciando'
        ? 'offline' : (status.state || 'offline');
      const labels = {
        iniciando: 'Coletor iniciando',
        coletando: 'Coletor online · coletando',
        aguardando: 'Coletor online · aguardando',
        erro: 'Coletor com erro',
        offline: 'Coletor offline'
      };
      const progress = status.day ? ` · ${shortDate(status.day)}` : '';
      const page = status.page ? ` · página ${status.page}${status.pages ? `/${status.pages}` : ''}` : '';
      badge.dataset.state = stateName;
      label.textContent = `${labels[stateName] || 'Estado do coletor desconhecido'}${stateName === 'coletando' ? progress + page : ''}`;
      badge.title = [status.message, status.last_error].filter(Boolean).join(' · ');
    } catch (error) {
      badge.dataset.state = 'offline';
      label.textContent = 'Coletor offline';
      badge.title = error.message || 'Não foi possível consultar o estado do coletor.';
    } finally {
      collectorPollBusy = false;
    }
  }
  let pipelinePollBusy = false, pipelineRefreshAt = 0;
  async function pollPipelineStatus() {
    if (pipelinePollBusy) return;
    pipelinePollBusy = true;
    try {
      const status = await api('pipeline');
      if (state.meta) {
        const previous = state.meta.pipeline?.imported || 0;
        const previousRevision = state.meta.pipeline?.search_revision ?? 0;
        const changed = status.imported !== previous || status.search_revision !== previousRevision;
        if (changed && Date.now() - pipelineRefreshAt > 15000) {
          pipelineRefreshAt = Date.now();
          await clearResponseCache();
          const meta = await api('bootstrap');
          renderMetadata(meta);
          if (meta.last) renderCandidateCount(meta);
          renderFunnelNavigation();
          if (state.route === 'opportunities' && state.filter) state.monthView ? renderMonth(state.monthView, { preserveState: true }) : renderFeed({ preserveState: true });
          if (state.detailId && $('#details').open) showDetails(state.detailId, false, state.opener);
        }
      }
    } catch { /* O endpoint do pipeline pode ainda estar iniciando. */ }
    finally { pipelinePollBusy = false; }
  }

  function populateForm() {
    if (!state.filter) return;
    $('#query').value = state.filter.query;
    $('#date-start').value = state.filter.start;
    $('#date-end').value = state.filter.end;
    $('#filter-view').value = 'all';
    $('#filter-area').value = state.filter.area;
    $('#filter-uf').value = state.filter.uf;
    $('#filter-error').textContent = '';
  }
  function routeFromHash() {
    const month = /^#mes-(\d{4}-\d{2})$/.exec(location.hash)?.[1];
    const day = /^#dia-(\d{4}-\d{2}-\d{2})$/.exec(location.hash)?.[1];
    const wasPeriod = state.monthView || state.focusedDate;
    state.monthView = month || null;
    state.focusedDate = day || null;
    if (state.filter && month) {
      const bounds = monthBounds(month);
      state.filter = { ...state.filter, start: bounds.start, end: bounds.end };
    } else if (state.filter && day) state.filter = { ...state.filter, start: day, end: day };
    else if (state.filter && wasPeriod && state.meta?.defaultStart && state.meta?.last) {
      state.filter = { ...state.filter, start: state.meta.defaultStart, end: state.meta.last };
    }
    return month || day ? 'opportunities' : Object.keys(routes).find((route) => routes[route] === location.hash) || 'radar';
  }
  function dayState(date) {
    if (!state.dayStates.has(date)) state.dayStates.set(date, {
      stage: 'data', views: new Map(), report: null, reportPage: 0, reportRequest: 0,
      reportOpen: false, settingsOpen: false, reportLoading: false, reportError: null,
      messages: [], chatLoading: false, chatError: null, chatLoaded: false, focusedRecordId: null,
    });
    return state.dayStates.get(date);
  }
  function viewState(day, stage) {
    const stateForDay = dayState(day.date);
    if (!stateForDay.views.has(stage)) stateForDay.views.set(stage, {
      page: 0, total: null, expanded: false, items: [], loading: false, error: null, request: 0,
    });
    return stateForDay.views.get(stage);
  }
  function row(item) {
    const title = (item.title || 'Objeto não informado').length > 190 ? item.title.slice(0, 187) + '…' : item.title || 'Objeto não informado';
    const areas = Array.isArray(item.areas) ? item.areas : [];
    const category = areas.map((area) => area.title).join('; ') || 'Evidência textual a revisar';
    const nearMiss = item.relatedStatus === 'attention';
    const classification = item.classification === 'highlight' ? 'Destaque' : item.classification === 'attention' || nearMiss || item.status === 'insufficient' ? 'Atenção' : labels[item.status] || 'Sem triagem';
    const failed = Array.isArray(item.relatedEvidence) ? item.relatedEvidence : [];
    const missed = failed.map((index) => state.relatedConfig?.conditions?.[index]).filter(Boolean).map((condition) =>
      condition.operator === 'contains' ? `Não encontrou “${condition.value}”` : `Encontrou o termo excluído “${condition.value}”`);
    const explanation = nearMiss && missed.length ? `Quase passou · ${missed.join('; ')}` : item.summary || item.reason || '';
    const statusClass = nearMiss || item.status === 'insufficient' ? 'insufficient' : item.status || item.classification || 'pending';
    return `<tr><td><button type="button" class="opportunity-name" data-detail="${esc(item.id)}">${esc(title)}</button><span class="cell-sub opportunity-reason">${esc(explanation)}</span></td><td>${esc(item.org || 'Não informado')}<span class="cell-sub">${esc(item.city || 'Não informado')} · ${esc(item.uf || '—')}</span></td><td><span class="status ${esc(statusClass)}">${esc(classification)}</span><span class="cell-sub">${item.score === null || item.score === undefined ? esc(category) : `Nota ${number.format(item.score)} · ${esc(category)}`}</span></td><td>${item.deadline ? esc(shortDate(item.deadline)) : 'Não informado'}<span class="cell-sub">${esc(item.situation || 'Prazo informado')}</span></td><td>${item.value === null || item.value === undefined ? 'Não informado' : esc(money.format(item.value))}<span class="cell-sub">Estimado na coleta</span></td><td><button type="button" class="source-button" data-detail="${esc(item.id)}" data-source="true">PNCP</button></td></tr>`;
  }
  function resultsTable(items, day, label) {
    const periodLabel = day.period ? monthLabel(day.period.month) : dateTabLabel(day.date);
    return items.length ? `<div class="table-scroll" tabindex="0" role="region" aria-label="${esc(label)} de ${esc(periodLabel)}"><table class="opportunity-table"><thead><tr><th scope="col">PUBLICAÇÃO</th><th scope="col">ÓRGÃO / ENTIDADE</th><th scope="col">ADERÊNCIA</th><th scope="col">PRAZO / SITUAÇÃO</th><th scope="col">VALOR</th><th scope="col">FONTE</th></tr></thead><tbody>${items.map(row).join('')}</tbody></table></div>` : `<p class="empty-state">Nenhum registro ${label === 'Dados brutos' ? 'coletado' : 'encontrado'} neste ${day.period ? 'mês' : 'dia'}.</p>`;
  }
  function conditionRows(day) {
    const conditions = state.relatedDraft || state.relatedConfig?.conditions || [];
    const contains = conditions.filter((condition) => condition.operator === 'contains').map((condition) => condition.value);
    const excludes = conditions.filter((condition) => condition.operator === 'not_contains').map((condition) => condition.value);
    const prefix = `related-${day.date}`;
    return `<div class="related-term-row"><label for="${prefix}-contains">Contém</label><input id="${prefix}-contains" data-related-contains maxlength="1500" value="${esc(contains.join(', '))}" placeholder="Separe os termos por vírgula" autocomplete="off"></div><div class="related-term-row"><label for="${prefix}-excludes">Não contém</label><input id="${prefix}-excludes" data-related-excludes maxlength="1500" value="${esc(excludes.join(', '))}" placeholder="Opcional · separe os termos por vírgula" autocomplete="off"></div>`;
  }
  function dateTabLabel(date) {
    return human(date, { day: '2-digit', month: 'short', year: '2-digit' }).replace(/\./g, '').toUpperCase();
  }
  function compactDataTabDate(date) {
    const parts = new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC', day: '2-digit', month: 'short', year: '2-digit' })
      .formatToParts(new Date(`${date.slice(0, 10)}T12:00:00Z`));
    return parts.filter(({ type }) => ['day', 'month', 'year'].includes(type))
      .map(({ type, value }) => type === 'month' ? value.replaceAll('.', '').toUpperCase() : value)
      .join('');
  }
  function relatedEditor(day) {
    const config = state.relatedConfig;
    const pending = config?.configured && !config.complete;
    const note = !config?.configured ? 'Defina os termos e execute para classificar os registros.'
      : pending ? `Aplicando ao histórico · ${number.format(config.cursor || 0)} percorridos; ${number.format(config.matched || 0)} relacionados até agora.`
      : `Filtro salvo · ${number.format(config.matched || 0)} relacionados; ${number.format(config.attention || 0)} quase aderentes com sinal do perfil.`;
    return `<section class="related-editor" aria-label="Filtro global de relacionados"><div class="related-editor-head"><div><strong>Filtro de Relacionados</strong></div></div><form data-related-form="${esc(day.date)}"><div class="related-condition-list">${conditionRows(day)}</div><div class="related-editor-foot"><p class="settings-note sr-only" data-related-status role="status">${esc(note)}</p><button class="primary-button" type="submit" data-related-submit>Executar</button></div></form></section>`;
  }
  function aiHtml(day) {
    const s = dayState(day.date), report = s.report;
    const periodLabel = day.period ? `o mês de ${monthLabel(day.period.month)}` : 'este dia';
    const reportLabel = day.period ? `Relatório do mês · ${monthLabel(day.period.month)}` : `Relatório do dia · ${dateTabLabel(day.date)}`;
    const enabled = Boolean(state.meta?.pipeline?.ai_enabled);
    const summary = !report ? 'Carregando análises salvas…' : !report.configured ? 'Configure e execute o filtro de Relacionados para selecionar os registros.'
      : !enabled && !report.analyzed ? `${number.format(report.total || 0)} registros elegíveis; chamadas de embeddings e LLM desativadas no servidor.`
      : `${number.format(report.analyzed)} analisados · ${number.format(report.pending)} aguardando · ${number.format(report.highlights)} destaques · ${number.format(report.attention)} atenção`;
    const items = report?.items?.length ? `<ul class="ai-report-list">${report.items.map((item) => `<li><strong>${esc(item.title || 'Objeto não informado')}</strong><span>${item.score === null ? 'Sem nota' : `Nota ${number.format(item.score)}`} · ${esc(item.org || 'Órgão não informado')}</span><p>${esc(item.summary || item.reason || '')}</p></li>`).join('')}</ul>` : `<p class="empty-state">Ainda não há análises persistidas para ${periodLabel}.</p>`;
    const reportLimit = report?.limit || 50;
    const reportPages = Math.max(1, Math.ceil((report?.analyzed || 0) / reportLimit));
    const reportFrom = report?.items?.length ? (report.offset || 0) + 1 : 0;
    const reportTo = report?.items?.length ? (report.offset || 0) + report.items.length : 0;
    const reportPager = report?.configured && reportPages > 1
      ? `<div class="day-actions" aria-label="Paginação do relatório de IA"><span>Exibindo ${number.format(reportFrom)}–${number.format(reportTo)} de ${number.format(report.analyzed)} análises</span><button type="button" class="day-action" data-ai-page="prev" ${s.reportPage === 0 || s.reportLoading ? 'disabled' : ''}>Anterior</button><span>Página ${s.reportPage + 1} de ${reportPages}</span><button type="button" class="day-action" data-ai-page="next" ${s.reportPage >= reportPages - 1 || s.reportLoading ? 'disabled' : ''}>Próxima</button></div>`
      : '';
    const reportArea = s.reportLoading ? '<p class="empty-state" role="status">Consultando análises salvas…</p>'
      : s.reportError ? `<p class="empty-state" role="alert">${errorText(s.reportError)} <button type="button" class="day-action" data-retry>Atualizar</button></p>`
      : `<details class="ai-report" ${s.reportOpen || !report?.analyzed ? 'open' : ''}><summary>${esc(reportLabel)} · ${esc(summary)}</summary><div class="ai-report-body"><p>Resumo formado pelas análises individuais já persistidas; abrir esta aba não gera novas chamadas.</p>${items}${reportPager}</div></details>`;
    const messages = s.messages.map((message) => `<div class="chat-message ${message.role === 'assistant' ? 'assistant' : 'user'}"><strong>${message.role === 'assistant' ? 'IA' : 'Você'}</strong><p>${esc(message.content)}</p></div>`).join('');
    const chatNote = !enabled ? 'Chat indisponível: chamadas de IA estão desativadas no servidor.' : s.chatError ? esc(s.chatError) : '';
    const chat = `<section class="ai-chat"><h4>Converse sobre ${periodLabel}</h4><div class="chat-messages" data-chat-messages="${esc(day.date)}" aria-live="polite">${s.chatLoading ? '<p role="status">Carregando conversa…</p>' : messages || `<p class="empty-state">Faça uma pergunta sobre os registros de ${periodLabel}.</p>`}</div><form data-chat-form="${esc(day.date)}"><label class="sr-only" for="chat-question-${esc(day.date)}">Pergunta sobre ${periodLabel}</label><textarea id="chat-question-${esc(day.date)}" data-chat-question rows="2" maxlength="4000" placeholder="Pergunte sobre os registros de ${periodLabel}" ${enabled ? '' : 'disabled'} required></textarea><button class="primary-button" type="submit" ${enabled ? '' : 'disabled'}>Enviar</button></form><p class="settings-note" data-chat-status role="status">${chatNote}</p></section>`;
    const config = state.config;
    const settings = `<details class="ai-settings" ${s.settingsOpen ? 'open' : ''}><summary>Configurar análise</summary><div><label>Instrução para o LLM<textarea data-ai-prompt rows="5" maxlength="4000">${esc(config?.prompt || '')}</textarea></label><label>Nota mínima para destaque <output data-ai-threshold-value>${number.format(config?.threshold ?? 80)}</output><input data-ai-threshold type="range" min="0" max="100" step="5" value="${config?.threshold ?? 80}"></label><button type="button" class="primary-button" data-ai-save>Salvar configuração</button><p class="settings-note" data-ai-config-status>${config ? 'Configuração salva no catálogo.' : 'Carregando configuração…'}</p><p class="ai-gate-note">${enabled ? 'Chamadas habilitadas na inicialização do servidor.' : 'Chamadas externas permanecem desativadas.'}</p></div></details>`;
    return `<section class="ai-day-panel"><h4>IA · ${esc(day.period ? monthLabel(day.period.month) : dateTabLabel(day.date))}</h4>${reportArea}${chat}${settings}</section>`;
  }
  function dayHtml(day) {
    const s = dayState(day.date), stage = s.stage;
    const data = viewState(day, stage);
    const counts = { data: day.total, related: day.related || 0, relevant: day.relevant || 0, ai: day.ai || 0 };
    const tabs = [['data', day.period ? monthLabel(day.period.month, { month: 'short', year: '2-digit' }).replace(/\./g, '').toUpperCase() : compactDataTabDate(day.date), counts.data], ['related', 'Relacionados', counts.related], ['relevant', 'Relevante', counts.relevant], ['ai', 'IA', counts.ai]]
      .map(([key, title, count]) => `<button type="button" id="tab-${day.date}-${key}" role="tab" class="day-tab ${stage === key ? 'active' : ''}" data-day-stage="${key}" aria-selected="${stage === key}" aria-controls="panel-${day.date}">${esc(title)} <span class="day-tab-count">${number.format(count)}</span></button>`).join('');
    let content = '';
    let footer = '';
    if (stage === 'ai') content = aiHtml(day);
    else {
      const total = data.total ?? (stage === 'data' ? day.total : stage === 'related' ? day.related || 0 : day.relevant || 0);
      const limit = day.period ? 50 : data.expanded ? 100 : 20;
      const pages = Math.max(1, Math.ceil(total / limit));
      const from = data.items.length ? data.page * limit + 1 : 0;
      const to = data.items.length ? data.page * limit + data.items.length : 0;
      if (stage === 'related') content += relatedEditor(day);
      if (data.loading && !data.items.length) content += '<p class="empty-state" role="status">Carregando registros salvos…</p>';
      else if (data.error && !data.items.length) content += `<p class="empty-state" role="alert">${errorText(data.error)} <button type="button" class="day-action" data-retry>Tentar novamente</button></p>`;
      else if (stage === 'relevant') {
        const direct = data.items.filter((item) => item.relatedStatus === 'matched' && item.status === 'potential');
        const attention = data.items.filter((item) => item.relatedStatus === 'attention' || item.status === 'insufficient');
        content += `<section class="relevant-results"><h4>Relevante <span class="day-tab-count">${number.format(Math.max(0, (day.relevant || 0) - (day.attention || 0)))}</span></h4>${resultsTable(direct, day, 'Relevante')}</section><section class="attention-subcard"><h4>Atenção <span class="day-tab-count">${number.format(day.attention || 0)}</span></h4><p>Quase passou no filtro ou exige validação do contexto.</p>${resultsTable(attention, day, 'Atenção')}</section>`;
      } else content += resultsTable(data.items, day, stage === 'data' ? 'Dados brutos' : 'Relacionados');
      if (data.loading && data.items.length) content += '<p class="settings-note" role="status">Atualizando resultados…</p>';
      if (data.error && data.items.length) content += `<p class="settings-note" role="status">Falha ao atualizar; resultados anteriores mantidos. ${errorText(data.error)} <button type="button" class="day-action" data-retry>Tentar novamente</button></p>`;
      footer = `<div class="day-footer"><span>Mostrando ${number.format(from)}–${number.format(to)} de ${number.format(total)}</span><div class="day-actions">${pages > 1 ? `<button type="button" class="day-action" data-page="prev" ${data.page === 0 || data.loading ? 'disabled' : ''}>Anterior</button><span>Página ${data.page + 1} de ${pages}</span><button type="button" class="day-action" data-page="next" ${data.page >= pages - 1 || data.loading ? 'disabled' : ''}>Próxima</button>` : ''}${!day.period && total > 20 ? `<button type="button" class="day-action" data-expand>${data.expanded ? '20 por página' : '100 por página'}</button>` : ''}</div></div>`;
    }
    const periodLabel = day.period ? monthLabel(day.period.month) : dateTabLabel(day.date);
    return `<article class="day-card" data-day="${esc(day.date)}" aria-busy="${stage !== 'ai' && data.loading}"><div class="day-tabs" role="tablist" aria-label="Resultados de ${esc(periodLabel)}">${tabs}</div><div class="day-panel" id="panel-${esc(day.date)}" role="tabpanel" aria-labelledby="tab-${esc(day.date)}-${stage}">${content}</div>${footer}</article>`;
  }
  function replaceDay(day, focus) {
    const root = state.renderTarget || $('#feed');
    const card = root.querySelector(`[data-day="${day.date}"]`);
    if (!card) return;
    card.outerHTML = dayHtml(day);
    if (focus) root.querySelector(`[data-day="${day.date}"] ${focus}`)?.focus({ preventScroll: true });
  }
  async function loadChat(day) {
    const s = dayState(day.date);
    if (s.chatLoaded || s.chatLoading) return;
    s.chatLoading = true; replaceDay(day);
    try {
      const scope = day.period ? { start: day.period.start, end: day.period.end } : { day: day.date };
      const key = day.period ? day.period.month : day.date;
      let id = null;
      try { id = localStorage.getItem(`pncp-ai-chat-${key}`); } catch { /* Conversa permanece na sessão. */ }
      const result = await api('ai-chat', { ...scope, conversationId: id || '' });
      s.chatId = result.conversationId || id || null;
      s.messages = result.messages || [];
      s.chatLoaded = true;
    } catch (error) { s.chatError = error.message; }
    finally { s.chatLoading = false; replaceDay(day); }
  }
  async function loadAiDay(day, focus, requestedPage = dayState(day.date).reportPage) {
    const s = dayState(day.date);
    const generation = state.generation, request = ++s.reportRequest;
    s.reportLoading = true; s.reportError = null; replaceDay(day);
    try {
      if (!state.config) state.config = await api('funnel-config');
      const params = { query: state.filter.query || '', uf: state.filter.uf || '', area: state.filter.area || '', limit: 50, offset: requestedPage * 50 };
      if (day.period) Object.assign(params, { start: day.period.start, end: day.period.end });
      else params.day = day.date;
      const report = await api('ai-report', params);
      if (generation !== state.generation || request !== s.reportRequest) return;
      const pages = Math.max(1, Math.ceil((report.analyzed || 0) / 50));
      if (requestedPage >= pages) { s.reportLoading = false; return loadAiDay(day, focus, pages - 1); }
      s.report = report;
      s.reportPage = requestedPage;
    } catch (error) { if (generation === state.generation && request === s.reportRequest) s.reportError = error; }
    if (generation !== state.generation || request !== s.reportRequest) return;
    s.reportLoading = false;
    replaceDay(day, focus); loadChat(day);
  }
  async function loadDay(day, focus, requested = {}) {
    const s = dayState(day.date), stage = s.stage;
    if (stage === 'ai') return loadAiDay(day);
    const view = viewState(day, stage), generation = state.generation, request = ++view.request;
    view.loading = true; view.error = null; replaceDay(day);
    const expanded = requested.expanded ?? view.expanded;
    const total = stage === 'data' ? day.total : stage === 'related' ? day.related || 0 : day.relevant || 0;
    const limit = day.period ? 50 : expanded ? 100 : 20;
    const page = Math.min(requested.page ?? view.page, Math.max(0, Math.ceil(total / limit) - 1));
    const params = { ...currentParams(), stage: stage === 'data' ? 'base' : stage,
      limit, offset: page * limit };
    if (day.period) { params.start = day.period.start; params.end = day.period.end; }
    else params.day = day.date;
    if (stage === 'relevant') params.classification = '';
    try {
      const result = await api('records', params);
      if (state.generation !== generation || view.request !== request) return;
      view.items = result.items;
      view.page = page;
      view.total = total;
      view.expanded = expanded;
    } catch (error) { if (state.generation !== generation || view.request !== request) return; view.error = error; }
    view.loading = false;
    replaceDay(day, focus);
  }
  function syncRelatedDraft(form) {
    if (!form) return;
    const splitTerms = (selector) => (form.querySelector(selector)?.value || '').split(',').map((term) => term.trim()).filter(Boolean);
    const contains = splitTerms('[data-related-contains]');
    const excludes = splitTerms('[data-related-excludes]');
    state.relatedDraft = [
      ...contains.map((value, index) => ({ operator: 'contains', value, join: index ? 'or' : 'and' })),
      ...excludes.map((value) => ({ operator: 'not_contains', value, join: 'and' })),
    ];
  }
  async function saveRelatedConfiguration(form) {
    syncRelatedDraft(form);
    const button = form.querySelector('[data-related-submit]');
    const status = form.querySelector('[data-related-status]');
    if (!state.relatedDraft.some((condition) => condition.operator === 'contains')) {
      if (status) status.textContent = 'Informe ao menos um termo em Contém.';
      return;
    }
    if (state.relatedDraft.length > 12) {
      if (status) status.textContent = 'Use no máximo 12 termos, somando Contém e Não contém.';
      return;
    }
    if (state.relatedDraft.some((condition) => condition.value.length > 120)) {
      if (status) status.textContent = 'Cada termo pode ter até 120 caracteres.';
      return;
    }
    button.disabled = true;
    if (status) status.textContent = 'Salvando o filtro e iniciando aplicação ao histórico…';
    try {
      const response = await fetch('/api/related-config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conditions: state.relatedDraft }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Não foi possível aplicar o filtro.');
      await clearResponseCache();
      state.relatedConfig = result;
      state.relatedDraft = result.conditions || [];
      if (status) status.textContent = result.complete
        ? `Filtro salvo · ${number.format(result.matched)} relacionados; ${number.format(result.attention || 0)} quase aderentes.`
        : 'Filtro salvo · aplicando ao histórico em segundo plano.';
      renderFunnelNavigation();
      if (state.monthView) renderMonth(state.monthView); else renderFeed();
    } catch (error) {
      if (status) status.textContent = error.message;
    } finally { button.disabled = false; }
  }
  let relatedPollBusy = false;
  async function pollRelatedConfiguration() {
    if (relatedPollBusy || !state.relatedConfig?.configured || state.relatedConfig.complete) return;
    relatedPollBusy = true;
    try {
      const previous = state.relatedConfig;
      const result = await api('related-config');
      state.relatedConfig = result;
      const note = !result.complete
        ? `Aplicando ao histórico · ${number.format(result.cursor || 0)} de ${number.format(result.total || 0)} percorridos; ${number.format(result.matched || 0)} relacionados até agora.`
        : `Filtro salvo · ${number.format(result.matched || 0)} relacionados; ${number.format(result.attention || 0)} quase aderentes com sinal do perfil.`;
      document.querySelectorAll('[data-related-status]').forEach((element) => { element.textContent = note; });
      if (result.complete && !previous.complete) {
        renderFunnelNavigation();
        if (state.route === 'opportunities' && state.filter) state.monthView ? renderMonth(state.monthView) : renderFeed();
      }
    } catch { /* A próxima consulta periódica atualiza o progresso. */ }
    finally { relatedPollBusy = false; }
  }
  async function submitChat(form) {
    const day = state.days.find((entry) => entry.date === form.dataset.chatForm);
    if (!day) return;
    const dayStateValue = dayState(day.date);
    const input = form.querySelector('[data-chat-question]');
    const question = input.value.trim();
    if (!question || dayStateValue.chatLoading) return;
    const caret = input.selectionStart;
    dayStateValue.messages = [...dayStateValue.messages, { role: 'user', content: question }];
    dayStateValue.chatLoading = true; dayStateValue.chatError = null;
    replaceDay(day);
    try {
      const response = await fetch('/api/ai-chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(day.period ? { start: day.period.start, end: day.period.end } : { day: day.date }),
          question, conversationId: dayStateValue.chatId || undefined,
          context: {
            stage: 'ai', recordId: dayStateValue.focusedRecordId || null,
            focus: state.lastFocusTarget || 'conversa da aba IA', caret,
            pointer: state.lastPointerTarget || '',
            filters: state.filter || {},
          },
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'A conversa não pôde ser processada.');
      await clearResponseCache();
      dayStateValue.chatId = result.conversationId;
      try { localStorage.setItem(`pncp-ai-chat-${day.period ? day.period.month : day.date}`, result.conversationId); } catch { /* A conversa continua salva no servidor. */ }
      dayStateValue.messages = [...dayStateValue.messages, { role: 'assistant', content: result.answer }];
      dayStateValue.chatLoaded = true;
    } catch (error) { dayStateValue.chatError = error.message; }
    finally { dayStateValue.chatLoading = false; replaceDay(day); }
  }
  async function saveFunnelConfig(button) {
    const card = button.closest('[data-day]');
    const status = card?.querySelector('[data-ai-config-status]');
    const prompt = card?.querySelector('[data-ai-prompt]')?.value || '';
    const threshold = Number(card?.querySelector('[data-ai-threshold]')?.value);
    button.disabled = true;
    try {
      const response = await fetch('/api/funnel-config', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, threshold }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Não foi possível salvar a configuração.');
      await clearResponseCache();
      state.config = result;
      if (status) status.textContent = result.aiEnabled ? 'Salvo; os registros elegíveis entram na fila.' : 'Salvo. Nenhuma chamada de IA foi feita.';
    } catch (error) { if (status) status.textContent = error.message; }
    finally { button.disabled = false; }
  }
  function observeEnd() {
    state.observer?.disconnect();
    if (state.renderTarget) return;
    if (state.route === 'radar' || state.busy || state.shown >= state.days.length || !('IntersectionObserver' in window)) return;
    const cards = (state.renderTarget || $('#feed')).querySelectorAll('.day-card');
    const target = cards[cards.length - 1];
    if (!target) return;
    state.observer = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) appendDays(); }, { rootMargin: '0px 0px 200px 0px' });
    state.observer.observe(target);
  }
  async function appendDays() {
    if (state.busy || state.shown >= state.days.length) return;
    state.busy = true; state.observer?.disconnect();
    const generation = state.generation, next = state.days.slice(state.shown, state.shown + 3);
    state.shown += next.length;
    (state.renderTarget || $('#feed')).insertAdjacentHTML('beforeend', next.map(dayHtml).join(''));
    if (!state.renderTarget) $('#load-more').disabled = true;
    await Promise.all(next.map((day) => loadDay(day)));
    if (generation !== state.generation) return;
    state.busy = false;
    if (!state.renderTarget) {
      $('#load-more').disabled = false;
      $('#load-more').hidden = state.shown >= state.days.length;
      $('#feed-end-text').hidden = !$('#load-more').hidden;
      observeEnd();
    }
  }
  async function renderFeed({ preserveState = false } = {}) {
    if (!state.filter) return;
    const previousShown = preserveState ? state.shown : 0;
    const generation = ++state.generation;
    state.stage = 'base';
    state.observer?.disconnect(); state.busy = false; state.renderTarget = null;
    const filter = currentParams();
    if (state.focusedDate) { filter.start = state.focusedDate; filter.end = state.focusedDate; }
    try {
      const result = await api('days', filter);
      if (generation !== state.generation) return;
      state.days = result.days;
      if (preserveState) {
        const visibleDates = new Set(state.days.map((day) => day.date));
        for (const date of state.dayStates.keys()) if (!visibleDates.has(date)) state.dayStates.delete(date);
      } else state.dayStates.clear();
      state.shown = 0; state.busy = false;
      if (!result.total) {
        $('#feed').innerHTML = '<p class="empty-state">Nenhuma publicação encontrada neste período e filtro.</p>';
        $('#load-more').hidden = true; $('#feed-end-text').hidden = true;
        return;
      }
      state.renderTarget = document.createElement('div');
      const targetShown = Math.min(state.days.length, Math.max(3, previousShown));
      while (state.shown < targetShown) await appendDays();
      if (generation !== state.generation) return;
      $('#feed').innerHTML = state.renderTarget.innerHTML;
      state.renderTarget = null;
      $('#load-more').disabled = false;
      $('#load-more').hidden = state.shown >= state.days.length;
      $('#feed-end-text').hidden = !$('#load-more').hidden;
      observeEnd();
    } catch (error) {
      if (generation !== state.generation) return;
      state.renderTarget = null;
      state.busy = false;
      if (!$('#feed').querySelector('[data-day], .empty-state')) {
        $('#feed').innerHTML = `<p class="empty-state" role="alert">${errorText(error)} <button class="day-action" type="button" data-refresh>Tentar novamente</button></p>`;
      } else {
        $('#partial-note').textContent = `A atualização do catálogo falhou; os dados exibidos foram mantidos. ${errorText(error)}`;
      }
    }
  }
  async function renderMonth(month, { preserveState = false } = {}) {
    if (!state.filter) return;
    const generation = ++state.generation;
    state.stage = 'base'; state.observer?.disconnect(); state.busy = false; state.renderTarget = null;
    const bounds = monthBounds(month), end = periodEndForMonth(month);
    state.filter = { ...state.filter, start: bounds.start, end };
    const params = { ...state.filter, stage: 'base' };
    try {
      const result = await api('days', params);
      if (generation !== state.generation) return;
      const summary = result.days.reduce((total, day) => ({
        total: total.total + (day.total || 0), related: total.related + (day.related || 0),
        relevant: total.relevant + (day.relevant || 0), attention: total.attention + (day.attention || 0),
        ai: total.ai + (day.ai || 0),
      }), { total: 0, related: 0, relevant: 0, attention: 0, ai: 0 });
      const virtualDay = { date: bounds.start, ...summary, period: { type: 'month', month, start: bounds.start, end } };
      state.days = [virtualDay];
      if (!preserveState) state.dayStates.clear();
      state.shown = 1; state.busy = false;
      state.renderTarget = document.createElement('div');
      state.renderTarget.innerHTML = dayHtml(virtualDay);
      if (!$('#feed').querySelector('[data-day]')) $('#feed').innerHTML = state.renderTarget.innerHTML;
      $('#load-more').hidden = true; $('#feed-end-text').hidden = true;
      await loadDay(virtualDay);
      if (generation !== state.generation) return;
      $('#feed').innerHTML = state.renderTarget.innerHTML;
      state.renderTarget = null;
      renderFunnelNavigation();
    } catch (error) {
      if (generation !== state.generation) return;
      state.renderTarget = null;
      if (!$('#feed').querySelector('[data-day]')) $('#feed').innerHTML = `<p class="empty-state" role="alert">${errorText(error)} <button class="day-action" type="button" data-refresh>Tentar novamente</button></p>`;
      else $('#partial-note').textContent = `A atualização do catálogo falhou; os dados exibidos foram mantidos. ${errorText(error)}`;
      $('#load-more').hidden = true; $('#feed-end-text').hidden = true;
    }
  }
  function safeLink(value, label) {
    try { const url = new URL(value); if (['http:', 'https:'].includes(url.protocol)) return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(label)} ↗</a>`; } catch { /* Endereço ausente ou inválido. */ }
    return `${esc(label)}: não informado`;
  }
  function documentDetails(item) {
    const statusText = {
      not_started: 'Anexos ainda não consultados. O processamento de IA está desativado.',
      pending: 'Consulta de anexos aguardando processamento.',
      running: 'Consultando anexos e extraindo texto localmente.',
      failed: 'Não foi possível consultar os anexos do PNCP.',
      empty: 'O PNCP não retornou anexos para esta contratação.',
      completed: 'Metadados e resultados da extração foram salvos localmente.'
    };
    const extractionText = {
      not_selected: 'Não baixado (limite por contratação)', extracted: 'Texto extraído',
      truncated: 'Texto extraído parcialmente', no_text: 'PDF sem texto selecionável',
      encrypted: 'PDF protegido por senha', unsupported: 'Formato não suportado',
      invalid: 'Arquivo inválido', parse_error: 'Falha na leitura do arquivo',
      too_large: 'Arquivo acima do limite de leitura', unavailable: 'Download indisponível'
    };
    const documents = Array.isArray(item.documents) ? item.documents : [];
    const list = documents.length ? `<ul>${documents.map((doc) => {
      const title = doc.file_name || `Documento PNCP ${doc.pncp_document_id}`;
      const excerpt = doc.text_content ? `<details><summary>Ver trecho extraído</summary><p class="source-note">${esc(doc.text_content.slice(0, 1800))}</p></details>` : '';
      return `<li>${safeLink(doc.source_url, title)} · ${esc(doc.document_type || 'Documento PNCP')} · ${esc(extractionText[doc.extract_status] || 'Status desconhecido')}${excerpt}</li>`;
    }).join('')}</ul>` : '';
    return `${list}<p class="source-note">${esc(statusText[item.documentsStatus] || statusText.not_started)}</p>`;
  }
  function sourceDetails(item) {
    const fields = [['Órgão / entidade', item.org], ['Localidade', `${item.city} / ${item.uf}`], ['Número PNCP', item.id], ['Publicação', shortDate(item.day)], ['Prazo informado', item.deadline ? shortDate(item.deadline) : 'Não informado'], ['Valor estimado', item.value === null ? 'Não informado' : money.format(item.value)], ['Situação na coleta', item.situation], ['Modalidade', item.modality]];
    const areas = item.areas.length ? item.areas.map((area) => `<p><strong>${esc(area.id)}. ${esc(area.title)}</strong> · peso da área: ${area.weight}%</p><p class="source-evidence">${esc(area.field)}: “${esc(area.evidence)}”</p>`).join('') : '<p>Nenhum termo do perfil localizado. Isso não substitui a análise documental.</p>';
    return `<section class="source-summary"><div class="source-summary-heading"><h3>Dados da publicação</h3><span>PNCP · dados coletados</span></div><dl class="source-facts">${fields.map(([key, value]) => `<div><dt>${esc(key)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl><div class="source-context"><div><h4>Objeto completo</h4><p>${esc(item.object)}</p>${item.complement ? `<h4>Informação complementar</h4><p>${esc(item.complement)}</p>` : ''}</div><div><h4>Triagem exploratória · ${esc(labels[item.status])}</h4><p>${esc(item.reason)}</p>${areas}<p class="source-evidence">Termos são pistas. Aderência, capacidade de atendimento e oportunidade aberta dependem de confirmação documental. Nenhuma nota ou corte de pontuação foi aplicado.</p></div></div></section><section class="detail-block" id="sources"><h3>Fontes e documentos</h3><p>${safeLink(item.officialUrl, 'Página do registro no PNCP')}</p><p>${safeLink(item.originUrl, 'Sistema de origem')}</p><p>${safeLink(item.processUrl, 'Processo eletrônico')}</p>${documentDetails(item)}<p>Base: ${esc(item.database)} · Coletado em: ${esc(item.collected)} · Atualização informada pelo PNCP: ${esc(item.updated || 'Não informada')}.</p><p>O prazo e a situação acima refletem a coleta. Confirme a situação atual na fonte oficial.</p></section>`;
  }
  async function showDetails(id, sourceFocus, opener) {
    const request = ++state.detailRequest;
    state.detailId = id;
    state.opener = opener;
    $('#details-title').textContent = 'Carregando publicação…';
    $('#dialog-content').innerHTML = '<p role="status">Consultando o registro…</p>';
    if (!$('#details').open) $('#details').showModal();
    $('#dialog-close').focus();
    try {
      const item = await api('record', { id });
      if (request !== state.detailRequest || !$('#details').open) return;
      $('#details-title').textContent = item.title;
      $('#dialog-content').innerHTML = sourceDetails(item);
      if (sourceFocus) $('#sources').scrollIntoView({ block: 'nearest' });
    } catch (error) { if (request === state.detailRequest && $('#details').open) $('#dialog-content').innerHTML = `<p role="alert">${errorText(error)}</p>`; }
  }

  function closeFilter(focus = true) { $('#filter-panel').hidden = true; $('#filter-toggle').setAttribute('aria-expanded', 'false'); if (focus) $('#filter-toggle').focus(); }
  function closeSettings(focus = true) { if (!$('#settings-panel')) return; $('#settings-panel').hidden = true; $('#profile-toggle').setAttribute('aria-expanded', 'false'); if (focus) $('#profile-toggle').focus(); }
  function applyAppearance(value, persist = false) {
    appearance = { theme: ['dark', 'light'].includes(value?.theme) ? value.theme : 'dark', palette: ['ingroupe', 'original', 'fresh'].includes(value?.palette) ? value.palette : 'ingroupe' };
    document.documentElement.dataset.theme = appearance.theme; document.documentElement.dataset.palette = appearance.palette;
    document.querySelectorAll('input[name="theme"], input[name="palette"]').forEach((input) => { input.checked = input.value === appearance[input.name]; });
    if (persist) { try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance)); } catch { if ($('.settings-note')) $('.settings-note').textContent = 'Preferências aplicadas nesta sessão.'; } }
  }
  function showRoute(route, focus = false) {
    state.route = route === 'radar' ? 'radar' : 'opportunities';
    state.stage = 'base';
    persistSearchState();
    const radar = state.route === 'radar';
    if (radar) { state.generation++; state.busy = false; }
    if ($('#radar-view')) $('#radar-view').hidden = !radar;
    else radarSections.forEach((section) => { section.hidden = !radar; });
    feedSection.hidden = radar;
    closeFilter(false); closeSettings(false);
    document.querySelectorAll('[data-route]').forEach((link) => {
      const current = link.dataset.route === state.route || link.dataset.route === 'opportunities' && !radar;
      link.classList.toggle('active', current);
      if (current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    });
    const pageTitle = state.monthView ? `Compilado de ${monthLabel(state.monthView)}` : state.focusedDate ? `Resultados de ${dateTabLabel(state.focusedDate)}` : 'Funil';
    document.title = `${radar ? 'Radar diário' : pageTitle} | Radar de Oportunidades`;
    $('#feed-title').textContent = state.route === 'opportunities' ? pageTitle : 'Radar diário';
    state.observer?.disconnect();
    if (!radar && state.filter) { populateForm(); state.monthView ? renderMonth(state.monthView) : renderFeed(); }
    else if (!radar) $('#feed').innerHTML = '<p class="empty-state">O catálogo local ainda está sendo montado. Os registros aparecerão automaticamente após a importação em segundo plano.</p>';
    renderFunnelNavigation();
    if (focus) {
      const heading = radar ? $('.intro h1') : $('#feed-title');
      heading.tabIndex = -1; heading.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'instant' });
    }
  }
  document.addEventListener('radar-data-cache-updated', () => {
    window.clearTimeout(cacheRefreshTimer);
    cacheRefreshTimer = window.setTimeout(async () => {
      try {
        const meta = await api('bootstrap');
        renderMetadata(meta);
        if (meta.last) renderCandidateCount(meta);
        renderFunnelNavigation();
        if (state.route === 'opportunities' && state.filter) state.monthView ? renderMonth(state.monthView, { preserveState: true }) : renderFeed({ preserveState: true });
        if (state.detailId && $('#details').open) showDetails(state.detailId, false, state.opener);
      } catch { /* A tela mantém o último estado válido até a próxima consulta. */ }
    }, 80);
  });
  async function start() {
    if (state.bootstrapping) return;
    state.bootstrapping = true;
    try {
      const meta = await api('bootstrap', {}, { refresh: true });
      renderMetadata(meta);
      try {
        const saved = JSON.parse(localStorage.getItem(SEARCH_STATE_KEY));
        if (saved?.filter && typeof saved.filter.start === 'string' && typeof saved.filter.end === 'string') {
          state.filter = {
            start: saved.filter.start, end: saved.filter.end,
            query: typeof saved.filter.query === 'string' ? saved.filter.query : '',
            view: 'all', area: typeof saved.filter.area === 'string' ? saved.filter.area : '',
            uf: typeof saved.filter.uf === 'string' ? saved.filter.uf : '',
          };
        }
      } catch { /* Usa o período padrão quando não há uma busca local salva. */ }
      if (!state.filter && meta.defaultStart && meta.last) state.filter = { start: meta.defaultStart, end: meta.last, query: '', view: 'all', area: '', uf: '' };
      if (state.filter) populateForm();
      $('#filter-toggle').disabled = !meta.last;
      showRoute(routeFromHash());
      if (meta.last) renderCandidateCount(meta);
      Promise.all([api('related-config'), api('funnel-config')]).then(([related, config]) => {
        state.relatedConfig = related;
        state.relatedDraft = related.conditions || [];
        state.config = config;
        for (const day of state.days) replaceDay(day);
      }).catch((error) => {
        $('#partial-note').textContent = `As configurações auxiliares ainda não carregaram. ${errorText(error)}`;
      });
    } catch (error) {
      $('#processed-count').textContent = 'Não foi possível consultar as bases';
      $('#partial-note').textContent = error.message;
      if (!$('#feed').querySelector('[data-day], .empty-state')) {
        $('#feed').innerHTML = `<p class="empty-state" role="alert">${errorText(error)} <button class="day-action" type="button" data-refresh>Tentar novamente</button></p>`;
      } else {
        $('#partial-note').textContent = `A consulta falhou; os dados exibidos foram mantidos. ${errorText(error)}`;
      }
    } finally { state.bootstrapping = false; }
  }

  prepareInterface();
  try { applyAppearance(JSON.parse(localStorage.getItem(APPEARANCE_KEY))); } catch { applyAppearance(null); }
  pollCollectorStatus();
  window.setInterval(pollCollectorStatus, 30000);
  pollPipelineStatus();
  window.setInterval(pollPipelineStatus, 15000);
  window.setInterval(pollRelatedConfiguration, 2500);
  window.setInterval(() => {
    if (state.meta?.last && state.navigationMonth !== saoPauloToday().slice(0, 7)) renderFunnelNavigation();
  }, 60000);

  $('#profile-toggle')?.addEventListener('click', () => {
    if (!$('#settings-panel').hidden) return closeSettings();
    closeFilter(false); $('#settings-panel').hidden = false;
    $('#profile-toggle').setAttribute('aria-expanded', 'true'); $('#settings-close').focus();
  });
  $('#settings-close')?.addEventListener('click', () => closeSettings());
  $('#settings-panel')?.addEventListener('change', (event) => {
    if (['theme', 'palette'].includes(event.target.name)) applyAppearance({ ...appearance, [event.target.name]: event.target.value }, true);
  });
  $('#filter-toggle').addEventListener('click', () => {
    if (!$('#filter-panel').hidden) return closeFilter();
    closeSettings(false); populateForm(); $('#filter-panel').hidden = false;
    $('#filter-toggle').setAttribute('aria-expanded', 'true'); $('#query').focus();
  });
  $('#filter-close').addEventListener('click', () => closeFilter());
  $('#filter-form').addEventListener('submit', (event) => {
    event.preventDefault(); if (!state.meta?.last) return;
    const start = $('#date-start').value, end = $('#date-end').value;
    if (!start || !end || start > end) {
      $('#filter-error').textContent = 'Informe um período válido, com início anterior ou igual ao fim.'; return;
    }
    state.filter = { start, end, query: $('#query').value.trim(), view: 'all', area: $('#filter-area').value, uf: $('#filter-uf').value };
    state.monthView = null; state.focusedDate = null;
    persistSearchState();
    history.replaceState(null, '', routes.opportunities);
    if (state.route !== 'opportunities') { history.replaceState(null, '', routes.opportunities); showRoute('opportunities'); }
    else renderFeed();
    renderFunnelNavigation();
    closeFilter();
  });
  $('#filter-reset').addEventListener('click', () => {
    if (!state.meta?.defaultStart || !state.meta?.last) return;
    state.filter = { start: state.meta.defaultStart, end: state.meta.last, query: '', view: 'all', area: '', uf: '' };
    state.monthView = null; state.focusedDate = null;
    persistSearchState();
    history.replaceState(null, '', routes.opportunities); showRoute('opportunities'); closeFilter();
  });
  document.querySelectorAll('[data-preset]').forEach((button) => button.addEventListener('click', () => {
    if (!state.meta?.first || !state.meta?.last) return;
    $('#date-start').value = [state.meta.first, shifted(state.meta.last, 1 - Number(button.dataset.preset))].sort().at(-1);
    $('#date-end').value = state.meta.last;
  }));
  $('#load-more').addEventListener('click', appendDays);

  feedSection.addEventListener('input', (event) => {
    if (event.target.matches('[data-related-contains], [data-related-excludes]')) syncRelatedDraft(event.target.closest('form'));
    if (event.target.matches('[data-ai-threshold]')) {
      const output = event.target.closest('[data-day]').querySelector('[data-ai-threshold-value]');
      output.value = event.target.value; output.textContent = event.target.value;
    }
  });
  feedSection.addEventListener('focusin', (event) => {
    const target = event.target;
    state.lastFocusTarget = target.id || target.getAttribute('aria-label') || target.dataset.dayStage || target.dataset.conditionOperator || target.dataset.conditionJoin || target.dataset.conditionValue || target.tagName.toLowerCase();
  });
  feedSection.addEventListener('toggle', (event) => {
    const details = event.target;
    if (!details.matches('.ai-report, .ai-settings')) return;
    const day = details.closest('[data-day]')?.dataset.day;
    if (!day) return;
    const current = dayState(day);
    if (details.matches('.ai-report')) current.reportOpen = details.open;
    else current.settingsOpen = details.open;
  }, true);
  feedSection.addEventListener('pointerover', (event) => {
    const target = event.target.closest('[data-day-stage], [data-detail], [data-related-contains], [data-related-excludes], [data-chat-question], [data-ai-prompt], [data-ai-threshold]');
    if (!target) return;
    const day = target.closest('[data-day]')?.dataset.day || '';
    const kind = target.dataset.dayStage ? `aba ${target.dataset.dayStage}`
      : target.dataset.detail ? `registro ${target.dataset.detail}`
        : target.dataset.conditionRow !== undefined ? `condição ${Number(target.dataset.conditionRow) + 1}`
          : target.id || target.tagName.toLowerCase();
    state.lastPointerTarget = `${day ? `${day} · ` : ''}${kind}`.slice(0, 160);
  });
  feedSection.addEventListener('submit', async (event) => {
    const relatedForm = event.target.closest('[data-related-form]');
    if (relatedForm) {
      event.preventDefault();
      await saveRelatedConfiguration(relatedForm);
      return;
    }
    const chatForm = event.target.closest('[data-chat-form]');
    if (chatForm) {
      event.preventDefault();
      await submitChat(chatForm);
    }
  });
  feedSection.addEventListener('keydown', (event) => {
    const tab = event.target.closest('[role="tab"][data-day-stage]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[data-day-stage]')];
    const index = tabs.indexOf(tab);
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault(); tabs[nextIndex].click();
  });
  feedSection.addEventListener('click', (event) => {
    const button = event.target.closest('button'); if (!button) return;
    if (button.hasAttribute('data-refresh')) return start();
    const card = button.closest('[data-day]');
    const day = card && state.days.find((entry) => entry.date === card.dataset.day);
    const current = day && dayState(day.date);
    if (button.dataset.detail) {
      if (current) current.focusedRecordId = button.dataset.detail;
      state.lastFocusTarget = 'detalhes do registro';
      return showDetails(button.dataset.detail, button.dataset.source === 'true', button);
    }
    if (!current || !day) return;
    if (button.dataset.dayStage) {
      current.stage = button.dataset.dayStage;
      if (current.stage === 'ai') loadAiDay(day, `[data-day-stage="ai"]`);
      else loadDay(day, `[data-day-stage="${current.stage}"]`);
      return;
    }
    if (button.hasAttribute('data-ai-save')) return saveFunnelConfig(button);
    if (button.dataset.page || button.dataset.aiPage || button.hasAttribute('data-expand') || button.hasAttribute('data-retry')) {
      if (current.stage === 'ai' && button.dataset.aiPage) {
        const report = current.report;
        const pages = Math.max(1, Math.ceil((report?.analyzed || 0) / 50));
        const page = Math.max(0, Math.min(pages - 1, current.reportPage + (button.dataset.aiPage === 'next' ? 1 : -1)));
        return loadAiDay(day, `[data-ai-page="${button.dataset.aiPage}"]:not(:disabled)`, page);
      }
      if (current.stage === 'ai') return loadAiDay(day, '[data-retry]');
      const view = viewState(day, current.stage);
      const total = current.stage === 'data' ? day.total : current.stage === 'related' ? day.related || 0 : day.relevant || 0;
      const limit = day.period ? 50 : view.expanded ? 100 : 20;
      const pages = Math.max(1, Math.ceil(total / limit));
      if (button.hasAttribute('data-expand')) return loadDay(day, '[data-expand]', { expanded: !view.expanded, page: 0 });
      if (button.dataset.page) {
        const page = Math.max(0, Math.min(pages - 1, view.page + (button.dataset.page === 'next' ? 1 : -1)));
        return loadDay(day, `[data-page="${button.dataset.page}"]:not(:disabled)`, { page });
      }
      return loadDay(day);
    }
  });

  $('#dialog-close').addEventListener('click', () => $('#details').close());
  $('#details').addEventListener('close', () => { state.detailRequest++; state.detailId = null; if (state.opener?.isConnected) state.opener.focus(); });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('#details').open) return;
    if (!$('#filter-panel').hidden) closeFilter();
    if ($('#settings-panel') && !$('#settings-panel').hidden) closeSettings();
  });
  document.addEventListener('click', (event) => {
    if (!$('#filter-panel').hidden && !event.target.closest('.filter-wrap')) closeFilter(false);
    if ($('#settings-panel') && !$('#settings-panel').hidden && !event.target.closest('.profile-area')) closeSettings(false);
  });
  document.querySelectorAll('[data-route]').forEach((link) => link.addEventListener('click', (event) => {
    event.preventDefault(); const route = link.dataset.route === 'radar' ? 'radar' : 'opportunities';
    state.monthView = null; state.focusedDate = null;
    if (route === 'opportunities' && state.meta?.defaultStart && state.meta?.last) {
      state.filter = { ...(state.filter || {}), start: state.meta.defaultStart, end: state.meta.last, view: 'all' };
    }
    history.pushState(null, '', routes[route]); showRoute(route, true);
  }));
  $('#funnel-period-nav')?.addEventListener('click', (event) => {
    const monthLink = event.target.closest('[data-funnel-month]');
    const dayLink = event.target.closest('[data-funnel-day]');
    if (!monthLink && !dayLink) return;
    event.preventDefault();
    if (monthLink) {
      const month = monthLink.dataset.funnelMonth, bounds = monthBounds(month);
      state.monthView = month; state.focusedDate = null;
      state.filter = { ...(state.filter || {}), start: bounds.start, end: periodEndForMonth(month), view: 'all' };
      history.pushState(null, '', `#mes-${month}`);
    } else {
      const day = dayLink.dataset.funnelDay;
      state.monthView = null; state.focusedDate = day;
      state.filter = { ...(state.filter || {}), start: day, end: day, view: 'all' };
      history.pushState(null, '', `#dia-${day}`);
    }
    persistSearchState();
    showRoute('opportunities', true);
  });
  window.addEventListener('hashchange', () => showRoute(routeFromHash(), true));
  showRoute(routeFromHash());
  start();
})();
