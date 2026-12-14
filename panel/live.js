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
  const state = { meta: null, filter: null, route: 'radar', stage: 'base', days: [], shown: 0, dayStates: new Map(), generation: 0, busy: false, observer: null, opener: null, detailRequest: 0, config: null, relatedConfig: null, relatedDraft: null, lastFocusTarget: null, lastPointerTarget: null };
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
    const pipeline = meta.pipeline || {};
    $('#pipeline-note').textContent = pipeline.state === 'importing'
      ? `Importação local em andamento · ${number.format(pipeline.imported || 0)} registros no catálogo.`
      : pipeline.state === 'processing'
        ? `Atualizando filtros e classificação em segundo plano · ${number.format(pipeline.related?.cursor || 0)} registros percorridos.`
      : pipeline.state === 'error' ? `Processamento suspenso: ${pipeline.last_error || 'verifique o perfil.'}`
      : meta.total ? 'Catálogo local persistido · consultar as abas não refaz a coleta nem chama a IA.'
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
    if (!state.dayStates.has(date)) state.dayStates.set(date, {
      stage: 'data', views: new Map(), report: null, reportLoading: false, reportError: null,
      messages: [], chatLoading: false, chatError: null, chatLoaded: false, focusedRecordId: null,
    });
    return state.dayStates.get(date);
  }
  function viewState(day, stage) {
    const stateForDay = dayState(day.date);
    if (!stateForDay.views.has(stage)) stateForDay.views.set(stage, {
      page: 0, expanded: false, items: [], loading: false, error: null, request: 0,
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
    return items.length ? `<div class="table-scroll" tabindex="0" role="region" aria-label="${esc(label)} de ${esc(day.date)}"><table class="opportunity-table"><thead><tr><th scope="col">PUBLICAÇÃO</th><th scope="col">ÓRGÃO / ENTIDADE</th><th scope="col">ADERÊNCIA</th><th scope="col">PRAZO / SITUAÇÃO</th><th scope="col">VALOR</th><th scope="col">FONTE</th></tr></thead><tbody>${items.map(row).join('')}</tbody></table></div>` : `<p class="empty-state">Nenhum registro ${label === 'Dados brutos' ? 'coletado' : 'encontrado'} nesta página.</p>`;
  }
  function conditionRows(day) {
    const conditions = state.relatedDraft || state.relatedConfig?.conditions || [];
    const rows = conditions.length ? conditions : [{ operator: 'contains', value: '', join: 'and' }];
    return rows.map((condition, index) => {
      const prefix = `related-${day.date}-${index}`;
      return `<div class="related-condition" data-condition-row="${index}">${index ? `<label class="sr-only" for="${prefix}-join">Conector da condição ${index + 1}</label><select id="${prefix}-join" data-condition-join aria-label="Conector antes da condição ${index + 1}"><option value="and" ${condition.join === 'and' ? 'selected' : ''}>E</option><option value="or" ${condition.join === 'or' ? 'selected' : ''}>OU</option></select>` : '<span class="related-first-join" aria-hidden="true">Onde</span>'}<label class="sr-only" for="${prefix}-op">Operador da condição ${index + 1}</label><select id="${prefix}-op" data-condition-operator aria-label="Operador da condição ${index + 1}"><option value="contains" ${condition.operator === 'contains' ? 'selected' : ''}>Contém</option><option value="not_contains" ${condition.operator === 'not_contains' ? 'selected' : ''}>Não contém</option></select><label class="sr-only" for="${prefix}-value">Termo da condição ${index + 1}</label><input id="${prefix}-value" data-condition-value maxlength="120" value="${esc(condition.value)}" placeholder="Digite palavra ou expressão" required>${index ? `<button type="button" class="day-action related-remove" data-remove-condition aria-label="Remover condição ${index + 1}">Remover</button>` : ''}</div>`;
    }).join('');
  }
  function dateTabLabel(date) {
    return human(date, { day: '2-digit', month: 'short', year: '2-digit' }).replace(/\./g, '').toUpperCase();
  }
  function relatedEditor(day) {
    const config = state.relatedConfig;
    const pending = config?.configured && !config.complete;
    const note = !config?.configured ? 'Defina as condições e execute para classificar os registros.'
      : pending ? `Aplicando ao histórico · ${number.format(config.cursor || 0)} percorridos; ${number.format(config.matched || 0)} relacionados até agora.`
      : `Filtro salvo · ${number.format(config.matched || 0)} relacionados; ${number.format(config.attention || 0)} quase aderentes com sinal do perfil.`;
    return `<section class="related-editor" aria-label="Filtro global de relacionados"><div class="related-editor-head"><div><strong>Filtro de Relacionados</strong><p>Global · objeto, complemento, órgão, município e UF</p></div><button type="button" class="day-action" data-add-condition>+ Condição</button></div><form data-related-form="${esc(day.date)}"><div class="related-condition-list">${conditionRows(day)}</div><p class="related-logic-note">Condições avaliadas na ordem exibida; E/OU é aplicado da esquerda para a direita.</p><div class="related-editor-foot"><p class="settings-note" data-related-status role="status">${esc(note)}</p><button class="primary-button" type="submit" data-related-submit>Executar</button></div></form></section>`;
  }
  function aiHtml(day) {
    const s = dayState(day.date), report = s.report;
    const enabled = Boolean(state.meta?.pipeline?.ai_enabled);
    const summary = !report ? 'Carregando análises salvas…' : !report.configured ? 'Configure e execute o filtro de Relacionados para selecionar os registros.'
      : !enabled && !report.analyzed ? `${number.format(report.total || 0)} registros elegíveis; chamadas de embeddings e LLM desativadas no servidor.`
      : `${number.format(report.analyzed)} analisados · ${number.format(report.pending)} aguardando · ${number.format(report.highlights)} destaques · ${number.format(report.attention)} atenção`;
    const items = report?.items?.length ? `<ul class="ai-report-list">${report.items.map((item) => `<li><strong>${esc(item.title || 'Objeto não informado')}</strong><span>${item.score === null ? 'Sem nota' : `Nota ${number.format(item.score)}`} · ${esc(item.org || 'Órgão não informado')}</span><p>${esc(item.summary || item.reason || '')}</p></li>`).join('')}</ul>` : '<p class="empty-state">Ainda não há análises persistidas para este dia.</p>';
    const reportArea = s.reportLoading ? '<p class="empty-state" role="status">Consultando análises salvas…</p>'
      : s.reportError ? `<p class="empty-state" role="alert">${errorText(s.reportError)} <button type="button" class="day-action" data-retry>Atualizar</button></p>`
      : `<details class="ai-report" ${report?.analyzed ? '' : 'open'}><summary>Relatório do dia · ${esc(summary)}</summary><div class="ai-report-body"><p>Resumo formado pelas análises individuais já persistidas; abrir esta aba não gera novas chamadas.</p>${items}</div></details>`;
    const messages = s.messages.map((message) => `<div class="chat-message ${message.role === 'assistant' ? 'assistant' : 'user'}"><strong>${message.role === 'assistant' ? 'IA' : 'Você'}</strong><p>${esc(message.content)}</p></div>`).join('');
    const chatNote = !enabled ? 'Chat indisponível: chamadas de IA estão desativadas no servidor.' : s.chatError ? esc(s.chatError) : '';
    const chat = `<section class="ai-chat"><h4>Converse sobre este dia</h4><div class="chat-messages" data-chat-messages="${esc(day.date)}" aria-live="polite">${s.chatLoading ? '<p role="status">Carregando conversa…</p>' : messages || '<p class="empty-state">Faça uma pergunta sobre os registros e filtros exibidos.</p>'}</div><form data-chat-form="${esc(day.date)}"><label class="sr-only" for="chat-question-${esc(day.date)}">Pergunta sobre este dia</label><textarea id="chat-question-${esc(day.date)}" data-chat-question rows="2" maxlength="4000" placeholder="Pergunte sobre os registros deste dia" ${enabled ? '' : 'disabled'} required></textarea><button class="primary-button" type="submit" ${enabled ? '' : 'disabled'}>Enviar</button></form><p class="settings-note" data-chat-status role="status">${chatNote}</p></section>`;
    const config = state.config;
    const settings = `<details class="ai-settings"><summary>Configurar análise</summary><div><label>Instrução para o LLM<textarea data-ai-prompt rows="5" maxlength="4000">${esc(config?.prompt || '')}</textarea></label><label>Nota mínima para destaque <output data-ai-threshold-value>${number.format(config?.threshold ?? 80)}</output><input data-ai-threshold type="range" min="0" max="100" step="5" value="${config?.threshold ?? 80}"></label><button type="button" class="primary-button" data-ai-save>Salvar configuração</button><p class="settings-note" data-ai-config-status>${config ? 'Configuração salva no catálogo.' : 'Carregando configuração…'}</p><p class="ai-gate-note">${enabled ? 'Chamadas habilitadas na inicialização do servidor.' : 'Chamadas externas permanecem desativadas.'}</p></div></details>`;
    return `<section class="ai-day-panel"><h4>IA · ${esc(dateTabLabel(day.date))}</h4>${reportArea}${chat}${settings}</section>`;
  }
  function dayHtml(day) {
    const s = dayState(day.date), stage = s.stage;
    const data = viewState(day, stage);
    const counts = { data: day.total, related: day.related || 0, relevant: day.relevant || 0, ai: day.ai || 0 };
    const tabs = [['data', dateTabLabel(day.date), counts.data], ['related', 'Relacionados', counts.related], ['relevant', 'Relevante', counts.relevant], ['ai', 'IA', counts.ai]]
      .map(([key, title, count]) => `<button type="button" id="tab-${day.date}-${key}" role="tab" class="day-tab ${stage === key ? 'active' : ''}" data-day-stage="${key}" aria-selected="${stage === key}" aria-controls="panel-${day.date}">${esc(title)} <span class="day-tab-count">${number.format(count)}</span></button>`).join('');
    let content = '';
    let footer = '';
    if (stage === 'ai') content = aiHtml(day);
    else {
      const total = stage === 'data' ? day.total : stage === 'related' ? day.related || 0 : day.relevant || 0;
      const limit = data.expanded ? 100 : 20;
      const pages = Math.max(1, Math.ceil(total / limit));
      const from = data.items.length ? data.page * limit + 1 : 0;
      const to = data.items.length ? data.page * limit + data.items.length : 0;
      if (stage === 'related') content += relatedEditor(day);
      if (data.loading) content += '<p class="empty-state" role="status">Carregando registros salvos…</p>';
      else if (data.error) content += `<p class="empty-state" role="alert">${errorText(data.error)} <button type="button" class="day-action" data-retry>Tentar novamente</button></p>`;
      else if (stage === 'relevant') {
        const direct = data.items.filter((item) => item.relatedStatus === 'matched' && item.status === 'potential');
        const attention = data.items.filter((item) => item.relatedStatus === 'attention' || item.status === 'insufficient');
        content += `<section class="relevant-results"><h4>Relevante <span class="day-tab-count">${number.format(Math.max(0, (day.relevant || 0) - (day.attention || 0)))}</span></h4>${resultsTable(direct, day, 'Relevante')}</section><section class="attention-subcard"><h4>Atenção <span class="day-tab-count">${number.format(day.attention || 0)}</span></h4><p>Quase passou no filtro ou exige validação do contexto.</p>${resultsTable(attention, day, 'Atenção')}</section>`;
      } else content += resultsTable(data.items, day, stage === 'data' ? 'Dados brutos' : 'Relacionados');
      footer = `<div class="day-footer"><span>Mostrando ${number.format(from)}–${number.format(to)} de ${number.format(total)}</span><div class="day-actions">${pages > 1 ? `<button type="button" class="day-action" data-page="prev" ${data.page === 0 || data.loading ? 'disabled' : ''}>Anterior</button><span>Página ${data.page + 1} de ${pages}</span><button type="button" class="day-action" data-page="next" ${data.page >= pages - 1 || data.loading ? 'disabled' : ''}>Próxima</button>` : ''}${total > 20 ? `<button type="button" class="day-action" data-expand>${data.expanded ? '20 por página' : '100 por página'}</button>` : ''}</div></div>`;
    }
    return `<article class="day-card" data-day="${esc(day.date)}" aria-busy="${stage !== 'ai' && data.loading}"><div class="day-tabs" role="tablist" aria-label="Resultados de ${esc(dateTabLabel(day.date))}">${tabs}</div><div class="day-panel" id="panel-${esc(day.date)}" role="tabpanel" aria-labelledby="tab-${esc(day.date)}-${stage}">${content}</div>${footer}</article>`;
  }
  function replaceDay(day, focus) {
    const card = $(`[data-day="${day.date}"]`);
    if (!card) return;
    card.outerHTML = dayHtml(day);
    if (focus) $(`[data-day="${day.date}"] ${focus}`)?.focus({ preventScroll: true });
  }
  async function loadChat(day) {
    const s = dayState(day.date);
    if (s.chatLoaded || s.chatLoading) return;
    s.chatLoading = true; replaceDay(day);
    try {
      let id = null;
      try { id = localStorage.getItem(`pncp-ai-chat-${day.date}`); } catch { /* Conversa permanece na sessão. */ }
      const result = await api('ai-chat', { day: day.date, conversationId: id || '' });
      s.chatId = result.conversationId || id || null;
      s.messages = result.messages || [];
      s.chatLoaded = true;
    } catch (error) { s.chatError = error.message; }
    finally { s.chatLoading = false; replaceDay(day); }
  }
  async function loadAiDay(day, focus) {
    const s = dayState(day.date);
    const generation = state.generation;
    s.reportLoading = true; s.reportError = null; replaceDay(day);
    try {
      if (!state.config) state.config = await api('funnel-config');
      const report = await api('ai-report', { day: day.date });
      if (generation === state.generation) s.report = report;
    } catch (error) { if (generation === state.generation) s.reportError = error; }
    s.reportLoading = false;
    if (generation === state.generation) { replaceDay(day, focus); loadChat(day); }
  }
  async function loadDay(day, focus) {
    const s = dayState(day.date), stage = s.stage;
    if (stage === 'ai') return loadAiDay(day);
    const view = viewState(day, stage), generation = state.generation, request = ++view.request;
    view.loading = true; view.error = null; replaceDay(day);
    const limit = view.expanded ? 100 : 20;
    const params = { ...currentParams(), stage: stage === 'data' ? 'base' : stage, day: day.date,
      limit, offset: view.page * limit };
    if (stage === 'relevant') params.classification = '';
    try {
      const result = await api('records', params);
      if (state.generation !== generation || view.request !== request) return;
      view.items = result.items;
    } catch (error) { if (state.generation !== generation || view.request !== request) return; view.error = error; }
    view.loading = false;
    replaceDay(day, focus);
  }
  function syncRelatedDraft(form) {
    if (!form) return;
    state.relatedDraft = [...form.querySelectorAll('[data-condition-row]')].map((row, index) => ({
      operator: row.querySelector('[data-condition-operator]')?.value || 'contains',
      value: row.querySelector('[data-condition-value]')?.value || '',
      join: index ? row.querySelector('[data-condition-join]')?.value || 'and' : 'and',
    }));
  }
  async function saveRelatedConfiguration(form) {
    syncRelatedDraft(form);
    const button = form.querySelector('[data-related-submit]');
    const status = form.querySelector('[data-related-status]');
    button.disabled = true;
    if (status) status.textContent = 'Salvando o filtro e iniciando aplicação ao histórico…';
    try {
      const response = await fetch('/api/related-config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conditions: state.relatedDraft }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Não foi possível aplicar o filtro.');
      state.relatedConfig = result;
      state.relatedDraft = result.conditions || [];
      if (status) status.textContent = result.complete
        ? `Filtro salvo · ${number.format(result.matched)} relacionados; ${number.format(result.attention || 0)} quase aderentes.`
        : 'Filtro salvo · aplicando ao histórico em segundo plano.';
      renderFeed();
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
      if (result.complete && !previous.complete && state.route === 'opportunities') renderFeed();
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
          day: day.date, question, conversationId: dayStateValue.chatId || undefined,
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
      dayStateValue.chatId = result.conversationId;
      try { localStorage.setItem(`pncp-ai-chat-${day.date}`, result.conversationId); } catch { /* A conversa continua salva no servidor. */ }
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
      state.config = result;
      if (status) status.textContent = result.aiEnabled ? 'Salvo; os registros elegíveis entram na fila.' : 'Salvo. Nenhuma chamada de IA foi feita.';
    } catch (error) { if (status) status.textContent = error.message; }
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
  async function renderFeed() {
    if (!state.filter) return;
    const generation = ++state.generation;
    state.stage = 'base';
    state.observer?.disconnect(); state.busy = false; state.shown = 0; state.days = []; state.dayStates.clear();
    $('#feed').innerHTML = '<p class="empty-state" role="status">Consultando o catálogo local…</p>';
    $('#load-more').hidden = true; $('#feed-end-text').hidden = true;
    $('#match-count').textContent = 'Consultando…';
    const filter = currentParams();
    $('#feed-context').textContent = `${shortDate(filter.start)} a ${shortDate(filter.end)} · dados pré-processados por dia`;
    try {
      const result = await api('days', filter);
      if (generation !== state.generation) return;
      state.days = result.days;
      $('#match-count').textContent = `${number.format(result.total)} registros nesta seleção`;
      if (!result.total) {
        $('#feed').innerHTML = '<p class="empty-state">Nenhuma publicação encontrada neste período e filtro.</p>';
        return;
      }
      $('#feed').innerHTML = '';
      await appendDays();
    } catch (error) {
      if (generation !== state.generation) return;
      $('#match-count').textContent = 'Consulta indisponível';
      $('#feed').innerHTML = `<p class="empty-state" role="alert">${errorText(error)} <button class="day-action" type="button" data-refresh>Tentar novamente</button></p>`;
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
    document.title = `${radar ? 'Radar diário' : 'Funil'} | Radar de Oportunidades`;
    $('#feed-title').textContent = state.route === 'opportunities' ? 'Funil' : 'Radar diário';
    state.observer?.disconnect();
    if (!radar && state.filter) { populateForm(); renderFeed(); }
    else if (!radar) $('#feed').innerHTML = '<p class="empty-state">O catálogo local ainda está sendo montado. Os registros aparecerão automaticamente após a importação em segundo plano.</p>';
    if (focus) {
      const heading = radar ? $('.intro h1') : $('#feed-title');
      heading.tabIndex = -1; heading.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'instant' });
    }
  }
  async function start() {
    if (state.bootstrapping) return;
    state.bootstrapping = true;
    $('#refresh-data').disabled = true;
    try {
      const [meta, related, config] = await Promise.all([api('bootstrap'), api('related-config'), api('funnel-config')]);
      renderMetadata(meta);
      state.relatedConfig = related;
      state.relatedDraft = related.conditions || [];
      state.config = config;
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
  window.setInterval(pollRelatedConfiguration, 2500);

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
    if (state.route !== 'opportunities') { history.replaceState(null, '', routes.opportunities); showRoute('opportunities'); }
    else renderFeed();
    closeFilter();
  });
  $('#filter-reset').addEventListener('click', () => {
    if (!state.meta?.defaultStart || !state.meta?.last) return;
    state.filter = { start: state.meta.defaultStart, end: state.meta.last, query: '', view: 'all', area: '', uf: '' };
    history.replaceState(null, '', routes.opportunities); showRoute('opportunities'); closeFilter();
  });
  document.querySelectorAll('[data-preset]').forEach((button) => button.addEventListener('click', () => {
    if (!state.meta?.first || !state.meta?.last) return;
    $('#date-start').value = [state.meta.first, shifted(state.meta.last, 1 - Number(button.dataset.preset))].sort().at(-1);
    $('#date-end').value = state.meta.last;
  }));
  $('#refresh-data').addEventListener('click', start);
  $('#load-more').addEventListener('click', appendDays);

  feedSection.addEventListener('input', (event) => {
    if (event.target.matches('[data-condition-value]')) syncRelatedDraft(event.target.closest('form'));
    if (event.target.matches('[data-ai-threshold]')) {
      const output = event.target.closest('[data-day]').querySelector('[data-ai-threshold-value]');
      output.value = event.target.value; output.textContent = event.target.value;
    }
  });
  feedSection.addEventListener('change', (event) => {
    if (event.target.matches('[data-condition-join], [data-condition-operator]')) syncRelatedDraft(event.target.closest('form'));
  });
  feedSection.addEventListener('focusin', (event) => {
    const target = event.target;
    state.lastFocusTarget = target.id || target.getAttribute('aria-label') || target.dataset.dayStage || target.dataset.conditionOperator || target.dataset.conditionJoin || target.dataset.conditionValue || target.tagName.toLowerCase();
  });
  feedSection.addEventListener('pointerover', (event) => {
    const target = event.target.closest('[data-day-stage], [data-detail], [data-condition-row], [data-chat-question], [data-ai-prompt], [data-ai-threshold]');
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
    if (button.hasAttribute('data-add-condition')) {
      if ((state.relatedDraft || []).length >= 12) {
        const status = card.querySelector('[data-related-status]');
        if (status) status.textContent = 'Limite de 12 condições atingido.';
        return;
      }
      const draft = state.relatedDraft || state.relatedConfig?.conditions || [];
      state.relatedDraft = [...draft, { operator: 'contains', value: '', join: 'and' }];
      if (current) { replaceDay(day, `[data-condition-value]:last-of-type`); }
      card.querySelector('[data-condition-value]:last-of-type')?.focus();
      return;
    }
    if (button.hasAttribute('data-remove-condition')) {
      const index = Number(button.closest('[data-condition-row]').dataset.conditionRow);
      const form = button.closest('form'); syncRelatedDraft(form);
      state.relatedDraft.splice(index, 1);
      if (current) replaceDay(day, '[data-add-condition]');
      return;
    }
    if (!current || !day) return;
    if (button.dataset.dayStage) {
      current.stage = button.dataset.dayStage;
      if (current.stage === 'ai') loadAiDay(day, `[data-day-stage="ai"]`);
      else loadDay(day, `[data-day-stage="${current.stage}"]`);
      return;
    }
    if (button.hasAttribute('data-ai-save')) return saveFunnelConfig(button);
    if (button.dataset.page || button.hasAttribute('data-expand') || button.hasAttribute('data-retry')) {
      if (current.stage === 'ai') return loadAiDay(day, '[data-retry]');
      const view = viewState(day, current.stage);
      const total = current.stage === 'data' ? day.total : current.stage === 'related' ? day.related || 0 : day.relevant || 0;
      const limit = view.expanded ? 100 : 20;
      const pages = Math.max(1, Math.ceil(total / limit));
      if (button.hasAttribute('data-expand')) { view.expanded = !view.expanded; view.page = 0; return loadDay(day, '[data-expand]'); }
      if (button.dataset.page) {
        view.page = Math.max(0, Math.min(pages - 1, view.page + (button.dataset.page === 'next' ? 1 : -1)));
        return loadDay(day, `[data-page="${button.dataset.page}"]:not(:disabled)`);
      }
      return loadDay(day);
    }
  });

  $('#dialog-close').addEventListener('click', () => $('#details').close());
  $('#details').addEventListener('close', () => { state.detailRequest++; if (state.opener?.isConnected) state.opener.focus(); });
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
    history.pushState(null, '', routes[route]); showRoute(route, true);
  }));
  window.addEventListener('hashchange', () => showRoute(routeFromHash(), true));
  showRoute(routeFromHash());
  start();
})();
