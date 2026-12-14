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
  const state = { meta: null, filter: null, route: 'radar', stage: 'base', days: [], shown: 0, dayStates: new Map(), outcomeStates: new Map(), generation: 0, busy: false, observer: null, opener: null, detailRequest: 0, config: null };
  const feedSection = $('#opportunities-view') || $('#oportunidades');
  const radarSections = [$('.intro'), $('.overview'), $('.chart-card')];
  const APPEARANCE_KEY = 'radar-opportunity-appearance-v1';
  let appearance = { theme: 'dark', palette: 'ingroupe' };

  async function api(path, params = {}) {
    const response = await fetch(`/api/${path}?${new URLSearchParams(params)}`, { cache: 'no-store' });
    let value;
    try { value = await response.json(); }
    catch { throw new Error('O painel precisa ser aberto pelo servidor de dados.'); }
    if (!response.ok) throw new Error(value.error || 'Falha na consulta.');
    return value;
  }
  const errorText = (error) => esc(error.message || 'Falha na consulta. Tente novamente.');
  const currentParams = () => ({ ...state.filter, stage: state.stage });

  function prepareInterface() {
    $('.intro-date span').textContent = 'Consultando as bases…';
    $('#overview-title').textContent = 'Última data com publicações';
    $('.section-aside').textContent = 'Dados coletados do PNCP';
    $('.metric-total > p').textContent = 'Publicações na última data disponível';
    $('.metric-direct > p').textContent = 'Validação documental ainda pendente';
    $('.metric-attention > p').textContent = 'Sinais textuais do perfil, a validar';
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
    const pipeline = meta.pipeline || {};
    $('#pipeline-note').textContent = pipeline.state === 'importing'
      ? `Indexação local em andamento · ${number.format(pipeline.imported || 0)} registros processados. A navegação e as consultas não acionam IA.`
      : pipeline.state === 'error' ? `Falha na indexação local: ${pipeline.last_error || 'tentaremos novamente automaticamente.'}`
      : meta.total ? 'Catálogo local persistido · filtros e triagem carregados sem reprocessar os registros ao abrir.'
      : pipeline.message || 'Aguardando importação das bases locais.';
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
      const [result, highlights] = await Promise.all([
        api('days', { start: meta.last, end: meta.last, stage: 'relevant' }),
        meta.pipeline?.ai_enabled
          ? api('days', { start: meta.last, end: meta.last, stage: 'highlight', classification: 'highlight' })
          : Promise.resolve(null)
      ]);
      if (state.meta !== meta) return;
      $('#attention-count').textContent = number.format(result.total);
      $('#direct-count').textContent = highlights ? number.format(highlights.total) : '—';
      $('#direct-percent').textContent = highlights ? '' : 'IA desativada';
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
        if (status.imported !== previous && Date.now() - pipelineRefreshAt > 15000) {
          pipelineRefreshAt = Date.now(); await start();
        } else if (status.state === 'error') {
          $('#pipeline-note').textContent = `Falha na indexação local: ${status.last_error || 'nova tentativa programada.'}`;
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
  function routeFromHash() { return Object.keys(routes).find((route) => routes[route] === location.hash) || 'radar'; }
  function dayState(date) {
    if (!state.dayStates.has(date)) state.dayStates.set(date, { page: 0, expanded: false, items: [], loading: true, request: 0, error: null });
    return state.dayStates.get(date);
  }
  function row(item) {
    const title = item.title.length > 190 ? item.title.slice(0, 187) + '…' : item.title;
    const category = item.areas.map((area) => area.title).join('; ') || 'Análise documental pendente';
    const classification = item.classification === 'highlight' ? 'Destaque' : item.classification === 'attention' ? 'Merece atenção' : labels[item.status];
    const explanation = item.summary || item.reason;
    return `<tr><td><button type="button" class="opportunity-name" data-detail="${esc(item.id)}">${esc(title)}</button><span class="cell-sub opportunity-reason">${esc(explanation)}</span></td><td>${esc(item.org)}<span class="cell-sub">${esc(item.city)} · ${esc(item.uf)}</span></td><td><span class="status ${esc(item.classification || item.status)}">${esc(classification)}</span><span class="cell-sub">${item.score === null ? esc(category) : `Nota ${number.format(item.score)} · ${esc(category)}`}</span></td><td>${item.deadline ? esc(shortDate(item.deadline)) : 'Não informado'}<span class="cell-sub">${esc(item.situation)}</span></td><td>${item.value === null ? 'Não informado' : esc(money.format(item.value))}<span class="cell-sub">Estimado na coleta</span></td><td><button type="button" class="source-button" data-detail="${esc(item.id)}" data-source="true">PNCP</button></td></tr>`;
  }
  function dayHtml(day) {
    const s = dayState(day.date), size = s.expanded ? 100 : 20;
    const pages = Math.max(1, Math.ceil(day.total / size));
    const from = s.items.length ? s.page * size + 1 : 0, to = s.items.length ? s.page * size + s.items.length : 0;
    const title = human(day.date, { day: '2-digit', month: 'long', year: 'numeric' });
    const table = s.loading ? '<p class="empty-state" role="status">Carregando publicações…</p>' : s.error ? `<p class="empty-state" role="alert">${errorText(s.error)} <button type="button" class="day-action" data-retry>Tentar novamente</button></p>` : s.items.length ? `<div class="table-scroll" tabindex="0" role="region" aria-label="Publicações de ${esc(title)}"><table class="opportunity-table"><thead><tr><th scope="col">PUBLICAÇÃO</th><th scope="col">ÓRGÃO / ENTIDADE</th><th scope="col">TRIAGEM IN GROUPE</th><th scope="col">PRAZO / SITUAÇÃO</th><th scope="col">VALOR</th><th scope="col">FONTE</th></tr></thead><tbody>${s.items.map(row).join('')}</tbody></table></div>` : '<p class="empty-state">Nenhum registro nesta página.</p>';
    const pagination = pages > 1 ? `<button type="button" class="day-action" data-page="prev" ${s.page === 0 || s.loading ? 'disabled' : ''}>Anterior</button><span>Página ${s.page + 1} de ${pages}</span><button type="button" class="day-action" data-page="next" ${s.page >= pages - 1 || s.loading ? 'disabled' : ''}>Próxima</button>` : '';
    const expand = day.total > 20 ? `<button type="button" class="day-action" data-expand ${s.loading ? 'disabled' : ''}>${s.expanded ? '20 por página' : '100 por página'}</button>` : '';
    return `<article class="day-card" data-day="${day.date}" aria-busy="${s.loading}"><div class="day-head"><div class="day-title"><span class="day-icon">${icon('calendar')}</span><div><h3>${esc(title)}</h3><p>${esc(human(day.date, { weekday: 'long' }))}</p></div></div><p class="day-counts"><strong>${number.format(day.total)}</strong> registros</p></div>${table}<div class="day-footer"><span>Mostrando ${number.format(from)}–${number.format(to)} de ${number.format(day.total)}</span><div class="day-actions">${pagination}${expand}</div></div></article>`;
  }
  function replaceDay(day, focus) {
    const card = $(`[data-day="${day.date}"]`);
    if (!card) return;
    card.outerHTML = dayHtml(day);
    if (focus) $(`[data-day="${day.date}"] ${focus}`)?.focus({ preventScroll: true });
  }
  async function loadDay(day, focus) {
    const s = dayState(day.date), generation = state.generation, request = ++s.request;
    s.loading = true; s.error = null; replaceDay(day);
    const limit = s.expanded ? 100 : 20;
    try {
      const result = await api('records', { ...currentParams(), day: day.date, limit, offset: s.page * limit });
      if (state.generation !== generation || s.request !== request) return;
      s.items = result.items;
    } catch (error) { if (state.generation !== generation || s.request !== request) return; s.error = error; }
    s.loading = false;
    replaceDay(day, focus);
  }
  function outcomeState(group) {
    if (!state.outcomeStates.has(group)) state.outcomeStates.set(group, { page: 0, items: [], total: 0, loading: true, error: null, request: 0 });
    return state.outcomeStates.get(group);
  }
  function renderOutcome(group) {
    const target = $(`#${group === 'highlight' ? 'highlight-results' : 'attention-results'}`);
    const count = $(`#${group === 'highlight' ? 'highlight-count' : 'attention-results-count'}`);
    const current = outcomeState(group);
    count.textContent = number.format(current.total);
    if (current.loading) { target.innerHTML = '<p class="empty-state" role="status">Carregando resultados persistidos…</p>'; return; }
    if (current.error) { target.innerHTML = `<p class="empty-state" role="alert">${errorText(current.error)} <button type="button" class="day-action" data-outcome-retry="${group}">Tentar novamente</button></p>`; return; }
    if (!current.items.length) {
      const note = state.meta?.pipeline?.ai_enabled ? 'Nenhum registro classificado neste grupo.' : 'Sem resultados analisados: chamadas de embeddings e LLM estão desativadas.';
      target.innerHTML = `<p class="empty-state">${note}</p>`;
      return;
    }
    const pages = Math.max(1, Math.ceil(current.total / 20));
    const table = `<div class="table-scroll" tabindex="0" role="region" aria-label="${group === 'highlight' ? 'Destaques' : 'Registros que merecem atenção'}"><table class="opportunity-table"><thead><tr><th>PUBLICAÇÃO</th><th>ÓRGÃO / ENTIDADE</th><th>ANÁLISE</th><th>PRAZO / SITUAÇÃO</th><th>VALOR</th><th>FONTE</th></tr></thead><tbody>${current.items.map(row).join('')}</tbody></table></div>`;
    const paging = pages > 1 ? `<div class="day-footer"><span>Página ${current.page + 1} de ${pages} · ${number.format(current.total)} registros</span><div class="day-actions"><button class="day-action" data-outcome-page="prev" data-outcome-group="${group}" ${current.page === 0 ? 'disabled' : ''}>Anterior</button><button class="day-action" data-outcome-page="next" data-outcome-group="${group}" ${current.page >= pages - 1 ? 'disabled' : ''}>Próxima</button></div></div>` : '';
    target.innerHTML = table + paging;
  }
  async function loadOutcome(group) {
    const current = outcomeState(group), generation = state.generation, request = ++current.request;
    current.loading = true; current.error = null; renderOutcome(group);
    const params = { ...currentParams(), classification: group, limit: 20, offset: current.page * 20 };
    try {
      const [days, records] = await Promise.all([api('days', params), api('records', params)]);
      if (state.generation !== generation || current.request !== request) return;
      current.total = days.total; current.items = records.items;
    } catch (error) {
      if (state.generation !== generation || current.request !== request) return;
      current.error = error;
    }
    current.loading = false;
    renderOutcome(group);
  }
  async function loadFunnelConfig() {
    try {
      state.config = await api('funnel-config');
      $('#ai-prompt').value = state.config.prompt;
      $('#ai-threshold').value = String(state.config.threshold);
      $('#ai-threshold-value').value = String(state.config.threshold);
      $('#ai-threshold-value').textContent = String(state.config.threshold);
      $('#ai-gate-note').textContent = state.config.aiEnabled
        ? 'Chamadas habilitadas por configuração do servidor.'
        : 'Chamadas de embeddings e LLM desativadas no servidor; salvar o prompt não dispara processamento.';
      $('#ai-config-status').textContent = 'Configuração carregada do catálogo.';
    } catch (error) { $('#ai-config-status').textContent = error.message; }
  }
  async function saveFunnelConfig() {
    const button = $('#save-ai-config'); button.disabled = true;
    try {
      const response = await fetch('/api/funnel-config', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: $('#ai-prompt').value, threshold: Number($('#ai-threshold').value) }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Não foi possível salvar a configuração.');
      state.config = result;
      $('#ai-config-status').textContent = result.aiEnabled
        ? 'Configuração salva; a fila será processada em segundo plano.'
        : 'Configuração salva. Não houve chamada ao LLM.';
    } catch (error) { $('#ai-config-status').textContent = error.message; }
    finally { button.disabled = false; }
  }
  function observeEnd() {
    state.observer?.disconnect();
    if (state.route === 'radar' || state.busy || state.shown >= state.days.length || !('IntersectionObserver' in window)) return;
    const cards = $('#feed').querySelectorAll('.day-card');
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
    $('#feed').insertAdjacentHTML('beforeend', next.map(dayHtml).join(''));
    $('#load-more').disabled = true;
    await Promise.all(next.map((day) => loadDay(day)));
    if (generation !== state.generation) return;
    state.busy = false;
    $('#load-more').disabled = false;
    $('#load-more').hidden = state.shown >= state.days.length;
    $('#feed-end-text').hidden = !$('#load-more').hidden;
    observeEnd();
  }
  async function updateStageCounts(filter, currentTotal) {
    const stages = ['base', 'relevant', 'highlight'];
    const current = state.stage;
    const results = await Promise.all(stages.map(async (stage) => {
      if (stage === current) return [stage, currentTotal];
      try { return [stage, (await api('days', { ...filter, stage })).total]; }
      catch { return [stage, null]; }
    }));
    for (const [stage, total] of results) $(`#stage-${stage}-count`).textContent = total === null ? '—' : number.format(total);
  }
  async function renderFeed() {
    if (!state.filter) return;
    const generation = ++state.generation;
    state.observer?.disconnect(); state.busy = false; state.shown = 0; state.days = []; state.dayStates.clear(); state.outcomeStates.clear();
    $('#feed').hidden = state.stage === 'highlight';
    $('#highlight-groups').hidden = state.stage !== 'highlight';
    $('#ai-config').hidden = state.stage !== 'highlight';
    document.querySelectorAll('[data-stage]').forEach((tab) => {
      const active = tab.dataset.stage === state.stage;
      tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active));
    });
    $('#feed').innerHTML = '<p class="empty-state" role="status">Consultando o catálogo local…</p>';
    $('#highlight-results').innerHTML = ''; $('#attention-results').innerHTML = '';
    $('#load-more').hidden = true; $('#feed-end-text').hidden = true;
    $('#match-count').textContent = 'Consultando…';
    const filter = currentParams();
    $('#feed-context').textContent = `${shortDate(filter.start)} a ${shortDate(filter.end)} · ${state.stage === 'base' ? 'Base completa' : state.stage === 'relevant' ? 'Sinais determinísticos do perfil' : 'Análise da etapa final'}`;
    try {
      const result = await api('days', filter);
      if (generation !== state.generation) return;
      state.days = result.days;
      $('#match-count').textContent = `${number.format(result.total)} registros nesta etapa`;
      updateStageCounts(filter, result.total);
      if (state.stage === 'highlight') {
        $('#load-more').hidden = true;
        await loadFunnelConfig();
        await Promise.all([loadOutcome('highlight'), loadOutcome('attention')]);
        return;
      }
      if (!result.total) {
        $('#feed').innerHTML = `<p class="empty-state">${state.stage === 'relevant' ? 'Nenhum sinal determinístico localizado neste período e filtro.' : 'Nenhuma publicação encontrada nesta seleção.'}</p>`;
        return;
      }
      $('#feed').innerHTML = '';
      await appendDays();
    } catch (error) {
      if (generation !== state.generation) return;
      $('#match-count').textContent = 'Consulta indisponível';
      $('#feed').hidden = false;
      $('#feed').innerHTML = `<p class="empty-state" role="alert">${errorText(error)} <button class="day-action" type="button" data-refresh>Tentar novamente</button></p>`;
    }
  }  function safeLink(value, label) {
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
    state.route = route;
    const radar = route === 'radar';
    if (route === 'highlights' || route === 'alerts') state.stage = 'highlight';
    if (radar) { state.generation++; state.busy = false; }
    if ($('#radar-view')) $('#radar-view').hidden = !radar;
    else radarSections.forEach((section) => { section.hidden = !radar; });
    feedSection.hidden = radar;
    closeFilter(false); closeSettings(false);
    document.querySelectorAll('[data-route]').forEach((link) => { const current = link.dataset.route === route; link.classList.toggle('active', current || link.dataset.route === 'opportunities' && !radar); if (current || link.dataset.route === 'opportunities' && !radar) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current'); });
    const title = state.stage === 'highlight' ? 'Destaques' : state.stage === 'relevant' ? 'Relevantes' : routeTitles[route] || 'Funil';
    document.title = `${title} | Radar de Oportunidades`;
    $('#feed-title').textContent = state.route === 'opportunities' ? 'Funil' : title;
    document.querySelectorAll('[data-stage]').forEach((tab) => {
      const active = tab.dataset.stage === state.stage;
      tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active));
    });
    $('#highlight-groups').hidden = state.stage !== 'highlight';
    $('#ai-config').hidden = state.stage !== 'highlight';
    state.observer?.disconnect();
    if (!radar && state.filter) { populateForm(); renderFeed(); }
    else if (!radar) $('#feed').innerHTML = '<p class="empty-state">O catálogo local ainda está sendo montado. Os registros aparecerão automaticamente após a importação em segundo plano.</p>';
    if (focus) { const heading = radar ? $('.intro h1') : $('#feed-title'); heading.tabIndex = -1; heading.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'instant' }); }
  }
  async function start() {
    if (state.bootstrapping) return;
    state.bootstrapping = true;
    $('#refresh-data').disabled = true;
    try {
      const meta = await api('bootstrap');
      renderMetadata(meta);
      if (!state.filter && meta.defaultStart && meta.last) state.filter = { start: meta.defaultStart, end: meta.last, query: '', view: 'all', area: '', uf: '' };
      if (state.filter) populateForm();
      $('#filter-toggle').disabled = !meta.last;
      showRoute(routeFromHash());
      if (meta.last) renderCandidateCount(meta);
    } catch (error) {
      $('#processed-count').textContent = 'Não foi possível consultar as bases';
      $('#partial-note').textContent = error.message;
      $('#feed').innerHTML = `<p class="empty-state" role="alert">${errorText(error)} <button class="day-action" type="button" data-refresh>Tentar novamente</button></p>`;
    } finally { state.bootstrapping = false; $('#refresh-data').disabled = false; }
  }

  prepareInterface();
  try { applyAppearance(JSON.parse(localStorage.getItem(APPEARANCE_KEY))); } catch { applyAppearance(null); }
  pollCollectorStatus();
  window.setInterval(pollCollectorStatus, 30000);
  pollPipelineStatus();
  window.setInterval(pollPipelineStatus, 15000);
  $('#profile-toggle')?.addEventListener('click', () => { if (!$('#settings-panel').hidden) return closeSettings(); closeFilter(false); $('#settings-panel').hidden = false; $('#profile-toggle').setAttribute('aria-expanded', 'true'); $('#settings-close').focus(); });
  $('#settings-close')?.addEventListener('click', () => closeSettings());
  $('#settings-panel')?.addEventListener('change', (event) => { if (['theme', 'palette'].includes(event.target.name)) applyAppearance({ ...appearance, [event.target.name]: event.target.value }, true); });
  $('#filter-toggle').addEventListener('click', () => { if (!$('#filter-panel').hidden) return closeFilter(); closeSettings(false); populateForm(); $('#filter-panel').hidden = false; $('#filter-toggle').setAttribute('aria-expanded', 'true'); $('#query').focus(); });
  $('#filter-close').addEventListener('click', () => closeFilter());
  $('#filter-form').addEventListener('submit', (event) => {
    event.preventDefault(); if (!state.meta) return;
    const start = $('#date-start').value, end = $('#date-end').value;
    if (!start || !end || start > end) { $('#filter-error').textContent = 'Informe um período válido, com início anterior ou igual ao fim.'; return; }
    state.filter = { start, end, query: $('#query').value.trim(), view: $('#filter-view').value, area: $('#filter-area').value, uf: $('#filter-uf').value };
    if (['alerts', 'highlights'].includes(state.route)) { history.replaceState(null, '', routes.opportunities); showRoute('opportunities'); } else renderFeed();
    closeFilter();
  });
  $('#filter-reset').addEventListener('click', () => { if (!state.meta) return; state.filter = { start: state.meta.defaultStart, end: state.meta.last, query: '', view: 'all', area: '', uf: '' }; history.replaceState(null, '', routes.opportunities); showRoute('opportunities'); closeFilter(); });
  document.querySelectorAll('[data-preset]').forEach((button) => button.addEventListener('click', () => { if (!state.meta) return; $('#date-start').value = [state.meta.first, shifted(state.meta.last, 1 - Number(button.dataset.preset))].sort().at(-1); $('#date-end').value = state.meta.last; }));
  $('#refresh-data').addEventListener('click', start);
  $('#load-more').addEventListener('click', appendDays);
  $('#funnel-tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('[data-stage]'); if (!tab) return;
    state.stage = tab.dataset.stage; state.route = 'opportunities';
    history.replaceState(null, '', routes.opportunities); showRoute('opportunities', true);
  });
  $('#funnel-tabs').addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...document.querySelectorAll('#funnel-tabs [data-stage]')], current = tabs.indexOf(event.target.closest('[data-stage]'));
    if (current < 0) return;
    event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].focus(); tabs[next].click();
  });
  $('#ai-threshold').addEventListener('input', () => { $('#ai-threshold-value').value = $('#ai-threshold').value; $('#ai-threshold-value').textContent = $('#ai-threshold').value; });
  $('#save-ai-config').addEventListener('click', saveFunnelConfig);
  $('#filter-form').addEventListener('submit', (event) => {
    event.preventDefault(); if (!state.meta?.last) return;
    const start = $('#date-start').value, end = $('#date-end').value;
    if (!start || !end || start > end) { $('#filter-error').textContent = 'Informe um período válido, com início anterior ou igual ao fim.'; return; }
    state.filter = { start, end, query: $('#query').value.trim(), view: 'all', area: $('#filter-area').value, uf: $('#filter-uf').value };
    renderFeed(); closeFilter();
  });
  $('#filter-reset').addEventListener('click', () => {
    if (!state.meta?.defaultStart || !state.meta?.last) return;
    state.filter = { start: state.meta.defaultStart, end: state.meta.last, query: '', view: 'all', area: '', uf: '' };
    showRoute('opportunities'); closeFilter();
  });
  document.querySelectorAll('[data-preset]').forEach((button) => button.addEventListener('click', () => {
    if (!state.meta?.first || !state.meta?.last) return;
    $('#date-start').value = [state.meta.first, shifted(state.meta.last, 1 - Number(button.dataset.preset))].sort().at(-1);
    $('#date-end').value = state.meta.last;
  }));
  $('#refresh-data').addEventListener('click', start);
  $('#load-more').addEventListener('click', appendDays);
  feedSection.addEventListener('click', (event) => {
    const button = event.target.closest('button'); if (!button) return;
    if (button.hasAttribute('data-refresh')) return start();
    if (button.dataset.detail) return showDetails(button.dataset.detail, button.dataset.source === 'true', button);
    if (button.dataset.outcomeRetry) return loadOutcome(button.dataset.outcomeRetry);
    if (button.dataset.outcomePage) {
      const group = button.dataset.outcomeGroup, current = outcomeState(group), pages = Math.ceil(current.total / 20);
      current.page = Math.max(0, Math.min(pages - 1, current.page + (button.dataset.outcomePage === 'next' ? 1 : -1)));
      return loadOutcome(group);
    }
    const card = button.closest('[data-day]'); if (!card) return;
    const day = state.days.find((entry) => entry.date === card.dataset.day); if (!day) return;
    const current = dayState(day.date); let focus;
    if (button.hasAttribute('data-expand')) { current.expanded = !current.expanded; current.page = 0; focus = '[data-expand]'; }
    else if (button.dataset.page) { const pages = Math.ceil(day.total / (current.expanded ? 100 : 20)); current.page = Math.max(0, Math.min(pages - 1, current.page + (button.dataset.page === 'next' ? 1 : -1))); focus = `[data-page="${button.dataset.page}"]:not(:disabled)`; }
    else if (!button.hasAttribute('data-retry')) return;
    loadDay(day, focus);
  });  $('#dialog-close').addEventListener('click', () => $('#details').close());
  $('#details').addEventListener('close', () => { state.detailRequest++; if (state.opener?.isConnected) state.opener.focus(); });
  document.addEventListener('keydown', (event) => { if (event.key !== 'Escape' || $('#details').open) return; if (!$('#filter-panel').hidden) closeFilter(); if ($('#settings-panel') && !$('#settings-panel').hidden) closeSettings(); });
  document.addEventListener('click', (event) => { if (!$('#filter-panel').hidden && !event.target.closest('.filter-wrap')) closeFilter(false); if ($('#settings-panel') && !$('#settings-panel').hidden && !event.target.closest('.profile-area')) closeSettings(false); });
  document.querySelectorAll('[data-route]').forEach((link) => link.addEventListener('click', (event) => { event.preventDefault(); const route = link.dataset.route; if (route === 'opportunities') state.stage = 'base'; history.pushState(null, '', routes[route]); showRoute(route, true); }));
  window.addEventListener('hashchange', () => showRoute(routeFromHash(), true));
  showRoute(routeFromHash());
  start();
})();
