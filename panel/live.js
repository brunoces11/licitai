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
  const labels = { potential: 'Sinal textual', insufficient: 'Revisar contexto', pending: 'Não analisada' };
  const routes = { radar: '#radar', opportunities: '#oportunidades', highlights: '#destaques', alerts: '#alertas' };
  const routeTitles = { radar: 'Radar diário', opportunities: 'Publicações', highlights: 'Em destaque', alerts: 'Em alerta' };
  const state = { meta: null, filter: null, route: 'radar', days: [], shown: 0, dayStates: new Map(), generation: 0, busy: false, observer: null, opener: null, detailRequest: 0 };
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
  const currentParams = () => ({ ...state.filter, view: state.route === 'highlights' ? 'direct' : state.route === 'alerts' ? 'selected' : state.filter.view });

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
    $('#filter-view').innerHTML = '<option value="all">Todas as publicações</option><option value="selected">Sinais do perfil · a validar</option>';
    $('#filter-view').previousElementSibling.insertAdjacentHTML('beforebegin', '<label for="filter-area">Área do perfil IN Groupe</label><select id="filter-area"><option value="">Todas as áreas</option></select><label for="filter-uf">UF</label><select id="filter-uf"><option value="">Todas as UFs</option></select>');
    $('#filter-panel').style.maxHeight = '80vh';
    $('#filter-panel').style.overflowY = 'auto';
    $('#filter-form .field-hint').textContent = 'Carregando cobertura das bases…';
    $('[data-preset="1"]').textContent = 'Última data';
    const summary = $('.filter-summary');
    summary.insertAdjacentHTML('beforeend', '<button type="button" class="text-button" id="refresh-data">Atualizar dados</button>');
    $('#feed-title').textContent = 'Publicações';
    $('#load-more').hidden = true;
    $('#feed-end-text').hidden = true;
    // Compatível também com a estrutura anterior, sem as rotas da sidebar.
    document.querySelectorAll('.side-nav > .nav-link').forEach((link, i) => { if (!link.dataset.route) link.dataset.route = i ? 'opportunities' : 'radar'; });
    const brand = $('.brand');
    if (!brand.dataset.route) brand.dataset.route = 'radar';
  }

  function renderMetadata(meta) {
    state.meta = meta;
    $('.intro-date span').textContent = `Última publicação: ${shortDate(meta.last)}`;
    $('#overview-title').textContent = `Publicações de ${human(meta.last, { day: '2-digit', month: 'long', year: 'numeric' })}`;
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
    $('#partial-note').textContent = `Datas com registros: ${ranges}. ${meta.pendingDays.length} dia(s) com tarefas de coleta pendentes. Último registro coletado em ${collected}. A triagem por termos não confirma aderência nem situação atual. ${meta.profileError || ''}`;
    const max = Math.max(...meta.week.map((day) => day.total), 1);
    $('#chart').innerHTML = meta.week.map((day) => {
      const coverage = day.coverage === 'complete' ? 'coleta marcada como concluída' : day.coverage === 'partial' ? 'coleta parcial' : 'cobertura não confirmada';
      const title = `${shortDate(day.date)}: ${number.format(day.total)} publicações; ${coverage}`;
      return `<div class="chart-bar-item ${day.date === meta.last ? 'today' : ''}" tabindex="0" title="${esc(title)}" aria-label="${esc(title)}"><div class="chart-track"><div class="chart-bar" style="--bar:${Math.round(day.total * 100 / max)}%"></div></div><span class="chart-date">${human(day.date, { day: '2-digit', month: '2-digit' })}${day.coverage !== 'complete' ? '*' : ''}</span></div>`;
    }).join('');
    $('#filter-area').innerHTML = '<option value="">Todas as áreas</option>' + meta.categories.map((c) => `<option value="${c.id}">${esc(c.title)} · ${c.weight}%</option>`).join('');
    $('#filter-area').disabled = !meta.categories.length;
    $('#filter-view option[value="selected"]').disabled = !meta.categories.length;
    $('#filter-uf').innerHTML = '<option value="">Todas as UFs</option>' + meta.states.map((uf) => `<option>${esc(uf)}</option>`).join('');
    for (const id of ['date-start', 'date-end']) { $(`#${id}`).min = meta.first; $(`#${id}`).max = meta.last; }
    $('#filter-form .field-hint').textContent = `Bases entre ${shortDate(meta.first)} e ${shortDate(meta.last)}, com lacunas. Áreas buscam termos no objeto e na informação complementar; anexos ainda não analisados.`;
  }

  async function renderCandidateCount(meta) {
    if (meta.profileError) { $('#attention-count').textContent = '—'; return; }
    try {
      const result = await api('days', { start: meta.last, end: meta.last, view: 'selected' });
      if (state.meta !== meta) return;
      $('#attention-count').textContent = number.format(result.total);
    } catch { if (state.meta === meta) $('#attention-count').textContent = '—'; }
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

  function populateForm() {
    if (!state.filter) return;
    $('#query').value = state.filter.query;
    $('#date-start').value = state.filter.start;
    $('#date-end').value = state.filter.end;
    $('#filter-view').value = state.route === 'alerts' ? 'selected' : state.filter.view;
    $('#filter-area').value = state.filter.area;
    $('#filter-uf').value = state.filter.uf;
    $('#filter-error').textContent = '';
  }
  function dayState(date) {
    if (!state.dayStates.has(date)) state.dayStates.set(date, { page: 0, expanded: false, items: [], loading: true, request: 0, error: null, layer: 'all', layerSettings: false, previewRules: {}, previewOpenRule: null });
    return state.dayStates.get(date);
  }
  const layers = [
    { id: 'all', label: 'Todas as publicações' },
    { id: 'base', label: 'Filtro base', description: 'Uma seleção ampla para encontrar possíveis conexões com o perfil.', rules: [
      ['profile', 'Áreas do perfil', 'Buscar sinais nas 30 áreas de interesse.'],
      ['scope', 'Objeto e itens', 'Considerar objeto, informações complementares e itens disponíveis.'],
      ['unrelated', 'Fora do escopo', 'Afastar objetos claramente sem relação, sem descarte por palavra isolada.'],
      ['uncertain', 'Dados insuficientes', 'Manter registros genéricos ou incompletos como pendentes.']
    ], examples: ['identity', 'certificates', 'integration', 'pending'] },
    { id: 'advanced', label: 'Filtro avançado', description: 'Contexto e materialidade para refinar os candidatos.', rules: [
      ['delivery', 'Entrega contratada', 'Diferenciar solução contratada de exigência feita ao fornecedor.'],
      ['context', 'Contexto funcional', 'Exigir vínculo com o perfil para termos genéricos como segurança ou API.'],
      ['exclusions', 'Exclusões do perfil', 'Sinalizar ponto facial, catraca simples e hardware genérico isolados; considerar exceções documentadas.'],
      ['value', 'Valor de referência', 'Priorizar a partir de R$ 50 mil, sem descarte automático abaixo desse valor.'],
      ['exceptions', 'Exceções e lacunas', 'Preservar valor ausente, temas prioritários e projetos menores estratégicos.'],
      ['parts', 'Itens e lotes', 'Considerar uma parcela pertinente de uma contratação ampla.']
    ], examples: ['identity', 'certificates', 'integration'] },
    { id: 'relevant', label: 'Relevantes', description: 'Candidatos com correspondência consistente para análise.', rules: [
      ['fit', 'Correspondência ao perfil', 'Identificar a área aplicável e a função relacionada à entrega.'],
      ['evidence', 'Evidência disponível', 'Relacionar a seleção ao objeto, item ou trecho disponível.'],
      ['weight', 'Prioridade da área', 'Exibir o peso da categoria separadamente da aderência.'],
      ['pending', 'Ressalvas visíveis', 'Apontar documentação ausente e capacidade de atendimento a confirmar.'],
      ['phase', 'Fase do processo', 'Distinguir oportunidade, planejamento e inteligência contratual.']
    ], examples: ['identity', 'certificates'] },
    { id: 'highlights', label: 'Destaques', description: 'Seleção prioritária com aderência sustentada por evidência.', rules: [
      ['direct', 'Entrega central aderente', 'A contratação ou lote deve corresponder diretamente a uma área do perfil.'],
      ['documented', 'Evidência documental', 'Exigir trecho que sustente a entrega selecionada.'],
      ['noConflict', 'Exclusões verificadas', 'Não destacar quando houver conflito de escopo sem esclarecimento.'],
      ['freshness', 'Situação e prazo', 'Exibir fase e prazo conhecidos; verificar a fonte antes de indicar oportunidade aberta.'],
      ['qualification', 'Capacidade a confirmar', 'Separar aderência temática de habilitação e capacidade comercial.']
    ], examples: ['identity'] },
    { id: 'curation', label: 'Curadoria da IA', description: 'Um resumo para decidir o que analisar primeiro.', rules: [
      ['highlights', 'Somente destaques', 'Gerar resumo quando houver destaques disponíveis.'],
      ['sources', 'Evidências e fontes', 'Apresentar o motivo da seleção e a referência documental.'],
      ['missing', 'Lacunas e próximos passos', 'Informar dados não localizados e o que precisa ser confirmado.'],
      ['stage', 'Fase e prazo', 'Distinguir situação do processo e prazo informado.']
    ] }
  ];
  const previewExamples = {
    identity: { title: 'Plataforma de identificação biométrica', category: 'Identidade biométrica · exemplo fictício', detail: 'Objeto: implantação de solução de identificação e captura biométrica.', status: 'Aderência direta', value: 'Valor ilustrativo: R$ 2,4 mi', note: 'Trecho fictício: “implantação de plataforma de identificação biométrica”.' },
    certificates: { title: 'Gestão do ciclo de certificados digitais', category: 'CLM · exemplo fictício', detail: 'Objeto: emissão, renovação e revogação de certificados corporativos.', status: 'Escopo a confirmar', value: 'Valor não localizado', note: 'Confirmar os requisitos e a parcela contratada nos anexos.' },
    integration: { title: 'Integração de cadastros de identificação', category: 'Interoperabilidade · exemplo fictício', detail: 'Objeto: integração de bases utilizadas na identificação de pessoas.', status: 'Análise pendente', value: 'Valor ilustrativo: R$ 420 mil', note: 'Verificar a finalidade e os limites do lote pertinente.' },
    pending: { title: 'Modernização de sistemas institucionais', category: 'Área a definir · exemplo fictício', detail: 'Descrição genérica; os itens podem esclarecer o escopo.', status: 'Informação insuficiente', value: 'Valor não localizado', note: 'Consultar os documentos antes de concluir.' }
  };
  function previewRuleEnabled(s, layer, rule) {
    return s.previewRules[layer.id]?.[rule[0]] !== false;
  }
  function previewSettings(day, s, selected) {
    const input = (rule) => `<input type="checkbox" data-preview-rule="${esc(rule[0])}" ${previewRuleEnabled(s, selected, rule) ? 'checked' : ''}>`;
    const label = (rule) => `<span><strong>${esc(rule[1])}</strong><small>${esc(rule[2])}</small></span>`;
    let rules, instruction;
    if (selected.id === 'base') {
      instruction = 'Opção 1 · Marque os critérios diretamente na lista.';
      rules = `<div class="layer-rule-list">${selected.rules.map((rule) => `<label class="layer-rule">${input(rule)}${label(rule)}</label>`).join('')}</div>`;
    } else if (selected.id === 'advanced') {
      instruction = 'Opção 2 · Abra cada critério para ajustá-lo.';
      rules = `<div class="layer-rule-accordion">${selected.rules.map((rule) => `<details data-preview-detail="${esc(rule[0])}" ${s.previewOpenRule === rule[0] ? 'open' : ''}><summary>${esc(rule[1])}<span>${previewRuleEnabled(s, selected, rule) ? 'Ativo' : 'Desativado'}</span></summary><label class="layer-rule">${input(rule)}<span><strong>Usar critério</strong><small>${esc(rule[2])}</small></span></label></details>`).join('')}</div>`;
    } else if (selected.id === 'relevant') {
      instruction = 'Opção 3 · Ative ou desative os cartões de critérios.';
      rules = `<div class="layer-rule-cards">${selected.rules.map((rule) => `<label class="layer-rule layer-rule-card">${input(rule)}${label(rule)}</label>`).join('')}</div>`;
    } else if (selected.id === 'highlights') {
      instruction = 'Opção 4 · Revise e altere todos os requisitos em uma tabela.';
      rules = `<div class="layer-settings-table-wrap"><table class="layer-settings-table"><thead><tr><th>Requisito</th><th>Aplicação proposta</th><th>Usar</th></tr></thead><tbody>${selected.rules.map((rule) => `<tr><th scope="row">${esc(rule[1])}</th><td>${esc(rule[2])}</td><td><label><span class="sr-only">Usar ${esc(rule[1])}</span>${input(rule)}</label></td></tr>`).join('')}</tbody></table></div>`;
    } else {
      instruction = 'Opção 5 · Escolha o conteúdo que aparecerá no resumo.';
      rules = `<div class="layer-rule-options">${selected.rules.map((rule) => `<label class="layer-rule layer-rule-option">${label(rule)}${input(rule)}</label>`).join('')}</div>`;
    }
    return `<div class="layer-settings" id="layer-settings-${day.date}"><div class="layer-settings-head"><div><strong>Configurar ${esc(selected.label)}</strong><p>${instruction}</p></div><span>SIMULAÇÃO</span></div>${rules}<p class="layer-settings-foot">Ajustes apenas visuais nesta sessão. Não alteram os exemplos e não são salvos nem aplicados aos dados.</p></div>`;
  }
  function previewLegend(s, selected) {
    const rows = selected.rules.map((rule) => `<tr><th scope="row">${esc(rule[1])}</th><td>${esc(rule[2])}</td><td>${previewRuleEnabled(s, selected, rule) ? 'Ativo' : 'Desativado'}</td></tr>`).join('');
    return `<div class="layer-criteria"><div class="layer-criteria-heading"><strong>Como esta camada funciona</strong><span>Critérios propostos</span></div><div class="layer-legend-wrap"><table class="layer-legend"><thead><tr><th>Critério</th><th>Aplicação proposta</th><th>Na prévia</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }
  function previewResults(selected) {
    if (selected.id === 'curation') return `<div class="curation-card"><div class="curation-heading"><div><span class="curation-eyebrow">RESUMO EXECUTIVO · EXEMPLO FICTÍCIO</span><h5>Uma oportunidade para analisar</h5></div><span class="preview-badge">Destaque ilustrativo</span></div><p>Uma contratação de identificação biométrica apresenta relação direta com o perfil. Verifique o escopo e a capacidade de atendimento antes de avançar.</p><div class="curation-details"><div><span>POR QUE IMPORTA</span><strong>Identificação biométrica</strong></div><div><span>EVIDÊNCIA FICTÍCIA</span><strong>Objeto: implantação de plataforma biométrica</strong></div><div><span>PRÓXIMO PASSO</span><strong>Conferir documentos e situação</strong></div></div><p class="curation-foot">Valor ilustrativo: R$ 2,4 mi · Prazo e situação: a confirmar</p></div>`;
    const examples = selected.examples.map((key) => {
      const item = previewExamples[key];
      return `<article class="preview-result"><div class="preview-result-main"><span class="preview-result-category">${esc(item.category)}</span><h5>${esc(item.title)}</h5><p>${esc(item.detail)}</p><small>${esc(item.note)}</small></div><div class="preview-result-meta"><span class="preview-badge">${esc(item.status)}</span><span>${esc(item.value)}</span></div></article>`;
    }).join('');
    return `<div class="preview-results-heading"><strong>Publicações selecionadas</strong><span>${selected.examples.length} exemplos fictícios</span></div><div class="preview-results">${examples}</div>`;
  }
  function layerTabs(day, s, title) {
    const selected = layers.find((layer) => layer.id === s.layer) || layers[0];
    const panelId = `layer-panel-${day.date}`;
    const tabs = layers.map((layer) => {
      const count = layer.id === 'all' ? `<span class="layer-count" aria-label="${number.format(day.total)} publicações na seleção atual">${number.format(day.total)}</span>` : layer.examples ? `<span class="layer-count layer-count-example" aria-label="${layer.examples.length} exemplos fictícios">${layer.examples.length} <small>ex.</small></span>` : '';
      return `<button id="layer-tab-${day.date}-${layer.id}" type="button" role="tab" aria-controls="${panelId}" aria-selected="${layer.id === selected.id}" tabindex="${layer.id === selected.id ? 0 : -1}" class="layer-tab ${layer.id === selected.id ? 'active' : ''}" data-layer="${layer.id}">${esc(layer.label)}${count}</button>`;
    }).join('');
    const tabsHtml = `<div class="layer-tabs" role="tablist" aria-label="Visões de ${esc(title)}">${tabs}</div><p class="layer-count-note">Total da seleção atual · “ex.” indica exemplos fictícios, não resultados reais.</p>`;
    if (selected.id === 'all') return `<div class="all-label layer-area">${tabsHtml}</div>`;
    const settings = s.layerSettings ? previewSettings(day, s, selected) : '';
    return `<div class="all-label layer-area">${tabsHtml}<section id="${panelId}" class="layer-preview" role="tabpanel" aria-labelledby="layer-tab-${day.date}-${selected.id}"><div class="layer-preview-head"><div><span class="layer-preview-kicker">PROPOSTA · DADOS FICTÍCIOS</span><h4>${esc(selected.label)}</h4><p>${esc(selected.description)}</p></div><button type="button" class="layer-settings-button" data-layer-settings aria-label="Configurar ${esc(selected.label)}" aria-expanded="${s.layerSettings}" ${s.layerSettings ? `aria-controls="layer-settings-${day.date}"` : ''} title="Configurar ${esc(selected.label)}">⚙</button></div>${previewLegend(s, selected)}${settings}<p class="layer-preview-note">Prévia ilustrativa: os critérios e exemplos não são aplicados às publicações reais${selected.id === 'curation' ? ' e nenhuma análise de IA foi executada' : ''}.</p>${previewResults(selected)}</section></div>`;
  }
  function row(item) {
    const title = item.title.length > 190 ? item.title.slice(0, 187) + '…' : item.title;
    const category = item.areas.map((area) => area.title).join('; ') || 'Análise documental pendente';
    return `<tr><td><button type="button" class="opportunity-name" data-detail="${esc(item.id)}">${esc(title)}</button><span class="cell-sub opportunity-reason">${esc(item.reason)}</span></td><td>${esc(item.org)}<span class="cell-sub">${esc(item.city)} · ${esc(item.uf)}</span></td><td><span class="status ${esc(item.status)}">${esc(labels[item.status])}</span><span class="cell-sub">${esc(category)}</span></td><td>${item.deadline ? esc(shortDate(item.deadline)) : 'Não informado'}<span class="cell-sub">${esc(item.situation)}</span></td><td>${item.value === null ? 'Não informado' : esc(money.format(item.value))}<span class="cell-sub">Estimado na coleta</span></td><td><button type="button" class="source-button" data-detail="${esc(item.id)}" data-source="true">PNCP</button></td></tr>`;
  }
  function dayHtml(day) {
    const s = dayState(day.date), size = s.expanded ? 100 : 20;
    const pages = Math.max(1, Math.ceil(day.total / size));
    const from = s.items.length ? s.page * size + 1 : 0, to = s.items.length ? s.page * size + s.items.length : 0;
    const title = human(day.date, { day: '2-digit', month: 'long', year: 'numeric' });
    const table = s.loading ? '<p class="empty-state" role="status">Carregando publicações…</p>' : s.error ? `<p class="empty-state" role="alert">${errorText(s.error)} <button type="button" class="day-action" data-retry>Tentar novamente</button></p>` : s.items.length ? `<div class="table-scroll" tabindex="0" role="region" aria-label="Publicações de ${esc(title)}"><table class="opportunity-table"><thead><tr><th scope="col">PUBLICAÇÃO</th><th scope="col">ÓRGÃO / ENTIDADE</th><th scope="col">TRIAGEM IN GROUPE</th><th scope="col">PRAZO / SITUAÇÃO</th><th scope="col">VALOR</th><th scope="col">FONTE</th></tr></thead><tbody>${s.items.map(row).join('')}</tbody></table></div>` : '<p class="empty-state">Nenhum registro nesta página. Atualize a consulta.</p>';
    const pagination = pages > 1 ? `<button type="button" class="day-action" data-page="prev" ${s.page === 0 || s.loading ? 'disabled' : ''}>Anterior</button><span>Página ${s.page + 1} de ${pages}</span><button type="button" class="day-action" data-page="next" ${s.page >= pages - 1 || s.loading ? 'disabled' : ''}>Próxima</button>` : '';
    const expand = day.total > 20 ? `<button type="button" class="day-action" data-expand ${s.loading ? 'disabled' : ''}>${s.expanded ? '20 por página' : '100 por página'}</button>` : '';
    const currentSelection = currentParams().view === 'selected' || state.filter.area ? '<p class="layer-selection-note">Seleção atual: sinais textuais · validação pendente</p>' : '';
    const allResults = s.layer === 'all' ? `${currentSelection}<div id="layer-panel-${day.date}" role="tabpanel" aria-labelledby="layer-tab-${day.date}-all">${table}<div class="day-footer"><span>Mostrando ${number.format(from)}–${number.format(to)} de ${number.format(day.total)}</span><div class="day-actions">${pagination}${expand}</div></div></div>` : '';
    return `<article class="day-card" data-day="${day.date}" aria-busy="${s.loading}"><div class="day-head"><div class="day-title"><span class="day-icon">${icon('calendar')}</span><div><h3>${esc(title)}</h3><p>${esc(human(day.date, { weekday: 'long' }))}</p></div></div><p class="day-counts"><strong>${number.format(day.total)}</strong> publicações nesta seleção</p></div>${layerTabs(day, s, title)}${allResults}</article>`;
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
    state.observer?.disconnect(); state.busy = false; state.shown = 0; state.days = []; state.dayStates.clear();
    $('#feed').innerHTML = '<p class="empty-state" role="status">Consultando as bases…</p>';
    $('#load-more').hidden = true; $('#feed-end-text').hidden = true;
    $('#match-count').textContent = 'Consultando…';
    $('#nav-alerts-count')?.replaceChildren(document.createTextNode('—'));
    const filter = currentParams();
    const category = state.meta.categories.find((c) => c.id === filter.area);
    $('#feed-context').textContent = `${shortDate(filter.start)} a ${shortDate(filter.end)} · Publicações mais recentes primeiro`;
    try {
      const result = await api('days', filter);
      if (generation !== state.generation) return;
      state.days = result.days;
      $('#match-count').textContent = `${number.format(result.total)} registros encontrados`;
      if (filter.view === 'selected') $('#nav-alerts-count')?.replaceChildren(document.createTextNode(number.format(result.total)));
      if (!result.total) {
        $('#feed').innerHTML = `<p class="empty-state">${filter.view === 'direct' ? 'Os destaques dependem de validação documental. Consulte Em alerta para explorar sinais textuais do perfil.' : 'Nenhuma publicação encontrada nesta seleção. A cobertura possui lacunas; amplie o período ou ajuste os filtros.'}</p>`;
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
  function sourceDetails(item) {
    const fields = [['Órgão / entidade', item.org], ['Localidade', `${item.city} / ${item.uf}`], ['Número PNCP', item.id], ['Publicação', shortDate(item.day)], ['Prazo informado', item.deadline ? shortDate(item.deadline) : 'Não informado'], ['Valor estimado', item.value === null ? 'Não informado' : money.format(item.value)], ['Situação na coleta', item.situation], ['Modalidade', item.modality]];
    const areas = item.areas.length ? item.areas.map((area) => `<p><strong>${esc(area.id)}. ${esc(area.title)}</strong> · peso da área: ${area.weight}%</p><p class="source-evidence">${esc(area.field)}: “${esc(area.evidence)}”</p>`).join('') : '<p>Nenhum termo do perfil localizado. Isso não substitui a análise documental.</p>';
    return `<section class="source-summary"><div class="source-summary-heading"><h3>Dados da publicação</h3><span>PNCP · dados coletados</span></div><dl class="source-facts">${fields.map(([key, value]) => `<div><dt>${esc(key)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl><div class="source-context"><div><h4>Objeto completo</h4><p>${esc(item.object)}</p>${item.complement ? `<h4>Informação complementar</h4><p>${esc(item.complement)}</p>` : ''}</div><div><h4>Triagem exploratória · ${esc(labels[item.status])}</h4><p>${esc(item.reason)}</p>${areas}<p class="source-evidence">Termos são pistas. Aderência, capacidade de atendimento e oportunidade aberta dependem de confirmação documental. Nenhuma nota ou corte de pontuação foi aplicado.</p></div></div></section><section class="detail-block" id="sources"><h3>Fontes e documentos</h3><p>${safeLink(item.officialUrl, 'Página do registro no PNCP')}</p><p>${safeLink(item.originUrl, 'Sistema de origem')}</p><p>${safeLink(item.processUrl, 'Processo eletrônico')}</p><p>Anexos ainda não coletados nem analisados nesta etapa.</p><p>Base: ${esc(item.database)} · Coletado em: ${esc(item.collected)} · Atualização informada pelo PNCP: ${esc(item.updated || 'Não informada')}.</p><p>O prazo e a situação acima refletem a coleta. Confirme a situação atual na fonte oficial.</p></section>`;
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
  function routeFromHash() { return Object.keys(routes).find((route) => routes[route] === location.hash) || 'radar'; }
  function showRoute(route, focus = false) {
    state.route = route;
    const radar = route === 'radar';
    if (radar) { state.generation++; state.busy = false; }
    if ($('#radar-view')) $('#radar-view').hidden = !radar;
    else radarSections.forEach((section) => { section.hidden = !radar; });
    feedSection.hidden = radar;
    closeFilter(false); closeSettings(false);
    document.querySelectorAll('[data-route]').forEach((link) => { const current = link.dataset.route === route; link.classList.toggle('active', current || link.dataset.route === 'opportunities' && !radar); if (current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current'); });
    document.title = `${routeTitles[route]} | Radar de Oportunidades`;
    $('#feed-title').textContent = routeTitles[route];
    state.observer?.disconnect();
    if (!radar && state.filter) { populateForm(); renderFeed(); }
    if (focus) { const heading = radar ? $('.intro h1') : $('#feed-title'); heading.tabIndex = -1; heading.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'instant' }); }
  }
  async function start() {
    $('#refresh-data').disabled = true;
    try {
      const meta = await api('bootstrap');
      renderMetadata(meta);
      if (!state.filter) state.filter = { start: meta.defaultStart, end: meta.last, query: '', view: 'all', area: '', uf: '' };
      populateForm();
      showRoute(routeFromHash());
      renderCandidateCount(meta);
    } catch (error) {
      $('#processed-count').textContent = 'Não foi possível consultar as bases';
      $('#partial-note').textContent = error.message;
      $('#feed').innerHTML = `<p class="empty-state" role="alert">${errorText(error)} <button class="day-action" type="button" data-refresh>Tentar novamente</button></p>`;
    } finally { $('#refresh-data').disabled = false; }
  }

  prepareInterface();
  try { applyAppearance(JSON.parse(localStorage.getItem(APPEARANCE_KEY))); } catch { applyAppearance(null); }
  pollCollectorStatus();
  window.setInterval(pollCollectorStatus, 30000);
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
  $('#feed').addEventListener('click', (event) => {
    const button = event.target.closest('button'); if (!button) return;
    if (button.hasAttribute('data-refresh')) return start();
    if (button.dataset.detail) return showDetails(button.dataset.detail, button.dataset.source === 'true', button);
    const card = button.closest('[data-day]'); if (!card) return;
    const day = state.days.find((d) => d.date === card.dataset.day); if (!day) return;
    const s = dayState(day.date); let focus;
    if (button.dataset.layer) { s.layer = button.dataset.layer; s.layerSettings = false; s.previewOpenRule = null; return replaceDay(day, `[data-layer="${s.layer}"]`); }
    if (button.hasAttribute('data-layer-settings')) { s.layerSettings = !s.layerSettings; return replaceDay(day, '[data-layer-settings]'); }
    if (button.hasAttribute('data-expand')) { s.expanded = !s.expanded; s.page = 0; focus = '[data-expand]'; }
    else if (button.dataset.page) { const pages = Math.ceil(day.total / (s.expanded ? 100 : 20)); s.page = Math.max(0, Math.min(pages - 1, s.page + (button.dataset.page === 'next' ? 1 : -1))); focus = `[data-page="${button.dataset.page}"]:not(:disabled)`; }
    else if (!button.hasAttribute('data-retry')) return;
    loadDay(day, focus);
  });
  $('#feed').addEventListener('keydown', (event) => {
    const tab = event.target.closest('.layer-tab');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs = [...tab.parentElement.querySelectorAll('.layer-tab')];
    const index = tabs.indexOf(tab);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].click();
  });
  $('#feed').addEventListener('change', (event) => {
    const input = event.target.closest('[data-preview-rule]');
    if (!input) return;
    const card = input.closest('[data-day]');
    const day = state.days.find((entry) => entry.date === card?.dataset.day);
    if (!day) return;
    const s = dayState(day.date);
    s.previewRules[s.layer] ||= {};
    s.previewRules[s.layer][input.dataset.previewRule] = input.checked;
    s.previewOpenRule = input.closest('details')?.dataset.previewDetail || null;
    replaceDay(day, `[data-preview-rule="${input.dataset.previewRule}"]`);
  });
  $('#dialog-close').addEventListener('click', () => $('#details').close());
  $('#details').addEventListener('close', () => { state.detailRequest++; if (state.opener?.isConnected) state.opener.focus(); });
  document.addEventListener('keydown', (event) => { if (event.key !== 'Escape' || $('#details').open) return; if (!$('#filter-panel').hidden) closeFilter(); if ($('#settings-panel') && !$('#settings-panel').hidden) closeSettings(); });
  document.addEventListener('click', (event) => { if (!$('#filter-panel').hidden && !event.target.closest('.filter-wrap')) closeFilter(false); if ($('#settings-panel') && !$('#settings-panel').hidden && !event.target.closest('.profile-area')) closeSettings(false); });
  document.querySelectorAll('[data-route]').forEach((link) => link.addEventListener('click', (event) => { event.preventDefault(); const route = link.dataset.route; history.pushState(null, '', routes[route]); showRoute(route, true); }));
  window.addEventListener('hashchange', () => showRoute(routeFromHash(), true));
  showRoute(routeFromHash());
  start();
})();
