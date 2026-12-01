// Página de compra (semiautomática): o casal escolhe os produtos, informa os dados e paga um Pix.
// O pedido fica em pedidos/{uid do visitante}. Quem libera o acesso é o administrador, no painel, depois de
// conferir no banco que o Pix caiu. A página acompanha o pedido em tempo real e mostra o acesso quando for aprovado.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js';
import { getAuth, signInAnonymously, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';
import { getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, onSnapshot, serverTimestamp } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js';
import { firebaseConfig } from './lib/firebase.js';
import { PRODUCTS, PRODUCT_KEYS, modelsFor, modelName, money, esc, productLink } from './lib/catalog.js';
import { pixPayload, qrSvg } from './lib/pix.js';

// WhatsApp de atendimento (só números, com DDD). Com ele preenchido, "Já paguei" também abre uma conversa com você.
const SUPPORT_WHATSAPP = '';
const TERMS_VERSION = '2026-12-01';

// Instância separada do Firebase: o visitante anônimo da loja nunca mistura com o login de um cliente neste navegador.
const shopApp = initializeApp(firebaseConfig, 'loja');
const auth = getAuth(shopApp);
const db = getFirestore(shopApp);

const $ = (s, root = document) => root.querySelector(s);
const DESCRIPTIONS = {
  convite: 'Convite do chá de panela para enviar por link, com confirmação de presença.',
  lista: 'Lista de presentes do chá: o convidado escolhe e a lista se atualiza sozinha.',
  ebook: 'Brincadeiras, checklists e cartelas personalizadas para imprimir.',
  site: 'Página do casamento com contagem regressiva, local e confirmação de presença.',
  organizador: 'Convidados, financeiro, fornecedores, cronograma e checklist do casamento.',
};
// Demonstração de cada produto com o casal de exemplo (nada é gravado): páginas públicas com ?c=demo,
// organizador com ?demo=1 e ebook gerado em PDF na hora.
const DEMO_URL = { convite: m => `convite.html?c=demo&m=${m}`, lista: m => `lista.html?c=demo&m=${m}`, site: m => `site.html?c=demo&m=${m}`, organizador: m => `index.html?demo=1&m=${m}` };

let shop = { prices: {}, available: null, pixKey: '', pixName: '', pixCity: '' };
// Produtos à venda (o administrador liga e desliga em Configurações). Sem configuração, todos.
const forSale = () => PRODUCT_KEYS.filter(k => !Array.isArray(shop.available) || shop.available.includes(k));
let cart = {}; // { produto: modelo }
let form = { couple: '', phone: '', email: '', cha: {}, casamento: {} };
let uid = null, stopOrder = null, shownStatus = '';

let toastTimer;
function notify(message) { const t = $('#toast'); t.textContent = message; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2800); }
async function copy(text, message = 'Copiado.') { try { await navigator.clipboard.writeText(text); notify(message); } catch { prompt('Copie o texto abaixo:', text); } }
const priceOf = key => { const p = Number(shop.prices?.[key]); return Number.isFinite(p) && p >= 1 && p <= 2000 ? p : PRODUCTS[key].price; };
const totalOf = products => Object.keys(products).reduce((n, k) => n + Math.round(priceOf(k) * 100), 0) / 100;
const supportUrl = text => (SUPPORT_WHATSAPP ? `https://wa.me/55${SUPPORT_WHATSAPP.replace(/\D/g, '').replace(/^55/, '')}?text=${encodeURIComponent(text)}` : '');
const orderRef = () => doc(db, 'pedidos', uid);
const txidOf = id => `EN${id.replace(/[^A-Za-z0-9]/g, '')}`.slice(0, 25).toUpperCase();
const shortCode = id => id.slice(0, 6).toUpperCase();

// Aviso no celular da loja (app ntfy), se o tópico estiver configurado no painel. Vai só valor e produto,
// sem nome nem contato do cliente. Não atrapalha a compra se falhar.
function phoneAlert(title, message) {
  const topic = shop.ntfyTopic;
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(topic || '')) return;
  fetch('https://ntfy.sh/', { method: 'POST', body: JSON.stringify({ topic, title, message, tags: ['bell'], priority: 4, click: new URL('admin.html', location.href).href }) }).catch(() => {});
}
const productList = products => Object.keys(products || {}).filter(k => PRODUCTS[k]).map(k => PRODUCTS[k].short).join(', ');

function setStep(n) {
  document.querySelectorAll('[data-step-dot]').forEach(li => { const s = Number(li.dataset.stepDot); li.classList.toggle('is-on', s === n); li.classList.toggle('is-done', s < n); });
}
function errorText(e) {
  if (String(e?.code).includes('permission-denied')) return 'Confira os dados e tente de novo.';
  if (String(e?.code).includes('admin-restricted-operation') || String(e?.code).includes('operation-not-allowed')) return 'A loja ainda não foi ativada. Tente mais tarde.';
  if (String(e?.code).includes('too-many-requests')) return 'Muitas tentativas seguidas. Aguarde alguns minutos.';
  return 'Não foi possível concluir agora. Confira sua internet e tente de novo.';
}

/* ---------- 1. Produtos ---------- */
function renderProducts() {
  setStep(1);
  Object.keys(cart).forEach(k => { if (!forSale().includes(k)) delete cart[k]; });
  if (!shop.pixKey || !forSale().length) {
    $('#shop-content').innerHTML = '<section class="card shop-message"><h1>Loja em preparação</h1><p>As vendas pelo site ainda não começaram. Volte em breve ♡</p></section>';
    return;
  }
  $('#shop-content').innerHTML = `
    <section class="shop-head"><p class="eyebrow">LOJA ENTRE NÓS</p><h1>Escolha o que vocês querem.</h1><p>Selecione os produtos e o modelo de cada um. Depois é só pagar o Pix: assim que o pagamento for confirmado, o acesso aparece nesta página.</p></section>
    <div class="shop-products">${forSale().map(key => {
      const on = Boolean(cart[key]), models = modelsFor(key);
      return `<article class="card shop-product ${on ? 'is-on' : ''}" data-product="${key}">
        <label class="shop-product-main"><input type="checkbox" ${on ? 'checked' : ''} aria-label="${esc(PRODUCTS[key].name)}">
          <span><strong>${esc(PRODUCTS[key].name)}</strong><small>${PRODUCTS[key].event === 'cha' ? 'Chá de panela' : 'Casamento'}</small><em>${esc(DESCRIPTIONS[key])}</em></span>
          <b class="shop-price">${money(priceOf(key))}</b></label>
        <div class="shop-product-foot">
          <button type="button" class="shop-demo-link" data-demo="${key}"><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/></svg>Ver demonstração</button>
          <div class="shop-model"><label for="m-${key}">Modelo</label><select id="m-${key}">${Object.entries(models).map(([n, m]) => `<option value="${n}" ${Number(cart[key] || 1) === Number(n) ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></div>
        </div>
      </article>`;
    }).join('')}</div>
    <div class="shop-bar"><div><span>Total</span><strong id="shop-total">${money(totalOf(cart))}</strong></div><button class="button button-primary" id="to-data" ${Object.keys(cart).length ? '' : 'disabled'}>Continuar</button></div>`;
  const content = $('#shop-content');
  content.querySelector('.shop-products').addEventListener('change', () => {
    content.querySelectorAll('[data-product]').forEach(card => {
      const key = card.dataset.product, on = card.querySelector('input').checked, model = Number(card.querySelector('select').value);
      card.classList.toggle('is-on', on);
      if (on) cart[key] = model; else delete cart[key];
    });
    $('#shop-total').textContent = money(totalOf(cart));
    $('#to-data').disabled = !Object.keys(cart).length;
  });
  $('#to-data').addEventListener('click', () => { if (Object.keys(cart).length) { renderData(); window.scrollTo({ top: 0, behavior: 'smooth' }); } });
  content.querySelectorAll('[data-demo]').forEach(b => b.addEventListener('click', () => openDemo(b.dataset.demo, cart[b.dataset.demo] || 1)));
}

/* ---------- Demonstração dos produtos ---------- */
let jspdfLoading = null;
const loadJsPdf = () => (window.jspdf ? Promise.resolve() : (jspdfLoading ||= new Promise((resolve, reject) => {
  const script = Object.assign(document.createElement('script'), { src: 'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js', onload: resolve, onerror: reject });
  document.head.append(script);
})));
function openDemo(key, model = 1) {
  const dialog = $('#demo-dialog'), models = Object.entries(modelsFor(key)), current = models.find(([n]) => Number(n) === Number(model))?.[1] || models[0][1];
  const wide = key === 'organizador', ebook = key === 'ebook';
  dialog.className = `shop-demo ${wide ? 'is-wide' : ''}`;
  dialog.innerHTML = `
    <div class="shop-demo-head"><div><p class="eyebrow">DEMONSTRAÇÃO</p><h2>${esc(PRODUCTS[key].name)}</h2></div><button type="button" class="shop-demo-close" data-close aria-label="Fechar">×</button></div>
    <div class="shop-demo-tabs" role="tablist">${models.map(([n, m]) => `<button type="button" role="tab" data-model="${n}" aria-selected="${Number(n) === Number(model)}">${esc(m.name)}</button>`).join('')}</div>
    <p class="shop-demo-desc">${esc(current.description || '')}. Casal de exemplo: nada do que você fizer aqui é salvo.</p>
    ${ebook
      ? `<div class="shop-demo-ebook"><div class="shop-demo-cover m${Number(model)}"><span>Chá de Panela</span><strong>Marina &amp; Rafael</strong><small>modelo ${esc(current.name)}</small></div>
          <div><p>O ebook vem pronto para imprimir: brincadeiras, checklists e cartelas com o nome do casal e a data do chá.</p><button type="button" class="button button-secondary" id="demo-pdf">Baixar exemplo em PDF</button><p class="field-hint" id="demo-pdf-status"></p></div></div>`
      : `<div class="shop-demo-stage"><iframe src="${esc(DEMO_URL[key](model))}" title="Demonstração: ${esc(PRODUCTS[key].name)}, modelo ${esc(current.name)}" loading="lazy"></iframe></div>`}
    <div class="shop-demo-actions">${ebook ? '' : `<a class="button button-quiet" href="${esc(DEMO_URL[key](model))}" target="_blank" rel="noopener">Abrir em tela cheia</a>`}<button type="button" class="button button-primary" data-choose>Quero este modelo</button></div>`;
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.querySelectorAll('[data-model]').forEach(b => b.addEventListener('click', () => openDemo(key, Number(b.dataset.model))));
  dialog.querySelector('[data-choose]').addEventListener('click', () => {
    cart[key] = Number(model);
    dialog.close();
    renderProducts();
    notify(`${PRODUCTS[key].short} · modelo ${current.name} escolhido.`);
  });
  $('#demo-pdf', dialog)?.addEventListener('click', async () => {
    const status = $('#demo-pdf-status', dialog);
    status.textContent = 'Gerando o PDF...';
    try {
      await loadJsPdf();
      const [{ generateEbook }, { demoSite }] = await Promise.all([import('./lib/ebook.js'), import('./lib/demo.js')]);
      generateEbook(demoSite(model), Number(model));
      status.textContent = 'Pronto! O exemplo foi baixado.';
    } catch (e) { console.error(e); status.textContent = 'Não foi possível gerar o exemplo agora.'; }
  });
}

/* ---------- 2. Dados ---------- */
function renderData() {
  setStep(2);
  const needs = event => Object.keys(cart).some(k => PRODUCTS[k].event === event);
  const eventBlock = (key, title) => needs(key) ? `<fieldset class="shop-event"><legend>${title} <small>opcional, dá para preencher depois</small></legend><div class="modal-fields">
      <div class="field"><label for="${key}-date">Data</label><input id="${key}-date" type="date" value="${esc(form[key].date || '')}"></div>
      <div class="field"><label for="${key}-time">Horário</label><input id="${key}-time" type="time" value="${esc(form[key].time || '')}"></div>
      <div class="field full"><label for="${key}-venue">Local</label><input id="${key}-venue" maxlength="100" value="${esc(form[key].venue || '')}" placeholder="Ex.: Sítio das Oliveiras"></div>
      <div class="field full"><label for="${key}-address">Endereço</label><input id="${key}-address" maxlength="160" value="${esc(form[key].address || '')}" placeholder="Rua, número, bairro, cidade"></div></div></fieldset>` : '';
  const total = totalOf(cart);
  $('#shop-content').innerHTML = `
    <section class="shop-head"><p class="eyebrow">SEUS DADOS</p><h1>Quase lá.</h1><p>Usamos estes dados só para criar o acesso de vocês e falar sobre o pedido.</p></section>
    <form class="card shop-form" id="data-form" novalidate>
      <div class="modal-fields">
        <div class="field full"><label for="couple">Nomes do casal</label><input id="couple" required maxlength="80" autocomplete="off" value="${esc(form.couple)}" placeholder="Ex.: Marina & Rafael"></div>
        <div class="field"><label for="phone">WhatsApp</label><input id="phone" type="tel" required inputmode="tel" autocomplete="tel" maxlength="20" value="${esc(form.phone)}" placeholder="(11) 99999-0000"></div>
        <div class="field"><label for="email">E-mail</label><input id="email" type="email" required autocomplete="email" maxlength="120" value="${esc(form.email)}" placeholder="voces@email.com"></div>
      </div>
      ${eventBlock('cha', 'Chá de panela')}${eventBlock('casamento', 'Casamento')}
      <div class="shop-hp" aria-hidden="true"><label for="website">Não preencha este campo</label><input id="website" tabindex="-1" autocomplete="off"></div>
      <div class="shop-summary"><p class="form-section">Resumo</p>${Object.keys(cart).map(k => `<div><span>${esc(PRODUCTS[k].name)} · ${esc(modelName(k, cart[k]))}</span><b>${money(priceOf(k))}</b></div>`).join('')}<div class="shop-summary-total"><span>Total</span><b>${money(total)}</b></div></div>
      <label class="shop-terms"><input type="checkbox" id="terms"> <span>Li e aceito os <a href="#termos" id="open-terms">termos de compra</a>.</span></label>
      <details class="shop-terms-text" id="termos"><summary>Termos de compra</summary>
        <ul>
          <li>Os produtos são digitais. Depois do Pix, conferimos o pagamento e liberamos o acesso (usuário e senha), que aparece nesta mesma página.</li>
          <li>A liberação é feita por uma pessoa, normalmente no mesmo dia. Pague exatamente o valor mostrado.</li>
          <li>Se houver estorno ou contestação do pagamento, o acesso e as páginas do casal são bloqueados.</li>
          <li>Os dados informados são usados só para criar o acesso, montar as páginas do casal e falar sobre o pedido. Não vendemos nem compartilhamos com terceiros.</li>
          <li>Desistiu em até 7 dias? Fale com a gente para pedir o reembolso.</li>
        </ul></details>
      <p class="auth-error" id="data-error" role="alert"></p>
      <div class="shop-actions"><button type="button" class="button button-quiet" id="back-products">Voltar</button><button type="submit" class="button button-primary" id="pay">Gerar Pix de ${money(total)}</button></div>
    </form>`;
  const keep = () => {
    form = { couple: $('#couple').value.trim(), phone: $('#phone').value.trim(), email: $('#email').value.trim().toLowerCase(), cha: {}, casamento: {} };
    ['cha', 'casamento'].forEach(k => { if (needs(k)) form[k] = { date: $(`#${k}-date`).value, time: $(`#${k}-time`).value, venue: $(`#${k}-venue`).value.trim(), address: $(`#${k}-address`).value.trim() }; });
  };
  $('#open-terms').addEventListener('click', e => { e.preventDefault(); $('#termos').open = true; $('#termos').scrollIntoView({ behavior: 'smooth', block: 'center' }); });
  $('#back-products').addEventListener('click', () => { keep(); renderProducts(); });
  $('#data-form').addEventListener('submit', async event => {
    event.preventDefault();
    keep();
    const error = $('#data-error'), button = $('#pay');
    error.textContent = '';
    const digits = form.phone.replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    if ($('#website').value) return (error.textContent = 'Não foi possível registrar o pedido.'); // campo que só robôs preenchem
    if (form.couple.length < 3 || /[<>{}\\/]/.test(form.couple)) return (error.textContent = 'Informe os nomes do casal.');
    if (!/^[1-9]{2}\d{8,9}$/.test(digits)) return (error.textContent = 'Informe o WhatsApp com DDD.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) return (error.textContent = 'Informe um e-mail válido.');
    if (!$('#terms').checked) return (error.textContent = 'Para continuar, aceite os termos de compra.');
    button.disabled = true; button.textContent = 'Gerando Pix...';
    try {
      if (!uid) uid = (await signInAnonymously(auth)).user.uid;
      const clip = (v, n) => String(v || '').slice(0, n);
      const event = e => ({ date: clip(e.date, 10), time: clip(e.time, 5), venue: clip(e.venue, 100), address: clip(e.address, 160) });
      await setDoc(orderRef(), {
        products: { ...cart }, couple: clip(form.couple, 80), phone: digits, email: clip(form.email, 120),
        ...(needs('cha') ? { cha: event(form.cha) } : {}), ...(needs('casamento') ? { casamento: event(form.casamento) } : {}),
        amount: totalOf(cart), txid: txidOf(uid), status: 'aguardando', createdAt: serverTimestamp(), termsVersion: TERMS_VERSION,
      });
      phoneAlert(`Novo pedido · ${money(totalOf(cart))}`, `${productList(cart)}. Pedido ${shortCode(uid)}: aguardando o Pix.`);
      watchOrder();
    } catch (e) {
      console.error(e);
      error.textContent = errorText(e);
      button.disabled = false; button.textContent = `Gerar Pix de ${money(totalOf(cart))}`;
    }
  });
}

/* ---------- 3. Pix e acompanhamento ---------- */
function watchOrder() {
  stopOrder?.();
  stopOrder = onSnapshot(orderRef(), snap => {
    if (!snap.exists()) { shownStatus = ''; return renderProducts(); }
    const order = snap.data();
    const key = `${order.status}:${order.access?.username || ''}`;
    if (key === shownStatus) return;
    shownStatus = key;
    if (order.status === 'pago' && order.access) renderPaid(order);
    else if (order.status === 'recusado') renderRefused(order);
    else renderPix(order);
  }, error => { console.error(error); notify('Conexão instável. Tentando de novo...'); });
}

function renderPix(order) {
  setStep(3);
  const code = pixPayload({ key: shop.pixKey, name: shop.pixName, city: shop.pixCity, amount: order.amount, txid: order.txid, description: `Pedido ${shortCode(uid)}` });
  const informed = order.status === 'informado';
  const message = `Olá! Paguei o Pix do pedido ${shortCode(uid)} (${order.couple}) no valor de ${money(order.amount)}.`;
  $('#shop-content').innerHTML = `
    <section class="shop-head"><p class="eyebrow">PAGAMENTO · PEDIDO ${esc(shortCode(uid))}</p><h1>${informed ? 'Estamos conferindo.' : 'Pague com Pix.'}</h1><p>${informed ? 'Recebemos seu aviso. Assim que o Pix for confirmado, o acesso aparece aqui nesta página. Pode fechar e voltar depois, neste mesmo aparelho.' : 'Abra o app do seu banco, escolha Pix e leia o QR Code ou use o copia e cola. Depois toque em “Já paguei”.'}</p></section>
    <section class="card shop-pix">
      <div class="shop-qr">${qrSvg(code)}</div>
      <div class="shop-pix-info">
        <p class="shop-amount">${money(order.amount)}</p>
        <p class="shop-wait"><span class="shop-spinner" aria-hidden="true"></span>${informed ? 'Pagamento informado · aguardando confirmação' : 'Aguardando pagamento'}</p>
        <label class="field"><span>Pix copia e cola</span><textarea class="pix-code" readonly rows="4">${esc(code)}</textarea></label>
        <button class="button button-secondary" id="copy-pix">Copiar código Pix</button>
        <p class="field-hint">Recebedor: <strong>${esc(shop.pixName)}</strong>. Antes de confirmar no banco, confira o nome e se o valor é ${money(order.amount)}.</p>
        ${informed ? '' : '<button class="button button-primary" id="paid">Já paguei</button>'}
        ${informed && supportUrl(message) ? `<a class="button button-secondary" target="_blank" rel="noopener" href="${esc(supportUrl(message))}">Avisar no WhatsApp</a>` : ''}
      </div>
    </section>
    ${informed ? '' : '<div class="shop-actions"><button class="button button-quiet" id="new-order">Cancelar este pedido</button></div>'}`;
  $('#copy-pix').addEventListener('click', () => copy(code, 'Código Pix copiado. Cole no app do banco.'));
  $('#paid')?.addEventListener('click', async () => {
    if (!confirm(`Você já pagou ${money(order.amount)} pelo Pix?`)) return;
    const support = supportUrl(message);
    const win = support ? window.open(support, '_blank', 'noopener') : null;
    try {
      await updateDoc(orderRef(), { status: 'informado', paidClaimAt: serverTimestamp() });
      phoneAlert(`Pagou? Confira o Pix de ${money(order.amount)}`, `Pedido ${shortCode(uid)} (${productList(order.products)}) avisou que pagou. Confira no banco e aprove no painel.`);
    }
    catch (e) { console.error(e); win?.close(); notify('Não foi possível avisar agora. Tente de novo.'); }
  });
  $('#new-order')?.addEventListener('click', async () => {
    if (!confirm('Cancelar este pedido? Se você já pagou, NÃO cancele: toque em “Já paguei”.')) return;
    try { await deleteDoc(orderRef()); } catch (e) { console.error(e); notify('Não foi possível cancelar agora.'); }
  });
}

function renderPaid(order) {
  document.querySelectorAll('[data-step-dot]').forEach(li => { li.classList.remove('is-on'); li.classList.add('is-done'); });
  const { username, password, slug } = order.access;
  const area = new URL('cliente.html', location.href).href;
  const links = Object.keys(order.products || {}).filter(k => PRODUCTS[k]?.page && k !== 'organizador').map(k => ({ name: PRODUCTS[k].short, url: productLink(k, slug) }));
  const message = [`Entre Nós ♡ ${order.couple}`, `Área do cliente: ${area}`, `Usuário: ${username}`, `Senha: ${password}`, ...(links.length ? ['', ...links.map(l => `${l.name}: ${l.url}`)] : [])].join('\n');
  $('#shop-content').innerHTML = `
    <section class="shop-head shop-done"><span class="shop-check" aria-hidden="true">✓</span><p class="eyebrow">PAGAMENTO CONFIRMADO</p><h1>Tudo liberado, ${esc(order.couple)}!</h1><p>Guarde o usuário e a senha abaixo. Eles também ficam nesta página, neste aparelho.</p></section>
    <section class="card shop-credentials">
      <div><span>Usuário</span><strong>${esc(username)}</strong><button class="copy-mini" data-copy="${esc(username)}">Copiar</button></div>
      <div><span>Senha</span><strong>${esc(password)}</strong><button class="copy-mini" data-copy="${esc(password)}">Copiar</button></div>
      ${links.map(l => `<div><span>${esc(l.name)}</span><a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.url)}</a></div>`).join('')}
    </section>
    <div class="shop-actions shop-actions-start">
      <a class="button button-primary" href="cliente.html">Entrar na minha área</a>
      <button class="button button-secondary" id="copy-all">Copiar tudo</button>
      <a class="button button-secondary" target="_blank" rel="noopener" href="https://wa.me/55${esc(order.phone)}?text=${encodeURIComponent(message)}">Enviar para meu WhatsApp</a>
      <button class="button button-quiet" id="another">Fazer outra compra</button>
    </div>`;
  $('#shop-content').querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', () => copy(b.dataset.copy)));
  $('#copy-all').addEventListener('click', () => copy(message, 'Dados de acesso copiados.'));
  $('#another').addEventListener('click', newVisitor);
}

function renderRefused(order) {
  const help = supportUrl(`Olá! Meu pedido ${shortCode(uid)} na Entre Nós não foi aprovado.`);
  $('#shop-content').innerHTML = `<section class="card shop-message"><h1>Pedido não aprovado</h1><p>${esc(order.refusedReason || 'Não encontramos o pagamento deste pedido.')} Se você pagou, fale com a gente com o comprovante.</p>
    <div class="shop-actions"><button class="button button-primary" id="restart">Fazer um novo pedido</button>${help ? `<a class="button button-secondary" target="_blank" rel="noopener" href="${esc(help)}">Falar no WhatsApp</a>` : ''}</div></section>`;
  $('#restart').addEventListener('click', async () => { try { await deleteDoc(orderRef()); } catch (e) { console.error(e); newVisitor(); } });
}

// Compra nova depois de uma aprovada: outro visitante anônimo (o pedido antigo, com o acesso, continua salvo).
async function newVisitor() {
  stopOrder?.(); stopOrder = null; shownStatus = ''; cart = {};
  await signOut(auth).catch(() => {});
  uid = null;
  renderProducts();
}

/* ---------- Início ---------- */
(async () => {
  const preselect = new URLSearchParams(location.search).get('produto');
  if (preselect && PRODUCTS[preselect]) cart[preselect] = 1;
  try { const snap = await getDoc(doc(db, 'public', 'loja')); if (snap.exists()) shop = { ...shop, ...snap.data() }; }
  catch (e) { console.warn('Configuração da loja indisponível.', e); }
  // Volta ao pedido aberto neste aparelho (o visitante anônimo fica salvo no navegador). Só na abertura da página.
  const user = await new Promise(resolve => { const stop = onAuthStateChanged(auth, u => { stop(); resolve(u); }); });
  if (user) {
    uid = user.uid;
    try { if ((await getDoc(orderRef())).exists()) return watchOrder(); } catch (e) { console.warn(e); }
  }
  renderProducts();
})();
