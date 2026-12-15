// Testes sem internet: node robo/teste.js
const assert = require('assert');
const { janelas, buscarRegistrada, descobrirNumero, montarCampi, listarPeriodo, atasSumidas, montarFila, corrigirPeloPncp, getJson } = require('./atualizar.js');
let respostas = [];
global.fetch = async () => {
  const r = respostas.shift();
  if (!r) throw new Error('chamada inesperada');
  return { ok: (r.status || 200) === 200, status: r.status || 200, json: async () => r.corpo };
};
const u = (codigoUnidade, quantidadeRegistrada, extra) => ({ codigoUnidade, tipoUnidade: 'P', fornecedor: '11111111000111 - X', quantidadeRegistrada, codigoPdm: '00526', ...extra });
const pag = (resultado) => ({ corpo: { resultado, paginasRestantes: 0 } });
const item = { chave: 'k', ger: '158467', ata: '1/2026', ataChave: '158467|1/2026', numeroItem: '00001', qtdTotal: 12, cnpj: '11111111000111', pdmCod: 526, compraPncp: '10729992000146-1-000063/2026' };

(async () => {
  // Normal: separa por câmpus, inclui órgão de fora no total, não dobra linha repetida, ignora excluída.
  respostas = [pag([u('158467', 4), u('158467', 4), u('151879', 3), u('158141', 5), u('158339', 9, { dataHoraExclusao: '2026-01-01' })])];
  const r = await buscarRegistrada('158467', '1/2026', '00001');
  assert.deepStrictEqual(r.unidades, { 158467: 4, 151879: 3 });
  assert.strictEqual(r.total, 12);

  // Erro: falha e formato estranho dão erro; vazio vira null. Nenhum vira zero.
  respostas = [{ status: 404 }];
  await assert.rejects(buscarRegistrada('158467', '1/2026', '00001'));
  respostas = [{ corpo: { message: 'x' } }];
  await assert.rejects(buscarRegistrada('158467', '1/2026', '00001'));
  respostas = [pag([])];
  assert.strictEqual(await buscarRegistrada('158467', '1/2026', '00001'), null);

  // Página: pendente é contado (não vira zero), soma que não fecha é marcada, Jaguarão entra na Reitoria.
  const por = (reg, it = item) => Object.fromEntries(montarCampi([it], reg, 'x').map((c) => [c.sigla, c]));
  assert.strictEqual(por({}).bage.pendentes, 1);
  assert.strictEqual(por({ k: r }).pelotas.itens[0].qtdRegistrada, 4);
  assert.strictEqual(por({ k: r }).bage.itens[0].qtdRegistrada, 3);
  assert.strictEqual(por({ k: r }).bage.itens[0].conferir, undefined);
  assert.strictEqual(por({ k: r }).sapucaia.itens.length, 0);
  const tres = por({ k: { unidades: { 158467: 700, 151879: 30, 151895: 150, 158759: 5, 158126: 10 }, total: 12 } }).todos.itens;
  assert.strictEqual(tres.length, 1); // um item, uma linha
  assert.deepStrictEqual(tres[0].cotas, [['pelotas', 700], ['visconde', 150], ['reitoria', 15], ['bage', 30]]);
  assert.strictEqual(tres[0].qtdRegistrada, 895); // a soma da linha é a das cotas mostradas
  assert.deepStrictEqual(por({ k: { unidades: { 158467: 9 }, total: 12 } }).todos.itens[0].cotas, [['pelotas', 9]]); // só Pelotas tem: aparece
  assert.strictEqual(por({ k: r }).bage.itens[0].cotas, undefined);
  assert.strictEqual(por({ k: r }, { ...item, qtdTotal: 99 }).bage.itens[0].conferir, true);
  assert.strictEqual(por({ k: r }, { ...item, qtdTotal: 99 }).lajeado.duvidaFora, 1); // sem quantidade, mas a soma não fecha: avisa
  assert.strictEqual(por({ k: r }).lajeado.duvidaFora, 0);
  const quando = (em) => montarCampi([item], { k: { ...r, em } }, '2026-12-15T12:00:00Z').find((c) => c.sigla === 'bage').itens[0].velho;
  assert.strictEqual(quando('2026-06-01'), '2026-06-01'); assert.strictEqual(quando('2026-12-10'), undefined);
  assert.strictEqual(por({ k: { unidades: { 158759: 7 }, total: 12 } }).reitoria.itens[0].qtdRegistrada, 7);

  // Estranho: item sem número só é aceito se houver um único candidato que confere.
  const sem = { ...item, numeroItem: null };
  const lista = { corpo: [{ numeroItem: 27, quantidade: 12, descricao: 'Microscópio' }, { numeroItem: 28, quantidade: 12 }, { numeroItem: 29, quantidade: 5 }] };
  respostas = [lista, pag([u('158467', 12)]), pag([])];
  assert.strictEqual((await descobrirNumero(sem, {}, new Set())).n, '00027');
  respostas = [lista, pag([u('158467', 12)]), pag([u('158467', 12)])];
  assert.strictEqual(await descobrirNumero(sem, {}, new Set()), null);

  // Queda brusca não grava; erro permanente é diferente de API fora do ar.
  const antes = { '151964|1/2026': { fim: '2027-05-01', itens: 10 }, '158467|1/2026': { fim: '2027-05-01', itens: 90 }, '158467|2/2026': { fim: '2027-05-01', itens: 5 }, '158467|3/2025': { fim: '2026-01-01', itens: 80 } };
  const tudo = { '151964|1/2026': 10, '158467|1/2026': 90, '158467|2/2026': 5 };
  assert.deepStrictEqual(atasSumidas(antes, tudo, new Set(), '2026-09-15'), []); // a vencida sai sem alarme
  assert.throws(() => atasSumidas(antes, { ...tudo, '151964|1/2026': 0 }, new Set(), '2026-09-15'), /Venâncio/); // pequena também conta
  assert.deepStrictEqual(atasSumidas(antes, { ...tudo, '151964|1/2026': 0 }, new Set(['151964|1/2026']), '2026-09-15'), []); // cancelada: normal
  assert.deepStrictEqual(atasSumidas(antes, { ...tudo, '158467|2/2026': 0 }, new Set(), '2026-09-15'), ['158467|2/2026']); // uma só: avisa
  assert.deepStrictEqual(atasSumidas({}, tudo, new Set(), '2026-09-15'), []);
  respostas = [{ status: 404 }];
  await assert.rejects(getJson('x'), (e) => e.permanente === true);
  respostas = [{ status: 500 }];
  await assert.rejects(getJson('x', 1), (e) => e.permanente === false);

  // Fila: 1/7 por noite, os mais antigos primeiro; em 7 noites passa por todos; novo entra antes; falha vai para o fim.
  const its = Array.from({ length: 70 }, (_, n) => ({ chave: 'i' + n, inicio: '2026-01-01' }));
  const reg = Object.fromEntries(its.map((i) => [i.chave, { em: '2026-12-15' }]));
  assert.strictEqual(montarFila(its, reg, new Set(), '2026-12-15').length, 0); // rodar 2x no dia não repete
  for (let d = 16; d <= 22; d++) {
    const f = montarFila(its, reg, new Set(), `2026-12-${d}`);
    assert.strictEqual(f.length, 10);
    for (const i of f) { assert.strictEqual(reg[i.chave].em, '2026-12-15'); reg[i.chave].em = `2026-12-${d}`; }
  }
  const fila = montarFila([...its, { chave: 'novo', inicio: '2026-12-20' }], reg, new Set(['i0']), '2026-12-23').map((i) => i.chave);
  assert.deepStrictEqual(montarFila(its, reg, new Set(['i9', 'i2']), '2026-12-23').slice(-2).map((i) => i.chave), ['i9', 'i2']); // na ordem em que falharam
  assert.strictEqual(fila[0], 'novo'); assert.strictEqual(fila.at(-1), 'i0'); assert.strictEqual(new Set(fila).size, fila.length);

  // PNCP: defeito de uma ata (404) não conta como PNCP fora do ar; conferência velha não vale como conferida.
  const hj = new Date('2026-12-15T00:00:00Z'), ata = () => ({ chave: 'a', numero: '1', fim: '2026-12-01', link: 'https://pncp.gov.br/app/atas/1/2026/1/1' });
  respostas = [{ status: 404 }];
  assert.deepStrictEqual(await corrigirPeloPncp(ata(), {}, hj), { conferida: false, fora: false });
  assert.deepStrictEqual(await corrigirPeloPncp({ ...ata(), link: null }, {}, hj), { conferida: false, fora: false });
  assert.deepStrictEqual(await corrigirPeloPncp(ata(), { a: { fim: '2026-12-01', em: '2026-11-01' } }, hj, true), { conferida: false, fora: true });
  assert.deepStrictEqual(await corrigirPeloPncp(ata(), { a: { fim: '2026-12-01', em: '2026-12-05' } }, hj, true), { conferida: true, fora: true });
  respostas = [{ corpo: { dataVigenciaFim: '2027-12-01', cancelado: true } }];
  const renovada = ata();
  assert.deepStrictEqual(await corrigirPeloPncp(renovada, {}, hj), { conferida: true, fora: false });
  assert.strictEqual(renovada.fim, '2027-12-01'); assert.strictEqual(renovada.cancelada, true);

  // Mais de uma página: descarta e divide o período, em vez de confiar na página 2.
  respostas = [{ corpo: { resultado: ['embaralhado'], paginasRestantes: 1 } }, pag(['a']), pag(['b'])];
  assert.deepStrictEqual(await listarPeriodo('x', '1', '2026-01-01', '2026-01-10'), ['a', 'b']);

  // Nenhuma janela passa de 365 dias e não há buraco entre elas.
  const j = janelas(new Date('2024-09-15T00:00:00Z'), new Date('2026-12-14T00:00:00Z'));
  assert.strictEqual(j[0][0], '2024-09-15'); assert.strictEqual(j.at(-1)[1], '2026-12-14');
  for (let i = 0; i < j.length; i++) {
    assert((Date.parse(j[i][1]) - Date.parse(j[i][0])) / 864e5 < 365);
    if (i) assert.strictEqual(Date.parse(j[i][0]) - Date.parse(j[i - 1][1]), 864e5);
  }
  console.log('todos os testes passaram');
})().catch((e) => { console.error(e); process.exit(1); });
