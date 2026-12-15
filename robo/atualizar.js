// Robô da consulta de atas dos câmpus do IFSul. Não usa IA nem senha: só dados abertos.
// Uso: node robo/atualizar.js [minutos]   (padrão 300; ao acabar o tempo, salva e continua na próxima)
//
// Gera dados/<campus>.json (1 por câmpus) + dados/campi.json. Guarda em cache/ o que já buscou.
// SEM SALDO por enquanto: mostra só a quantidade registrada. O endpoint 4 (empenhado) devolve vazio
// e o saldo do endpoint 3 vem desatualizado (conferido em 14/12/2026), então nenhum dos dois é usado.
// Regra de ouro: consulta que falhou nunca vira zero. O item fica "pendente" e tenta de novo depois.

const fs = require('fs');
const path = require('path');

const GERENCIADORAS = { '158467': 'Pelotas', '158126': 'Reitoria', '158339': 'Sapucaia do Sul', '151964': 'Venâncio Aires' };
const CAMPI = [
  { sigla: 'pelotas', nome: 'Câmpus Pelotas', uasg: ['158467'] },
  { sigla: 'visconde', nome: 'Visconde da Graça (CaVG)', uasg: ['151895'] },
  { sigla: 'reitoria', nome: 'Reitoria (inclui Jaguarão e Novo Hamburgo)', uasg: ['158126', '158759', '157235'] },
  { sigla: 'sapucaia', nome: 'Sapucaia do Sul', uasg: ['158339'] },
  { sigla: 'charqueadas', nome: 'Charqueadas', uasg: ['158340'] },
  { sigla: 'passofundo', nome: 'Passo Fundo', uasg: ['158338'] },
  { sigla: 'camaqua', nome: 'Camaquã', uasg: ['151878'] },
  { sigla: 'bage', nome: 'Bagé', uasg: ['151879'] },
  { sigla: 'venancio', nome: 'Venâncio Aires', uasg: ['151964'] },
  { sigla: 'livramento', nome: 'Santana do Livramento', uasg: ['154773'] },
  { sigla: 'gravatai', nome: 'Gravataí', uasg: ['155143'] },
  { sigla: 'lajeado', nome: 'Lajeado', uasg: ['155144'] },
  { sigla: 'sapiranga', nome: 'Sapiranga', uasg: ['155146'] },
];
// Pesquisa em todos de uma vez: cada item aparece uma vez só, com a cota de cada câmpus em `cotas`.
const TODOS = { sigla: 'todos', nome: 'Todos os câmpus', uasg: CAMPI.flatMap((c) => c.uasg) };
const UASGS = new Set(TODOS.uasg);
const DIAS_VENCIDA_OK = 90;       // mostra vencidas há até 90 dias, como o site de Pelotas
const DIAS_RECONFERIR = 7;        // registrada pode mudar (remanejamento): reconfere 1/7 dos itens por noite
const DIAS_VELHO = 14;           // não reconferido há mais que isto: a página avisa
const QUEDA_MAXIMA = 0.3;        // itens de uma gerenciadora caíram mais que isto de uma rodada para outra: não grava
const PAUSA_MS = 300;
const COMPRAS = 'https://dadosabertos.compras.gov.br/modulo-arp/';
const PNCP = 'https://pncp.gov.br/api/pncp/v1/orgaos/';

const DIA = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const somaDias = (d, n) => new Date(d.getTime() + n * DIA);
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// A API só aceita janelas de até 365 dias.
function janelas(inicio, fim) {
  const out = [];
  for (let a = inicio; a <= fim;) {
    const b = somaDias(a, 364) < fim ? somaDias(a, 364) : fim;
    out.push([iso(a), iso(b)]);
    a = somaDias(b, 1);
  }
  return out;
}

async function getJson(url, tentativas = 5, prazoMs = 240000) {
  let erro = '', permanente = false;
  for (let t = 1; t <= tentativas; t++) {
    await espera(PAUSA_MS);
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(prazoMs), headers: { accept: 'application/json' } });
      if (r.status === 204) return { resultado: [] };
      if (r.ok) return await r.json();
      erro = `HTTP ${r.status}`;
      if (r.status === 400 || r.status === 404) { permanente = true; break; } // repetir não adianta
    } catch (e) { erro = e.message; }
    if (t < tentativas) await espera(3000 * t);
  }
  throw Object.assign(new Error(`${erro} em ${url}`), { permanente });
}

// Lê todas as páginas; resposta fora do formato é falha, nunca "lista vazia".
async function listar(endpoint, params) {
  const out = [];
  for (let pagina = 1; ; pagina++) {
    const j = await getJson(`${COMPRAS}${endpoint}?${new URLSearchParams({ ...params, pagina, tamanhoPagina: 500 })}`);
    if (!Array.isArray(j.resultado)) throw new Error(`resposta inesperada em ${endpoint}`);
    out.push(...j.resultado);
    if (!(j.paginasRestantes > 0)) return out;
  }
}

// A API embaralha a ordem entre páginas: repete linhas e engole outras, sem avisar (15/12/2026: 12
// atas de Pelotas sumiram assim). Por isso divide o período até caber tudo em uma página só.
async function listarPeriodo(endpoint, ger, min, max) {
  const p = { codigoUnidadeGerenciadora: ger, dataVigenciaInicialMin: min, dataVigenciaInicialMax: max, pagina: 1, tamanhoPagina: 500 };
  const j = await getJson(`${COMPRAS}${endpoint}?${new URLSearchParams(p)}`);
  if (!Array.isArray(j.resultado)) throw new Error(`resposta inesperada em ${endpoint}`);
  if (!(j.paginasRestantes > 0)) return j.resultado;
  if (min === max) throw new Error(`mais de 500 linhas num dia só (${min}) em ${endpoint}`);
  const a = new Date(min), meio = somaDias(a, Math.floor((new Date(max) - a) / DIA / 2));
  return [...(await listarPeriodo(endpoint, ger, min, iso(meio))), ...(await listarPeriodo(endpoint, ger, iso(somaDias(meio, 1)), max))];
}

// ─── Vigência pelo PNCP: a API de compras às vezes não mostra renovação nem cancelamento ───────
// Devolve { conferida: há conferência de até 14 dias, fora: o PNCP não respondeu agora }.
// Erro permanente (404, ata sem link) é defeito daquela ata, não PNCP fora do ar.
async function corrigirPeloPncp(ata, cache, hoje, soGuardado) {
  let fora = false;
  const guardado = cache[ata.chave];
  if (!guardado || (hoje - new Date(guardado.em)) / DIA >= DIAS_RECONFERIR) {
    const m = String(ata.link).match(/atas\/(\d+)\/(\d+)\/(\d+)\/(\d+)/);
    try {
      if (!m || soGuardado) throw Object.assign(new Error(m ? 'PNCP fora do ar' : 'ata sem link do PNCP'), { permanente: !m });
      const j = await getJson(`${PNCP}${m[1]}/compras/${m[2]}/${m[3]}/atas/${m[4]}`, 2, 30000);
      if (!j.dataVigenciaFim) throw new Error('PNCP sem dataVigenciaFim');
      cache[ata.chave] = { fim: j.dataVigenciaFim.slice(0, 10), cancelada: j.cancelado === true, em: iso(hoje) };
    } catch (e) {
      if (!soGuardado) console.warn(`  PNCP falhou na ata ${ata.numero}: ${e.message}`);
      fora = !e.permanente;
      if (!guardado) return { conferida: false, fora };
    }
  }
  const c = cache[ata.chave];
  // As duas fontes podem atrasar, mas prorrogação só aumenta o prazo: vale a data maior.
  if (c.fim > ata.fim) ata.fim = c.fim;
  if (c.cancelada) ata.cancelada = true;
  return { conferida: (hoje - new Date(c.em)) / DIA <= DIAS_VELHO, fora };
}

// ─── Quantidade registrada por câmpus (endpoint 3: 1 chamada traz todas as unidades) ────────────
async function buscarRegistrada(uasgGer, ata, numeroItem) {
  const linhas = (await listar('3_consultarUnidadesItem', { numeroAta: ata, unidadeGerenciadora: uasgGer, numeroItem }))
    .filter((u) => !u.dataHoraExclusao);
  if (!linhas.length) return null;
  const vistas = new Set(); // a API repete linhas idênticas: somar sem isto dobraria a quantidade
  const unidades = {};
  let total = 0;
  for (const u of linhas) {
    const k = [u.codigoUnidade, u.tipoUnidade, u.fornecedor, u.quantidadeRegistrada].join('|');
    if (vistas.has(k)) continue;
    vistas.add(k);
    const q = Number(u.quantidadeRegistrada);
    if (!Number.isFinite(q)) throw new Error('quantidade inválida');
    total += q;
    const cod = String(u.codigoUnidade).trim();
    if (UASGS.has(cod)) unidades[cod] = (unidades[cod] || 0) + q;
  }
  return { unidades, total, pdm: Number(linhas[0].codigoPdm), cnpj: String(linhas[0].fornecedor || '').slice(0, 14) };
}

// Alguns itens vêm da API sem número. O PNCP tem a lista numerada da compra: testa os números de
// mesma quantidade e só aceita se fornecedor, PDM e quantidade total baterem no endpoint 3.
async function descobrirNumero(it, itensPncp, usados) {
  const m = String(it.compraPncp).match(/^(\d+)-1-(\d+)\/(\d+)$/);
  if (!m) return null;
  const k = it.compraPncp;
  if (!itensPncp[k]) {
    const lista = [];
    for (let p = 1; ; p++) {
      const j = await getJson(`${PNCP}${m[1]}/compras/${m[3]}/${Number(m[2])}/itens?pagina=${p}&tamanhoPagina=100`, 3);
      if (!Array.isArray(j)) throw new Error('PNCP: lista de itens inesperada');
      lista.push(...j);
      if (j.length < 100) break;
    }
    itensPncp[k] = lista;
  }
  const achados = [];
  for (const p of itensPncp[k].filter((x) => Number(x.quantidade) === it.qtdTotal)) {
    const n = String(p.numeroItem).padStart(5, '0');
    if (usados.has(`${it.ataChave}|${n}`)) continue;
    const r = await buscarRegistrada(it.ger, it.ata, n);
    if (r && r.cnpj === it.cnpj && r.pdm === it.pdmCod && r.total === it.qtdTotal) achados.push({ n, r, descricao: p.descricao });
  }
  return achados.length === 1 ? achados[0] : null; // mais de um possível = dúvida = pendente
}

// ─── Arquivos ───────────────────────────────────────────────────────────────────────────────────
function ler(arq, padrao) {
  if (!fs.existsSync(arq)) return padrao;
  return JSON.parse(fs.readFileSync(arq, 'utf8')); // arquivo corrompido: para tudo, não recomeça em silêncio
}
function gravar(arq, obj, espaco) {
  fs.mkdirSync(path.dirname(arq), { recursive: true });
  fs.writeFileSync(arq + '.tmp', JSON.stringify(obj, null, espaco));
  fs.renameSync(arq + '.tmp', arq);
}

// Compara com a rodada anterior, por gerenciadora: ata que ainda deveria valer e sumiu sem ter sido
// cancelada é sinal de API falhando. Muitas: para tudo. Poucas: devolve a lista, e a página avisa.
function atasSumidas(antes, porAta, canceladas, corte) {
  const sumidas = [];
  for (const ger of Object.keys(GERENCIADORAS)) {
    const esperadas = Object.entries(antes).filter(([k, a]) => k.startsWith(ger + '|') && a.fim >= corte && !canceladas.has(k));
    const total = esperadas.reduce((s, [, a]) => s + a.itens, 0);
    const agora = esperadas.reduce((s, [k, a]) => s + Math.min(porAta[k] || 0, a.itens), 0);
    if (agora < total * (1 - QUEDA_MAXIMA)) {
      throw new Error(`${GERENCIADORAS[ger]}: itens de atas que ainda valem caíram de ${total} para ${agora}. Nada foi gravado. Se for verdade, rode com --aceitar-queda`);
    }
    sumidas.push(...esperadas.filter(([k]) => !porAta[k]).map(([k]) => k));
  }
  return sumidas;
}

// O que buscar nesta rodada: os novos, a parte da noite (os mais antigos do cache, para a carga não
// cair toda no mesmo dia) e, no fim, quem falhou na rodada anterior, para não travar os outros.
function montarFila(itens, registrada, falhou, hoje) {
  const em = (i) => registrada[i.chave]?.em;
  const bons = itens.filter((i) => !falhou.has(i.chave));
  return [
    ...bons.filter((i) => !em(i)).sort((a, b) => b.inicio.localeCompare(a.inicio)),
    ...bons.filter((i) => em(i) && em(i) < hoje).sort((a, b) => em(a).localeCompare(em(b))).slice(0, Math.ceil(itens.length / DIAS_RECONFERIR)),
    ...[...falhou].map((k) => itens.find((i) => i.chave === k)).filter((i) => i && !(em(i) >= hoje)),
  ];
}

// Monta os arquivos da página a partir do cache. Não faz nenhuma consulta.
function montarCampi(itens, registrada, geradoEm, avisos = {}) {
  const velho = (r) => (new Date(geradoEm) - new Date(r.em)) / DIA > DIAS_VELHO;
  const soma = (c, r) => c.uasg.reduce((s, u) => s + (r.unidades[u] || 0), 0);
  return [TODOS, ...CAMPI].map((c) => {
    const lista = [];
    let pendentes = 0, duvidaFora = 0; // duvidaFora: a soma da ata não fecha e pode faltar a parte deste câmpus
    for (const it of itens) {
      const r = registrada[it.chave];
      if (!r) { pendentes++; continue; }
      const conferir = r.total !== it.qtdTotal; // soma das unidades ≠ total do item na ata
      const qtd = soma(c, r);
      if (!(qtd > 0)) { if (conferir) duvidaFora++; continue; }
      lista.push({
        numeroItem: it.numeroItem || r.numeroItem, codItem: it.codItem, descricao: it.descricao || r.descricao || it.pdm, pdm: it.pdm, tipo: it.tipo,
        ata: it.ata, gerenciadora: GERENCIADORAS[it.ger], linkPncp: it.link, compra: it.compra,
        vigenciaInicio: it.inicio, vigenciaFim: it.fim, fornecedor: it.fornecedor, cnpj: it.cnpj,
        valorUnitario: it.valorUnitario, qtdRegistrada: qtd, ...(c === TODOS && { cotas: CAMPI.map((x) => [x.sigla, soma(x, r)]).filter(([, q]) => q > 0) }), ...(conferir && { conferir }), ...(velho(r) && { velho: r.em }),
      });
    }
    return { sigla: c.sigla, nome: c.nome, uasg: c.uasg, geradoEm, pendentes, duvidaFora, ...avisos, itens: lista };
  });
}

async function main() {
  const raiz = path.join(__dirname, '..');
  const arqReg = path.join(raiz, 'cache', 'registrada.json');
  const arqPncp = path.join(raiz, 'cache', 'pncp.json');
  const arqResumo = path.join(raiz, 'cache', 'resumo.json');
  const limite = Date.now() + (Number(process.argv[2]) || 300) * 60000;
  const registrada = ler(arqReg, {});
  const pncp = ler(arqPncp, {});

  const hoje = new Date(new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }) + 'T00:00:00Z');
  const inicio = new Date(hoje); inicio.setUTCFullYear(inicio.getUTCFullYear() - 2);
  const periodos = janelas(somaDias(inicio, -DIAS_VENCIDA_OK), hoje);
  const corte = iso(somaDias(hoje, -DIAS_VENCIDA_OK));

  // 1) Atas e itens das 4 gerenciadoras. Se uma falhar, para aqui: os arquivos de ontem continuam no ar.
  const atas = new Map(), canceladas = new Set();
  const brutos = [];
  for (const ger of Object.keys(GERENCIADORAS)) {
    let n = 0;
    const antes = brutos.length;
    for (const [min, max] of periodos) {
      for (const a of await listarPeriodo('1_consultarARP', ger, min, max)) {
        const chave = `${ger}|${a.numeroAtaRegistroPreco}`;
        if (a.ataExcluido || /cancel/i.test(a.statusAta || '')) { canceladas.add(chave); continue; }
        if (!a.dataVigenciaFinal) continue;
        atas.set(chave, {
          chave, ger, numero: a.numeroAtaRegistroPreco, inicio: a.dataVigenciaInicial, fim: a.dataVigenciaFinal,
          link: a.linkAtaPNCP, compra: `${a.numeroCompra}/${a.anoCompra}`, itens: Number(a.quantidadeItens) || 0,
        });
        n++;
      }
      brutos.push(...(await listarPeriodo('2_consultarARPItem', ger, min, max)));
    }
    if (!n || brutos.length === antes) throw new Error(`nenhuma ata ou nenhum item de ${GERENCIADORAS[ger]}: a API deve estar com problema`);
    console.log(`${GERENCIADORAS[ger]}: ${n} atas no período`);
  }

  // 2) Renovadas e canceladas: confere todas no PNCP (o cache limita a 1 consulta por semana).
  let semPncp = 0, pncpFora = 0;
  for (const a of atas.values()) {
    // 5 falhas seguidas = PNCP fora do ar: usa só o que está guardado, sem gastar a rodada esperando.
    const r = await corrigirPeloPncp(a, pncp, hoje, pncpFora >= 5);
    if (pncpFora < 5) pncpFora = r.fora ? pncpFora + 1 : 0;
    if (!r.conferida) semPncp++;
    if (a.cancelada) canceladas.add(a.chave);
  }
  gravar(arqPncp, pncp);
  const ativas = [...atas.values()].filter((a) => !a.cancelada && a.fim >= corte);
  console.log(`Entram ${ativas.length} atas (${semPncp} sem conferência no PNCP)`);

  // 3) Itens das atas que entram
  const porChave = new Map();
  for (const b of brutos) {
    const ataChave = `${b.codigoUnidadeGerenciadora}|${b.numeroAtaRegistroPreco}`;
    const a = atas.get(ataChave);
    if (!a || a.cancelada || a.fim < corte || b.itemExcluido) continue;
    const id = b.numeroItem || `?${b.codigoItem}-${b.niFornecedor}-${b.quantidadeHomologadaItem}-${b.valorUnitario}`;
    const chave = `${ataChave}|${id}`;
    if (porChave.has(chave)) { porChave.get(chave).repetido = true; continue; }
    porChave.set(chave, {
      chave, ataChave, ger: a.ger, ata: a.numero, inicio: a.inicio, fim: a.fim, link: a.link, compra: a.compra,
      numeroItem: b.numeroItem, codItem: String(b.codigoItem ?? ''), descricao: b.descricaoItem, pdm: b.nomePdm || '', pdmCod: Number(b.codigoPdm),
      tipo: b.tipoItem || '', fornecedor: b.nomeRazaoSocialFornecedor || '', cnpj: b.niFornecedor || '',
      valorUnitario: Number(b.valorUnitario) || null, qtdTotal: Number(b.quantidadeHomologadaItem), compraPncp: b.numeroControlePncpCompra,
    });
  }
  const itens = [...porChave.values()];
  const porAta = {};
  for (const it of itens) porAta[it.ataChave] = (porAta[it.ataChave] || 0) + 1;
  const resumo = ler(arqResumo, {});
  const sumidas = process.argv.includes('--aceitar-queda') ? [] : atasSumidas(resumo.atas || {}, porAta, canceladas, corte);
  const atasSemItem = ativas.filter((a) => a.itens > 0 && !porAta[a.chave]);
  const nomeAta = (k) => `${k.split('|')[1]} (${GERENCIADORAS[k.split('|')[0]]})`;
  const menos = ativas.filter((a) => porAta[a.chave] && porAta[a.chave] < a.itens);
  console.log(`${itens.length} itens; ${itens.filter((i) => !i.numeroItem).length} sem número; ${itens.filter((i) => i.repetido).length} repetidos; ${atasSemItem.length} atas sem nenhum item na API`);
  if (atasSemItem.length) console.log('  sem item: ' + atasSemItem.map((a) => a.chave).join(' '));
  if (menos.length) console.log('  menos itens que o anunciado: ' + menos.map((a) => `${a.chave} (${porAta[a.chave]} de ${a.itens})`).join(' '));

  // 4) Registrada: primeiro o que nunca foi buscado (atas mais novas antes), depois o mais antigo do cache.
  const falhou = new Set(resumo.falhas || []);
  const fila = montarFila(itens, registrada, falhou, iso(hoje));
  // Quem falha de novo vai para o fim da lista: senão 15 itens ruins travariam os de trás toda noite.
  const anotarFalha = (k) => { falhou.delete(k); falhou.add(k); };
  console.log(`Fila: ${fila.length} itens`);
  const usados = new Set(itens.filter((i) => i.numeroItem).map((i) => `${i.ataChave}|${i.numeroItem}`));
  const itensPncp = {};
  let feitos = 0, falhas = 0, seguidas = 0;
  for (const it of fila) {
    if (Date.now() > limite) { console.log('Tempo esgotado: continua na próxima rodada.'); break; }
    if (seguidas >= 15) { console.log('15 falhas seguidas: API fora do ar. Continua na próxima rodada.'); break; }
    try {
      const conhecido = it.numeroItem || registrada[it.chave]?.numeroItem;
      let r = null;
      if (conhecido) {
        r = await buscarRegistrada(it.ger, it.ata, conhecido);
      } else {
        const d = await descobrirNumero(it, itensPncp, usados);
        if (d) { usados.add(`${it.ataChave}|${d.n}`); r = { ...d.r, numeroItem: d.n, descricao: d.descricao }; }
      }
      seguidas = 0;
      if (r) {
        falhou.delete(it.chave);
        const antes = registrada[it.chave];
        registrada[it.chave] = {
          unidades: r.unidades, total: r.total, em: iso(hoje),
          ...((r.numeroItem || antes?.numeroItem) && { numeroItem: r.numeroItem || antes.numeroItem, descricao: r.descricao || antes.descricao }),
        };
        feitos++;
      } else { falhas++; anotarFalha(it.chave); console.warn(`  sem dados: ${it.chave}`); }
    } catch (e) { falhas++; anotarFalha(it.chave); if (!e.permanente) seguidas++; console.warn(`  falhou: ${it.chave} — ${e.message}`); }
    if ((feitos + falhas) % 50 === 0) { gravar(arqReg, registrada); console.log(`  ${feitos + falhas}/${fila.length} (${falhas} sem resposta)`); }
  }
  // Tira do cache o que saiu das atas há mais de 30 dias, para o arquivo não crescer para sempre.
  for (const k of Object.keys(registrada)) if (!porChave.has(k) && (hoje - new Date(registrada[k].em)) / DIA > 30) delete registrada[k];
  gravar(arqReg, registrada);
  // Ata que sumiu continua na lista: some do aviso só quando voltar, vencer ou for cancelada.
  const guardar = Object.fromEntries(sumidas.map((k) => [k, resumo.atas[k]]));
  for (const a of ativas) if (porAta[a.chave]) guardar[a.chave] = { fim: a.fim, itens: porAta[a.chave] };
  gravar(arqResumo, { atas: guardar, falhas: [...falhou].filter((k) => porChave.has(k)) });

  // 5) Arquivos da página
  const campi = montarCampi(itens, registrada, new Date().toISOString(), {
    semPncp, atasIncompletas: [...new Set([...sumidas, ...[...atasSemItem, ...menos].map((a) => a.chave)])].map(nomeAta),
  });
  for (const c of campi) {
    gravar(path.join(raiz, 'dados', `${c.sigla}.json`), c);
    console.log(`${c.nome.padEnd(46)} ${String(c.itens.length).padStart(5)} itens, ${c.itens.filter((i) => i.conferir).length} a conferir, ${c.duvidaFora} em dúvida fora da lista`);
  }
  gravar(path.join(raiz, 'dados', 'campi.json'), campi.map(({ sigla, nome, itens: l }) => ({ sigla, nome, itens: l.length })), 1);
  console.log(`Pendentes (sem resposta da API): ${campi[0].pendentes} de ${itens.length}`);
}

module.exports = { janelas, buscarRegistrada, descobrirNumero, montarCampi, listarPeriodo, atasSumidas, montarFila, corrigirPeloPncp, getJson };
if (require.main === module) main().catch((e) => { console.error('ERRO:', e.message); process.exit(1); });
