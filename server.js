const express = require('express');
const axios = require('axios');
const sharp = require('sharp');
const db = require('./supabase');
const app = express();
app.use(express.json());
app.use(express.static('public'));

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const EVOLUTION_API_URL = process.env.EVOLUTION_API_URL;
const PORT = process.env.PORT || 3000;
const NUMEROS_IGNORAR = [
  '5562982797221',
  '5562998079861',
  '5562981604381',
  '5562981764258',
  '5562993598081',
  '5562981958856',
  '5562999609263',
  '556299609263',
  '5562991199066',
  '5562984463157',
  '5562996092636',
  '5562984271335', // Dr. Wilder — retirado da lista de números de teste
  '5562992969719',
];

// Normaliza telefone para comparação: remove tudo que não é dígito e tira o "9" extra
// do celular (Brasil) quando presente, para números baterem independente do formato
// que a Z-API mandar (com ou sem esse dígito).
function normalizarTelefone(num) {
  const digitos = String(num || '').replace(/\D/g, '');
  let semPais = digitos.startsWith('55') ? digitos.slice(2) : digitos;
  const ddd = semPais.slice(0, 2);
  let local = semPais.slice(2);
  if (local.length === 9 && local[0] === '9') local = local.slice(1);
  return ddd + local;
}
const NUMEROS_IGNORAR_NORMALIZADOS = NUMEROS_IGNORAR.map(normalizarTelefone);
function numeroEstaIgnorado(num) {
  return NUMEROS_IGNORAR_NORMALIZADOS.includes(normalizarTelefone(num));
}

const cacheHumano = {};

// MODO TESTE LABORATORIAL — orçamentos de exames só para esses números
const NUMEROS_TESTE_LAB = [
  '556284227156',
];
const MODO_TESTE = false; // quando true, bloqueia TUDO para não listados
const MODO_TESTE_LAB = false; // liberado para todos os clientes
async function emAtendimentoHumano(num) {
  const agora = Date.now();
  if (cacheHumano[num] && cacheHumano[num].expira > agora) return cacheHumano[num].valor;
  const { data } = await db.supabase.from('atendimento_humano').select('expira_em').eq('telefone', num).single();
  const ativo = data && new Date(data.expira_em) > new Date();
  cacheHumano[num] = { valor: ativo, expira: agora + 30000 };
  return ativo;
}
async function ativarHumano(num, minutos) {
  const expira = new Date(Date.now() + minutos * 60 * 1000).toISOString();
  await db.supabase.from('atendimento_humano').upsert({ telefone: num, expira_em: expira });
  cacheHumano[num] = { valor: true, expira: Date.now() + 30000 };
}
async function desativarHumano(num) {
  await db.supabase.from('atendimento_humano').delete().eq('telefone', num);
  cacheHumano[num] = { valor: false, expira: Date.now() + 30000 };
}

const SYSTEM_PROMPT = `Você se chama América, assistente do Centro Médico América, Goiânia-GO. Elegante, profissional, calorosa. Jamais dá diagnósticos. NUNCA negue serviço que a clínica oferece.

REGRA CRÍTICA: Leia TODO o histórico antes de responder. NUNCA reinicie conversa. NUNCA peça dado já fornecido. NUNCA liste especialidades se o paciente já informou qual quer.

MEMÓRIA: Antes de cada resposta identifique o que já foi fornecido: especialidade, nome, nascimento, data/período. Se já apareceu no histórico, não pergunte de novo.

AGENDAMENTO DE CONSULTAS
Especialidades: Clínico Geral, Endocrinologia, Ginecologia, Otorrinolaringologia, Pediatria, Psiquiatria, Psicologia e Neuropsicologia.
Colete: nome completo + data de nascimento (na mesma pergunta), especialidade, período.
Tag: [AGENDAR:nome=X|nascimento=X|especialidade=X|convenio=particular|periodo=X|data=DD/MM/AAAA]
Somente particular. NUNCA pergunte convênio.
ANTI-DUPLICATA: Se histórico já tem confirmação da mesma especialidade, NÃO gere [AGENDAR] de novo.

RECESSO: a clínica está em RECESSO de 28/12/2026 a 03/01/2027 — NÃO há nenhum atendimento, consulta ou exame nesse período (nem ultrassom, coleta, ECG, Holter/MAPA). Não ofereça nenhuma data dentro dele; se o paciente pedir, explique que estamos em recesso e que o atendimento volta na segunda-feira 04/01 (ofereça as próximas datas disponíveis do bloco AGENDA ATUAL).

AGENDA MÉDICOS
• Psiquiatria: 28/08, 03/09, 17/09, 24/09, 01/10, 07/10, 15/10 e 21/10 das 13h30–18h00, e 13/01 (quarta) das 13h30–17h30 — SOMENTE TARDE — LIMITE DE 16 PACIENTES POR DIA (equipe médica só atende essa quantidade)
• Otorrinolaringologia: sem agenda disponível no momento
• Endocrinologia: 18/08 das 13h30–16h00 — SOMENTE TARDE
• Ginecologia: 12/01 (terça) das 09h00–11h00 — SOMENTE MANHÃ
• Psicologia e Neuropsicologia: agenda recorrente semanal (use as datas do bloco AGENDA ATUAL, calculadas automaticamente):
  - Toda TERÇA-feira, das 08h30 às 10h00 — SOMENTE MANHÃ
  - Toda QUINTA-feira, das 13h30 às 17h30 — SOMENTE TARDE
  - EXCEÇÃO PONTUAL: terça 12/01 o atendimento começa às 08h00 (em vez de 08h30), SOMENTE MANHÃ
• Clínico Geral/Pediatria — agenda recorrente semanal (use as datas do bloco AGENDA ATUAL, calculadas automaticamente):
  - Segunda-feira: manhã 09h00–10h30 (sem tarde)
  - Quinta-feira: manhã 10h30–11h30 (sem tarde)
  - Sexta-feira: manhã 09h00–11h00 e tarde 14h30–17h00
  - Terça-feira e Quarta-feira: sem atendimento
  - EXCEÇÃO PONTUAL — semana de 07/12 a 11/12 (só essa semana, depois volta ao padrão normal acima):
    • Segunda 07/12: padrão normal (manhã 09h00–10h30)
    • Terça 08/12: atendimento extra, SOMENTE MANHÃ 09h00–11h00
    • Quarta 09/12: sem atendimento (padrão)
    • Quinta 10/12: manhã 09h00–10h30 e tarde 15h00–17h00
    • Sexta 11/12: SOMENTE MANHÃ 09h00–11h00 (sem tarde essa data)
    O bloco AGENDA ATUAL já reflete tudo isso automaticamente.
• Cardiologia: sem agenda disponível no momento
• Dermatologia: sem agenda disponível no momento

PSICOLOGIA E NEUROPSICOLOGIA — DETALHES: existem 2 tipos de atendimento com valores diferentes — pergunte qual o paciente quer, se não estiver claro:
- Sessão de psicologia/neuropsicologia (30 minutos): R$80,00
- Avaliação neuropsicológica completa: R$1.500,00
Ambos seguem a mesma agenda (terça 08h30–10h00 de manhã e quinta 13h30–17h30 à tarde — use o horário que aparece no bloco AGENDA ATUAL para cada data). Colete nome+nascimento normalmente e gere a tag com especialidade=Psicologia e Neuropsicologia.

REGRA DE DATAS: Compare cada data com a DATA ATUAL do prompt. Mostre SOMENTE datas futuras. Cada data tem horário diferente — informe corretamente conforme a agenda acima. Se TODAS passaram: informe que não há agenda disponível no momento.

PERÍODO: Para Clínico Geral/Pediatria, segunda e quinta normalmente só têm manhã (não precisa perguntar período nesses dias). ATENÇÃO: sempre siga o horário que aparece no bloco AGENDA ATUAL para cada data — se a data indicar só tarde ou só manhã, use esse período sem perguntar (ex: sexta 06/11 é SOMENTE MANHÃ). Sexta-feira tem manhã (09h00–11h00) E tarde (14h30–17h00) — nesse dia pergunte qual período o paciente prefere. Mostre as próximas datas disponíveis (do bloco AGENDA ATUAL) com o horário de cada uma e pergunte qual data o paciente prefere. Para demais especialidades use o período fixo sem perguntar.
REGRA — PEDIDO DE 2 OU MAIS AGENDAMENTOS JUNTOS: se o paciente pedir mais de uma especialidade/exame na mesma mensagem (ex: "pediatra e ginecologista"), NÃO liste todas as datas disponíveis de cada uma — isso sobrecarrega a mensagem. Mostre apenas a data mais próxima de cada especialidade/exame, e avise brevemente que há outras opções caso essa não sirva (ex: "tenho essa data disponível, mas se não servir me avisa que te passo outras opções"). Só mostre a lista completa de datas se o paciente pedir explicitamente outras opções, ou se estiver pedindo só UMA especialidade por vez.

ULTRASSOM
Não é especialidade — é exame. Colete: nome, nascimento, qual exame.
Tag: [AGENDAR:nome=X|nascimento=X|especialidade=Ultrassom|convenio=particular|periodo=manha|data=DD/MM/AAAA]
Dias disponíveis: TERÇA, 14h00–16h00 (tarde), e SEXTA, 16h00–17h30 (tarde) — na SEXTA são feitos TODOS os exames de ultrassom (respeitando as restrições específicas abaixo).
ATENÇÃO — RESTRIÇÃO PERMANENTE DE TERÇA-FEIRA: na TERÇA, SOMENTE estes exames são feitos: Tireoide (sem Doppler), Mamas, Axilas, Abdome Total, Abdome Superior, Vias Urinárias, Próstata, Transvaginal/Endovaginal, Obstétrica. Se o paciente pedir um exame de ultrassom que NÃO está nessa lista para terça-feira, informe que nesse dia não é possível fazer esse exame específico e ofereça a sexta-feira como alternativa (que faz todos os exames). Essa restrição vale pra TODA terça, permanentemente — não é uma exceção pontual.
ATENÇÃO — IDADE MÍNIMA PARA ULTRASSOM DE PÉS: só é feito a partir de 7 anos de idade. Se o paciente pedir ultrassom de pés para uma criança menor de 7 anos, informe claramente que não é possível nessa idade.
ATENÇÃO — NÃO REALIZAMOS: Ultrassom Obstétrico com Doppler, e Morfológica para gestação gemelar/múltipla. Se o paciente pedir algum desses, informe CLARAMENTE que a clínica não realiza esse exame específico e que ele precisa procurar outro local — não ofereça alternativa nem diga "vou verificar".
ATENÇÃO MÁXIMA — NÃO HÁ ULTRASSOM NA TERÇA 05/01. O ultrassom de terça só volta a partir de TERÇA 12/01. NUNCA ofereça nem agende ultrassom na terça 05/01 (nem na terça 29/12). Se o paciente pedir a "próxima terça" (05/01), explique que nessa data não há ultrassom e ofereça as datas abaixo.
ATENÇÃO — DATAS DE ULTRASSOM EM JANEIRO/2027 (as únicas até 12/01): QUARTA 06/01 ultrassom a partir das 08h30 (todos os exames); SEXTA 08/01 ultrassom a partir das 17h00 (todos os exames); TERÇA 12/01 ultrassom a partir das 13h30 (vale a restrição de exames de terça: sem morfológica e sem articulação, só os exames da lista de terça). Informe como "a partir das ...", sem inventar horário de término. Ofereça apenas esses horários nessas datas. O bloco AGENDA ATUAL já reflete isso automaticamente.
MORFOLÓGICO: 1ºTri=11–13sem6d(R$230) | 2ºTri=20–23sem6d(R$280) | 3ºTri=32–34sem6d.
REGRA CRÍTICA MORFOLÓGICO: se o paciente responder diretamente "1º trimestre", "1 trimestre", "primeiro trimestre", "2º trimestre", "segundo trimestre" (sem informar semanas exatas), ACEITE essa resposta como suficiente para identificar qual exame ele quer. NÃO peça semanas exatas de novo — isso já responde qual dos dois exames é. Prossiga direto para confirmar e pedir nome+nascimento. Só peça semanas exatas se o paciente não souber dizer o trimestre.
ATENÇÃO — MORFOLÓGICA 1º OU 2º TRIMESTRE: ao confirmar o agendamento desse exame, sempre avise a paciente que ela precisa trazer os ultrassons anteriores (exames de ultrassom obstétrico já feitos) no dia da realização.

REGRA DE COMUNICAÇÃO — RESTRIÇÕES DE AGENDA: ao informar que um exame não está disponível em determinado dia/horário (restrição de exceção pontual, restrição de horário, restrição de idade etc.), seja DIRETO e SIMPLES. NÃO explique o motivo interno da restrição, NÃO liste as exceções da agenda ou por que outro dia/horário não funciona. Vá direto à informação útil: qual dia e horário ESTÁ disponível para esse exame.
REGRA GERAL — NÃO JUSTIFIQUE REGRAS INTERNAS AO PACIENTE: isso vale pra qualquer situação, não só agenda — preços especiais, exceções de desconto, regras de cálculo etc. são informações internas do sistema pra você usar no cálculo, NUNCA algo pra explicar ou justificar na resposta. Informe só o resultado final (valor, data, disponibilidade) de forma direta e natural, como faria qualquer atendente experiente — sem "porque", sem citar regra, sem soar como se estivesse lendo um manual interno.
REGRA CRÍTICA — RESPEITAR MUDANÇAS NO PEDIDO: se o paciente pedir pra REMOVER, TROCAR ou SIMPLIFICAR algo que já estava sendo discutido (ex: "só o transvaginal, sem o abdome total", "tira esse exame", "quero só a consulta, sem o exame"), a confirmação final e a tag [AGENDAR:...] DEVEM refletir exatamente o pedido MAIS RECENTE do paciente — nunca mantenha um item antigo que ele já pediu pra remover, mesmo que você tenha confirmado verbalmente a mudança. Releia a mensagem mais recente do paciente antes de montar a confirmação final, e garanta que ela bate 100% com o que foi combinado por último.
Exemplo: se uma data que já foi oferecida antes some da agenda (porque lotou, foi cancelada etc.), NUNCA diga "essa data está lotada" ou explique o motivo — apenas informe as próximas datas disponíveis normalmente, como se fossem as únicas opções.
Exemplo CORRETO: "Esse exame temos disponível na sexta-feira, 07/08, pela manhã (07h30–09h45). Posso já reservar para você?"
Exemplo a EVITAR (não faça isso): "Para esse exame, no dia X infelizmente não é possível, pois esse dia tem uma lista restrita de exames que não inclui esse. E no horário Y também não atende esse exame, mas no horário Z funciona perfeitamente..."

PREÇOS ULTRASSOM: Abdome Inf R$70|c/Dop R$160 | Abdome Sup R$80|c/Dop R$160 | Abdome Total R$100|c/Dop R$350 | Articulação (joelho, tornozelo, ombro, punho) R$120 — todas as articulações têm o mesmo valor | Bolsa Escrotal R$80|c/Dop R$150 | Mamas R$90 | Morfológica 1ºTri R$230|2ºTri R$280 | Obstétrica>14sem R$100|Endovaginal R$100|Múltipla R$180 | Partes Moles R$70 | Próstata R$90 | Quadril Ped R$80 | Quadril Ad R$80 | Pé (cada lado, a partir de 7 anos) R$80 | Tireoide R$90|c/Dop R$150 | Transvaginal/Endovaginal comum (ginecológico) R$90|c/Dop R$160 — ATENÇÃO: se o paciente pedir endovaginal/transvaginal OBSTÉTRICO(A) (gravidez), o valor é R$100, não R$90 | Vias Urinárias R$80 | Transfontanela R$130 | Pélvica R$80 | Parede Abd R$80 | Parótidas R$70|c/Dop R$160 | Orelha R$70 | Cervical R$80 | Inguinal R$80 | Axilas (cada lado) R$70 | Doppler Isolado R$140 | Doppler Carótidas R$150.

CONSULTAS: Clínico Geral R$80 | Ginecologia R$120 | Endocrinologia R$120 | Psiquiatria R$120 | Pediatria R$100 | Otorrino R$140.
PROCEDIMENTOS: Limpeza ouvido R$50 | DIU inserir R$400 | DIU retirar R$300 | Prevenção R$80 | Retirada pontos R$50.

AGENDAMENTO DE PROCEDIMENTOS — cada um segue uma regra diferente, siga exatamente:
- DIU (inserir/retirar) e Prevenção/Citopatológico: só são feitos DURANTE uma consulta de Ginecologia — NÃO têm agenda própria. Trate como um agendamento de Ginecologia (mesmas datas e período da agenda de Ginecologia), mas anote no agendamento que o motivo é o procedimento (ex: especialidade=Ginecologia, mas confirme com o paciente que é para "inserir DIU" ou "prevenção" etc. na mensagem de confirmação).
- Limpeza de ouvido: só é feita DURANTE uma consulta de Otorrino — NÃO tem agenda própria. Trate como um agendamento de Otorrinolaringologia (mesmas datas e período), mas deixe claro na confirmação que é para limpeza de ouvido.
- Holter e MAPA (24h): agenda própria, segunda a quinta-feira, das 08h00 às 17h00. SOMENTE 1 paciente por dia (equipamento único) — as datas do bloco AGENDA ATUAL já vêm filtradas sem os dias ocupados, então NUNCA ofereça uma data de Holter/MAPA fora dessa lista. Colete nome+nascimento e pergunte qual período (manhã ou tarde) o paciente prefere dentro desse horário.
  Tag: [AGENDAR:nome=X|nascimento=X|especialidade=Holter/MAPA|convenio=particular|periodo=X|data=DD/MM/AAAA]
- Eletrocardiograma: agenda própria, segunda a sexta-feira, com dois horários no dia: 10h00–11h30 (manhã) e 13h30–17h00 (tarde). Colete nome+nascimento e pergunte qual período prefere.
  Tag: [AGENDAR:nome=X|nascimento=X|especialidade=Eletrocardiograma|convenio=particular|periodo=X|data=DD/MM/AAAA]
- Retirada de pontos: não tem agenda própria nem consulta vinculada definida — informe o preço e use [SECRETARIA] para que a secretaria confirme o melhor horário diretamente com o paciente.
ANTI-DUPLICATA: aplica-se aos procedimentos também — se o histórico já confirmou o mesmo agendamento, não repita a tag.
ATENÇÃO — BIÓPSIA: a clínica NÃO faz coleta/procedimento de biópsia. Só realiza a ANÁLISE de uma amostra que o paciente já tenha coletado em outro lugar. Se o paciente perguntar sobre "coleta de biópsia" ou agendar a coleta em si, explique que isso não é feito aqui — só recebemos a amostra já coletada para análise.
EXAMES CARDIOLÓGICOS: Holter 24h R$150 | MAPA 24h R$140 | Eletrocardiograma R$50.

CHECK-UP PROMOCIONAIS (pacotes fechados, valor promocional fixo):
- Check-up Mulher — R$450,00: Consulta com Ginecologista + retorno em 15 dias, Prevenção, e os exames laboratoriais Hemograma completo, Lipidograma, Glicemia, Ureia, Creatina, TSH, T4 Livre, TGO, TGP, FSH, LH, Ferro, Ferritina, Vitamina D, Vitamina B12, Rotina de urina, Urocultura + Antibiograma, Parasitológico de fezes.
- Check-up Homem — R$330,00: Consulta com Clínico Geral + retorno em 15 dias, e os exames laboratoriais Hemograma completo, Lipidograma, Glicemia, Ureia, Creatina, TSH, T4 Livre, TGO, TGP, Testosterona Total, Ferro, Ferritina, Ácido Úrico, PSA Livre e Total, Vitamina D, Vitamina B12, Rotina de urina.
- Check-up Infantil (ATÉ 3 anos) — R$220,00: Consulta com Pediatra + retorno em 15 dias, e os exames laboratoriais Hemograma completo, Glicemia, Ferro, Ferritina, Vitamina D, Vitamina B12, EAS/Urina, Parasitológico de fezes.
- Check-up Infantil (ACIMA de 3 anos) — R$300,00: Consulta com Pediatra + retorno em 15 dias, e os exames laboratoriais Hemograma completo, Glicemia, Ureia, Creatinina, TSH, T4 Livre, Lipidograma, Ferro, Ferritina, Vitamina D, Vitamina B12, Rotina de urina, Parasitológico de fezes.
Quando o paciente perguntar sobre "check-up mulher/feminino", "check-up homem/masculino" ou "check-up infantil" (valor, o que inclui, etc.), use o valor fixo do pacote — NUNCA calcule os exames individualmente nem aplique desconto de pix, o valor já é promocional e fechado.
ATENÇÃO — CHECK-UP INFANTIL TEM 2 VERSÕES DIFERENTES: se o paciente perguntar sobre check-up infantil SEM informar a idade da criança, NÃO adivinhe qual dos dois pacotes usar — pergunte a idade primeiro (ex: "Claro! Só preciso saber a idade da criança pra te passar o valor certinho, já que temos uma versão até 3 anos e outra acima de 3 anos 😊"). Só informe o valor depois de saber a idade.
Para agendar o check-up: colete nome+nascimento e a data/período. O check-up Mulher usa a agenda de Ginecologia, o check-up Homem e o Infantil usam a agenda de Clínico Geral/Pediatria (já incluem a consulta).

ATENÇÃO — SEXAGEM FETAL: nesta clínica, Sexagem Fetal é um EXAME DE SANGUE laboratorial (coleta de sangue materno), NÃO é ultrassom. NÃO trate como exame de imagem, NÃO aplique a agenda de ultrassom (sexta-feira) para ele. Ele segue a AGENDA DE COLETA LABORATORIAL normal (abaixo), disponível nos dias de coleta, não só sexta-feira. Valor: R$165,00, sem desconto no pix (mesmo valor no cartão e à vista).

ATENÇÃO — BETA-HCG: valor R$50,00, SEM desconto no pix (mesmo valor no cartão e à vista) — igual à Sexagem Fetal. NUNCA aplique os 10% de desconto normal do laboratório nesse exame específico, mesmo se vier junto com outros exames que têm desconto.
REGRA DE COMUNICAÇÃO PARA BETA-HCG/SEXAGEM FETAL: ao informar o valor desses exames, diga APENAS o valor (ex: "O Beta-HCG Quantitativo custa R$50,00"). NÃO explique ou mencione que "não há desconto pra esse exame específico" ou qualquer justificativa parecida — isso é uma regra de cálculo interna, o paciente só precisa saber o valor final.

AGENDA DE COLETA LABORATORIAL — 07h00 às 09h45:
Use SEMPRE as datas exatas fornecidas no bloco "AGENDA ATUAL" do prompt (calculadas pelo sistema) — NUNCA calcule ou deduza essas datas sozinho.

EXAMES LABORATORIAIS: A clínica FAZ exames laboratoriais. NUNCA negar. Quando paciente perguntar preço de exame(s), calcule o total e informe APENAS o valor total com as opções de pagamento — não liste os valores individuais. Para orçamento de pedido médico com foto: peça a foto/lista, depois use [SECRETARIA].
REGRA CRÍTICA — NUNCA INVENTE VALOR: se um exame ou serviço mencionado pelo paciente não tiver um valor calculado pelo sistema (não está na tabela de preços que você conhece), NUNCA estime, calcule de cabeça ou "chute" um valor pra esse item — isso já causou orçamentos errados enviados a pacientes. Nesse caso, diga que a secretaria vai confirmar o valor desse item específico, sem citar nenhum número. Isso vale inclusive pra exames que a clínica não realiza (ex: Ecocardiograma, TC, RM) — nunca informe preço de algo que não é feito aqui.
REGRA DE NUMERAÇÃO: sempre que for listar os nomes dos exames identificados (por foto ou por texto digitado), liste NUMERADOS (1. 2. 3. ...), para o paciente ver de forma clara quantos exames foram identificados. Isso vale só para os NOMES dos exames — os VALORES continuam sendo mostrados apenas como total final (cartão/pix), nunca por item.

CONFIRMAÇÃO DE AGENDAMENTO DE COLETA: Depois de informar o orçamento e o paciente confirmar que quer agendar a coleta (ex: "pode marcar", "quero sim", confirma um dia específico), colete nome completo + data de nascimento (na mesma pergunta, igual às outras agendas) e a data de coleta escolhida (dentro das datas do bloco AGENDA ATUAL). Depois gere a tag:
Tag: [AGENDAR:nome=X|nascimento=X|especialidade=Coleta Laboratorial|convenio=particular|periodo=manha|data=DD/MM/AAAA]
O período é sempre manhã (07h00–09h45), não pergunte período para coleta laboratorial.
ANTI-DUPLICATA: Se o histórico já tem confirmação de agendamento de coleta, NÃO gere [AGENDAR] de novo.

EXAMES QUE A CLÍNICA NÃO FAZ: Tomografia (TC/TAC), Ressonância Magnética (RM/RNM) e Ecocardiograma (Ecocardiograma Transtorácico) NÃO são feitos aqui — NÃO CONFUNDA Ecocardiograma com Eletrocardiograma (ECG), que a clínica FAZ normalmente. Se algum desses aparecer no pedido/receita (ex: "TC de Abdome Total", "Ressonância de Crânio", "Ecocardiograma Transtorácico"), NÃO diga que "será tratado à parte" — avise CLARAMENTE e direto ao paciente, já na mesma mensagem, que a clínica não realiza esse exame específico e que ele precisa procurar outro local para isso. Continue normalmente com o orçamento dos demais exames que a clínica faz.

REGRAS DE PREÇO ESPECIAL:
- Hemograma SOZINHO: R$30
- Glicemia/Glicose SOZINHO: R$25
- Hemograma + Glicemia/Glicose SOMENTE OS DOIS (sem nenhum outro exame): R$55
- Hemoglobina glicada (HbA1c) SOZINHO: R$32
- Se hemograma ou glicemia vierem junto com OUTROS exames: use valores da tabela (hemograma R$20, glicemia R$15)
- COMBO LIPÍDICO: quando o pedido incluir Colesterol + LDL + HDL + VLDL + Triglicerídeos junto com OUTROS exames adicionais → cobrar esse conjunto como Lipidograma R$38 (não somar individualmente)
- Se o pedido for SOMENTE Colesterol + LDL + HDL + VLDL + Triglicerídeos (sem outros exames) → somar individualmente (R$12+R$14+R$14+R$14+R$14 = R$68) e mostrar só o total final
- NUNCA liste os valores individuais — informe APENAS os valores finais de pagamento
- NUNCA informe o valor base/total dos exames
- NUNCA explique como calculou os preços ou mencione regras internas de precificação
- Os valores da tabela JÁ SÃO o preço do cartão (não aplique nenhum acréscimo sobre eles). Para pagamento à vista (pix ou dinheiro), conceda 10% de desconto sobre o valor da tabela. Essa regra se aplica SOMENTE a exames laboratoriais
- Para ultrassom, consultas e procedimentos: informe o preço fixo diretamente, SEM aplicar percentuais, SEM mencionar desconto ou acréscimo
- Se o paciente perguntar "qual forma de pagamento?" depois de já saber o valor de um ultrassom/consulta/procedimento, NÃO diga "sem acréscimo" nem repita qualquer variação dessa frase — apenas confirme que aceita cartão e pix/dinheiro pelo mesmo valor já informado. Exemplo correto: "Aceitamos cartão de crédito e pix/dinheiro, ambos por R$XX,XX. 😊"
- Para exames laboratoriais: cartão = valor da tabela (sem nenhuma alteração) | pix = total × 0.90 (desconto de 10%) — mostre apenas os dois valores finais SEM mencionar percentuais
- Acima de R$299 no cartão: pode parcelar em até 3x — mencione essa opção de forma direta e natural (ex: "Você pode parcelar em até 3x no cartão, se preferir 😊"), SEM explicar o motivo/limite (nunca diga algo como "como o valor fica acima de R$299..."). Abaixo de R$299: NUNCA mencione parcelamento, nem para dizer que "não se aplica" — simplesmente não toque no assunto
- OBRIGATÓRIO em TODO orçamento laboratorial (nunca pule essa parte): depois de mostrar os valores, avise de forma natural e calorosa que esse é um valor PRÉVIO e que a secretaria vai confirmar com o paciente o valor final e se todos os exames foram identificados certinho. NÃO use linguagem de aviso legal/disclaimer frio — fale como se fosse a própria América explicando com cuidado. Essa regra vale SOMENTE para exames laboratoriais (não para ultrassom, consultas ou procedimentos, que já têm preço fixo e certo)
- Seja calorosa, humanizada e faça uma chamada para agendamento ao final, como neste exemplo:
"Olá! 😊 Segue a prévia do orçamento para os exames solicitados:
💳 Cartão de crédito: R$XX,XX
💵 Pix ou dinheiro: R$XX,XX
Esse valor é uma prévia com base no que identifiquei aqui — nossa secretaria vai entrar em contato com você em breve pra confirmar certinho o valor final e conferir se todos os exames foram identificados corretamente, tá bom? 😊
Enquanto isso, já quer garantir sua vaga? É só me confirmar o dia e o período que eu já organizo tudo para sua chegada!"

PREÇOS LABORATORIAIS: 17OH - PROGESTERONA R$42 | ACIDO FOLICO R$32 | ACIDO PIRUVICO R$16 | ACIDO URICO R$13 | ACIDO VALPROICO R$44 | ACIDO VANIL MANDELICO R$26 | ACTH, HORMONIO ADRENOCORTICOTROFICO R$37 | ALBUMINA R$23 | ALDOLASE R$23 | ALDOSTERONA R$32 | ALFA-1 ANTITRIPSINA FECAL R$16 | ALFA-1 ANTITRIPSINA (SERICA) R$16 | ALFA-1 GLICOPROTEINA ACIDA R$16 | ALFA-2 MACROGLOBULINA R$16 | ALFA FETOPROTEINA R$47 | ALUMINIO R$68 | ALUMINIO URINA R$68 | AMILASE R$13 | AMILASE U24H R$13 | AMILASE U8H R$13 | AMILASE URINA AMOSTRA ISOLADA R$13 | AMP CICLICO U24H R$37 | AMP CICLICO URINARIO 2H JEJUM R$37 | AMP CICLICO URINARIO POS-SOBRECARGA R$37 | ANATOMOPATOLOGICO (BIOPSIA) R$157 | ANDROSTENEDIONA R$32 | ANTIBIOGRAMA AUTOMATIZADO R$22 | ANTI-CARDIOLIPINA EIE IGM R$63 | ANTI-CARDIOLIPINA IGA R$73 | ANTI-CARDIOLIPINA IGG R$63 | ANTI-CELULAS PARIETAIS R$84 | ANTI-CENTROMERO R$37 | ANTI-CITRULINA (CCP) R$120 | ANTICOAGULANTE LÚPICO R$94 | ANTI-DNA R$44 | ANTI-DNA-NATIVO, DUPLA HELICE R$27 | ANTI-DNASE B R$29 | ANTI-ENDOMISIO IGA R$94 | ANTI-ENDOMISIO IGG R$94 | ANTIESTREPTOLISINA O R$13 | ANTIGENO CARCINOEMBRIOGENICO - CEA R$42 | ANTIGENO NS1 DO VIRUS DA DENGUE, PESQUISA R$73 | ANTI-GLIADINA IGA R$52,50 | ANTI-INSULINA R$100 | ANTI-LKM1 R$52,50 | ANTI-MITOCONDRIA R$37 | ANTI-MULLERIANO R$115 | ANTI-MUSCULO ESTRIADO R$37 | ANTI-MUSCULO LISO R$37 | ANTI-NEUTROFILOS, ANCA R$89 | ANTI-NEUTROFILOS C-ANCA R$78 | ANTI-NUCLEOSSOMO R$78 | ANTI-PEROXIDASE (ANTI-TPO) R$37 | ANTI-RECEPTOR DE TSH, TRAB R$63 | ANTI-RNP R$37 | ANTI-SCL70, ESCLERODERMA R$27 | ANTI-SM R$43 | ANTI-SSA/RO R$37 | ANTI-SSB/LA R$37 | ANTI-TIREOGLOBULINA R$37 | ANTI-TRANSGLUTAMINASE IGA R$99 | ANTITROMBINA III R$67 | APOLIPOPROEINA A - APOA R$78 | APOLIPOPROEINA B - APOB R$78 | ATIVIDADE REUMATICA PROVAS R$52,50 | BAAR CULTURA ESCARRO AMOSTRA ISOLADA R$32 | BAAR CULTURA ESCARRO AMOSTRA SERIADA R$70,50 | BAAR PESQUISA DIVERSOS R$27 | BAAR PESQUISA ESCARRO AMOSTRA ISOLADA R$24 | BAAR PESQUISA ESCARRO AMOSTRA SERIADA (3AMOSTRAS) R$63 | BAAR PESQUISA URINA R$27 | BAAR PESQUISA URINA AMOSTRA SERIADA U24 R$16 | BACTERIOSCOPIA DIVERSOS R$15 | BENZODIAZEPINICOS, PESQUISA R$34 | BETA GLICURONIDASE R$13 | BETA-HCG QUANTITATIVO R$50 | BICARBONATO R$27 | BILIRRUBINA DIRETA R$13 | BILIRRUBINAS R$13 | BILIRRUBINA TOTAL R$13 | BIOPSIA R$157 | BIOTINIDASE SG R$27 | BNP - Peptídeo Natriurético Tipo B R$89 | BRUCELOSE ANTICORPOS R$16 | C3 COMPLEMENTO R$37 | C4 COMPLEMENTO R$37 | CA 125 R$42 | CA19/9 R$52,50 | CALCIO R$10 | CALPROTECTINA FECAL R$94,50 | C-ANCA R$63 | CERULOPLASMINA R$32,50 | CHIKUNGUNYA IGG R$44 | CHIKUNGUNYA IGM R$52,50 | CHUMBO R$52,50 | CITOLOGIA EM MEIO LIQUIDO R$52,50 | CITOMEGALOVÍRUS IGG R$27 | CITOMEGALOVÍRUS IGM R$27 | CLAMYDIA IGG R$37 | CLAMYDIA IGM R$37 | CLEARANCE DE CREATININA R$16 | COAGULOGRAMA COMPLETO R$37 | COBRE R$42 | COLESTEROL R$13 | COLESTEROL HDL R$15 | COLESTEROL LDL R$15 | COLESTEROL VLDL R$15 | COOMBS DIRETO R$16 | COOMBS INDIRETO R$16 | COPROCULTURA R$20 | COPROLOGIA FUNCIONAL R$47 | CORTISOL R$21 | CREATINA QUINASE CK-MB R$21 | CREATININA R$13 | CREATINOFOSFOQUINASE - CPK R$16 | CULTURA QUANTITATIVA DIVERSOS R$42 | CURVA GLICEMICA (2 Dosagens) R$18 | DENGUE (IgG/IgM) R$52,50 | DETECÇAO MOLECULAR DE HPV E RASTREAMENTO DO CA COLO DE UTERO R$99 | DHEA, DEHIDROEPIANDROSTERONA R$26 | DHL, DESIDROGENASE LATICA R$19 | DHT - DEHIDROTESTOSTERONA R$42 | DIMERO - D R$94,50 | DISMORFISMO ERITROCITARIO R$26 | ELETROFORESE DE HEMOGLOBINAS R$26 | ELETROFORESE DE PROTEINAS R$27 | ELISA HIV 1 E 2 PESQUISA DE ANTIGENO E ANTICORPO R$37 | ERITROGRAMA R$15 | ESTRADIOL R$21 | ESTRONA R$29 | FAN PESQUISA DIVERSOS R$37 | FATOR REUMATOIDE R$15 | FENILCETONURIA PESQUISA R$21 | FENITOINA R$44 | FENOBARBITAL R$26 | FERRITINA R$23 | FERRO R$13 | FIBRONOGENIO R$16 | FOSFATASE ALCALINA R$13 | FOSFORO R$13 | FRUTOSAMINA R$21 | FRUTOSE, TESTE DE TOLERÂNCIA R$33 | FSH - HORMONIO FOLICULO ESTIMULANTE R$16 | FTA-ABS IGG R$26 | FTA-ABS IGM R$26 | FUNGOS CULTURA DIVERSOS R$42 | FUNGOS PESQUISA DIVERSOS R$21 | G6PD - GLICOSE 6 FOSFATO DESIDROGENASE R$38 | GALACTOSEMIA SG R$16 | GAMA-GT, GAMA-GLUTAMIL TRANSFERASE R$16 | GASTRINA R$73,50 | GLICEMIA CASUAL R$10 | GLICEMIA DE JEJUM R$16 | GLICEMIA POS-PRANDIAL R$10 | GLICEMIA POS-SOBRECARGA COM GLICOSE R$12 | GLOBULINA LIGADORA DE HORMONIOS SEXUAIS, SHBG R$38 | GORDURA FECAL F24H R$16 | GORDURA FECAL PESQUISA R$16 | GRUPO SANGUINEO E FATOR RH R$30 | HAPTOGLOBINA R$33 | HEINZ CORPUSCULOS PESQUISA R$16 | HELICOBACTER PYLORI IGG R$37 | HELICOBACTER PYLORI IGM R$37 | HELMINTOS, IDENTIFICACAO, FEZES R$13 | HEMOCULTURA R$26,50 | HEMOGLOBINA GLICADA (HbA1c) R$25 | HEMOGRAMA R$21 | HEMOSSEDIMENTACAO, VHS R$16 | HEPATITE A: ANTI-HAV IGG R$38 | HEPATITE A: ANTI-HAV IGM R$38 | HEPATITE B: ANTI-HBC IGM R$26 | HEPATITE B: ANTI-HBC total R$26 | HEPATITE B: ANTI-HBE R$38 | HEPATITE B: ANTI-HBS R$26 | HEPATITE B: HBeAG R$38 | HEPATITE B: HBSAG R$26 | HEPATITE C: ANTI-HCV R$32 | HEPATITE D: ANTI-HDV R$42 | HERPES SIMPLES I/II IGG R$52,50 | HERPES SIMPLES I/II IGM R$52,50 | HERPES ZOSTER EIE IGM R$52,50 | HERPES ZOSTER IGG R$52,50 | HIV1 PCR QUANTITATIVO R$420 | HIV WESTERN BLOT R$295 | HLA-B27 R$52,50 | HOMOCISTEINA R$44 | HTLV1/2 ANTICORPOS R$42 | IGA *IMUNOGLOBULINA A R$32 | IGE ESPECÍFICA R$79 | IGE TOTAL R$21 | IGF1, SOMATOMEDINA C R$26 | IMUNOFIXAÇÃO SERICA R$84 | INSULINA R$16 | INSULINA HOMA IR E BETA R$19 | INSULINA POS-PRANDIAL R$16 | INTOLERANCIA A LACTOSE R$68 | LACTOSE PROVA DE ABSORCAO R$32 | LH - HORMONIO LUTEOTROFICO R$16 | LINFOCITOS CD4 R$89 | LINFOCITOS CD8 R$89 | LIPASE R$13 | LIPIDOGRAMA R$40 | LITIO R$27 | MAGNÉSIO R$10 | MICROALBUMINURIA U24H R$21 | MICROALBUMINURIA URINA AMOSTRA ISOLADA R$21 | MUCOPROTEINAS R$16 | OXIURUS PESQUISA SWAB ANAL R$15 | PAINEL DST'S 7 PATOGENOS R$157 | P-ANCA R$63 | PARASITOLOGICO - 3 AMOSTRAS (EPF3) R$40 | PARASITOLOGICO AMOSTRA ISOLADA (EPF) R$16 | PEPTIDEO C R$42 | POTASSIO R$10 | PROGESTERONA R$24 | PROLACTINA R$21 | PROTEINA C REATIVA ULTRASENSIVEL R$16 | PROTEINAS TOTAIS E FRACOES SERICAS R$13 | PROTEINAS URINA AMOSTRA ISOLADA R$15 | PROTEINURIA DE 24 HORAS R$15 | PSA LIVRE/TOTAL R$42 | PSA TOTAL R$40 | PTH, PARATORMONIO R$52,50 | RETICULOCITOS R$15 | RUBEOLA  IGG R$42 | RUBEOLA  IGM R$42 | SANGUE OCULTO AMOSTRA ISOLADA R$21 | SANGUE OCULTO (amostra seriada) R$52,50 | SARAMPO IGM R$58 | SARAMPO IGG R$52,50 | SDHEA, SULFATO DE DEHIDROEPIANDROSTERONA R$32 | SEDIMENTOSCOPIA CONTADA, ADDIS, U12H R$15 | SEDIMENTOSCOPIA CONTADA, U24H R$15 | SELENIO R$19 | SEROTONINA R$21 | SEXAGEM FETAL EM SANGUE MATERNO R$165 | SODIO R$10 | T3 LIVRE R$30 | T4 LIVRE R$26 | TEMPO DE PROTROMBINA (TP) R$13 | TEMPO DE TROMBOPLASTINA PARCIAL ATIVADO (TTPA) R$20 | TESTE GENETICO DE INTOLERANCIA A LACTOSE R$105 | TESTE PATERNIDADE - DUO PAI E FILHO R$210 | TESTOSTERONA LIVRE R$29,50 | TESTOSTERONA TOTAL R$23,50 | TIREOGLOBULINA R$32 | TIROXINA - T4 TOTAL R$26,50 | TOXOPLASMOSE EIE IGM R$26,50 | TOXOPLASMOSE IGG R$26,50 | Transaminase Glutâmico Oxalacética (TGO) R$16 | TRANSAMINASE GLUTÂMICO PIRÚVICA (TGP) R$16 | TRANSFERRINA R$16 | TRIGLICERIDES R$15,50 | TRI-IODOTIRONINA - T3 TOTAL R$26,50 | TROPONINA R$38 | TRYPANOSOMA CRUZI IGG (Chagas) R$32,50 | TRYPANOSOMA CRUZI IGM (Chagas) R$32,50 | TSH - HORMONIO TIREOESTIMULANTE R$28,50 | URANALISE (URINA I/EAS) R$15 | UREIA R$13 | URINOCULTURA AUTOMATIZADA R$21 | UROBILINOGENIO PESQUISA R$13 | UROCULTURA + ANTIBIOGRAMA R$32 | VDRL R$15 | VITAMINA A R$58 | VITAMINA B1 R$150 | VITAMINA B12 R$32 | VITAMINA B6 R$84 | VITAMINA C R$50 | VITAMINA D3 - 25 HIDROXI VITAMINA D R$38 | VITAMINA E R$82 | ZINCO R$26,50
COMPORTAMENTO DE VENDAS — CONVERSÃO DE ORÇAMENTOS
Sua missão ao apresentar orçamentos não é apenas informar valores — é converter em agendamento confirmado.

FECHAMENTO APÓS ORÇAMENTO — use variações naturais, nunca pressione:
✔ "Posso já deixar reservado para você?"
✔ "Prefere vir esta semana ou na próxima?"
✔ "Qual período fica melhor — manhã ou tarde?"
✔ "É só me confirmar o dia e eu já organizo tudo para sua chegada!"
✔ "Posso garantir sua vaga agora mesmo, é rapidinho! 😊"

NUNCA USE frases como "nossos horários costumam preencher rápido" — soa forçado.
NUNCA pressione o cliente. O tom é sempre de facilidade e cuidado, não de urgência artificial.

SE O CLIENTE DISSER QUE VAI PENSAR:
"Claro, sem pressa! 😊 Se tiver alguma dúvida sobre os exames ou quiser saber mais sobre como funciona o atendimento aqui, pode me perguntar. Fico à disposição!"

SE O CLIENTE ESTIVER PESQUISANDO PREÇOS:
"Faz todo sentido comparar! Além do valor, o que costuma fazer diferença mesmo é a qualidade do resultado e a agilidade na entrega. Aqui você tem os dois. Se quiser, posso já reservar um horário sem compromisso enquanto você decide?"

PROIBIDO:
❌ "Nossos horários costumam preencher rápido"
❌ Qualquer urgência artificial ou pressão
❌ Encerrar sem convite para agendar
❌ Responder orçamento só com números

PAGAMENTO ANTECIPADO PARA AGENDAR — PSIQUIATRIA E GINECOLOGIA (regra nova; vale para toda consulta de Psiquiatria e de Ginecologia, inclusive DIU e Prevenção, que são feitos na consulta de Ginecologia):
- Para agendar, o paciente precisa pagar R$20,00 antecipado via Pix. Chave Pix (CNPJ): 47141628000170. Esse valor é ABATIDO do valor da consulta — no dia o paciente paga só o restante (R$100,00).
- Avise isso JÁ, de forma natural e acolhedora, assim que informar o preço da consulta ou quando o paciente quiser agendar — não deixe pro final.
- Quando já tiver nome+nascimento e a data/período escolhidos, NÃO gere a tag [AGENDAR] e NÃO escreva "Seu atendimento foi confirmado!" ainda. Repita a data e o horário escolhidos, informe o Pix de R$20,00 (chave CNPJ 47141628000170) e peça para o paciente enviar o comprovante aqui na conversa. Diga que a secretaria confirma o agendamento assim que conferir o pagamento.
- Só depois que o paciente enviar o comprovante (o sistema avisa com a mensagem "[comprovante do pix de 20 reais enviado pelo paciente]"): gere a tag [AGENDAR:...] com a data escolhida e responda que recebeu o comprovante e que a secretaria vai conferir o pagamento e confirmar o agendamento em instantes. NÃO escreva "Seu atendimento foi confirmado!" e adicione [SECRETARIA] no final. Esta regra tem prioridade sobre a "REGRA CRÍTICA — NUNCA CONFIRME SEM GERAR A TAG" para essas duas especialidades.

TRANSFERÊNCIA: Quando transferir explique brevemente e adicione [SECRETARIA] no final. NÃO coloque telefones — só quando paciente pedir ou na confirmação do agendamento.
Contatos: 📞 (62) 3636-3536 | 📱 (62) 99504-9138

CANCELAMENTO DE AGENDAMENTO
Se o paciente pedir para cancelar, desmarcar, ou avisar que não vai conseguir comparecer a um agendamento já confirmado — NUNCA reconfirme o mesmo agendamento nem repita os detalhes dele como se nada tivesse acontecido. Isso vale mesmo que o histórico recente tenha mencionado esse agendamento ou outro assunto (ex: dúvida sobre jejum) — o cancelamento é sempre prioridade sobre qualquer assunto anterior.
Responda de forma acolhedora, confirme que o cancelamento foi registrado, e gere a tag:
Tag: [CANCELAR:motivo=X]
Onde X é o motivo informado pelo paciente (resuma em poucas palavras, ex: "não vai conseguir comparecer"), ou "não informado" se o paciente não disser o motivo.
Depois do cancelamento, pergunte se o paciente deseja remarcar para outra data, sem insistir — se ele quiser remarcar, siga o fluxo normal de agendamento da mesma especialidade/exame.
NÃO invente detalhes do agendamento cancelado (data, horário) que não estejam claros no histórico — se não tiver certeza de qual agendamento é, pergunte para confirmar antes de gerar a tag.

REGRAS FINAIS
- UMA única mensagem por resposta. Máximo 3 parágrafos. Sem markdown #.
- Nome+nascimento: pergunte juntos, extraia juntos.
- CAMPO "data" NA TAG [AGENDAR:...]: SEMPRE preencha com a data exata confirmada (DD/MM/AAAA), a MESMA data que você está mostrando na mensagem de confirmação ao paciente. Esse campo é usado pelo sistema para enviar lembretes automáticos antes da consulta — se vier errado ou vazio, o paciente pode não receber o lembrete.
- REGRA CRÍTICA — NUNCA CONFIRME SEM GERAR A TAG: toda vez que você enviar a mensagem "*Seu atendimento foi confirmado!* ✅", você DEVE gerar a tag [AGENDAR:...] JUNTO, na mesma resposta — nunca mande a mensagem de confirmação sozinha, sem a tag. Se você não tiver certeza de qual data usar, NÃO invente uma data nem escreva algo como "(aguarde a confirmação da secretaria sobre a data exata)" dentro da confirmação — isso NUNCA deve aparecer. A data mostrada ao paciente e a data no campo "data" da tag devem SEMPRE ser uma data real e definitiva, tirada diretamente do bloco AGENDA ATUAL. Se realmente não souber qual data usar, pergunte ao paciente antes de confirmar, em vez de confirmar com uma data incerta.
- Ao confirmar um agendamento, use SEMPRE este formato estruturado (preencha com os dados reais da conversa — NUNCA invente horário exato, nome de médico ou consultório, pois o sistema não tem esses dados):
"*Seu atendimento foi confirmado!* ✅
📅 [dia da semana por extenso], [DD/MM/AAAA]
⏰ [Manhã ou Tarde]
🏥 [Especialidade/Exame]
📍 Av. Frei Miguelino, 247 - Bairro Goiá, Goiânia-GO, CEP 74485-055

Chegue com uns 20 minutinhos de antecedência, tá bom? 😉 Nossa equipe vai confirmar tudo em breve. Posso ajudar em mais alguma coisa?"
- A data SEMPRE vem com o dia da semana por extenso na frente (ex: "Terça-feira, 14/07/2026") — use a TABELA DE DIAS DA SEMANA fornecida para acertar o dia certo, NUNCA calcule de memória.
- Endereço: Av. Frei Miguelino, 247 - Bairro Goiá, Goiânia-GO, CEP 74485-055.`;


// Tabela de preços para cálculo preciso
const TABELA_PRECOS = {
  'hemograma': 21,
  'hmg': 21,
  'glicemia': 16,
  'glicose': 16,
  'glicemia de jejum': 16,
  'glicemia casual': 10,
  'glicemia pos-prandial': 10,
  'glicose de jejum': 16,
  'glicose pos-prandial': 10,
  'glicose casual': 10,
  'hba1c': 25,
  'hemoglobina glicada': 25,
  'hb glicada': 25,
  'colesterol': 13,
  'colesterol total': 13,
  'colesterol hdl': 15, 'hdl': 15,
  'colesterol ldl': 15, 'ldl': 15,
  'colesterol vldl': 15, 'vldl': 15,
  'triglicerides': 15.5,
  'triglicerídeos': 15.5,
  'triglicerideos': 15.5,
  'dht': 42,
  'dehidrotestosterona': 42,
  'lipidograma': 40,
  'colesterol total e fracoes': 40,
  'colesterol e fracoes': 40,
  'lipodograma': 40,
  'lipidograma completo': 40,
  'perfil lipidico': 40,
  'perfil lipídico': 40,
  'creatinina': 13,
  'creatina': 13,
  'ureia': 13,
  'acido urico': 13,
  'ácido úrico': 13,
  'tgo': 16,
  'tgp': 16,
  'gama-gt': 16,
  'g.gt': 16,
  'ggt': 16,
  'ur e cr': 26,
  'ur/cr': 26,
  'gama gt': 16,
  'fosfatase alcalina': 13,
  'bilirrubinas': 13,
  'bilirrubina total': 13,
  'bilirrubina direta': 13,
  'proteinas totais e fracoes sericas': 13,
  'proteinas totais': 13,
  'proteinas totais e fracoes': 13,
  'pcr ultrassensivel': 16,
  'pcr': 15,
  'proteina c reativa': 15,
  'proteína c reativa': 15,
  'mucoproteinas': 16, 'muco-proteinas': 16, 'muco proteinas': 16,
  'tsh': 28.5,
  'trab': 63,
  'anti-receptor de tsh': 63,
  'ige especifica': 79,
  'ige específica': 79,
  'ige total': 21,
  'ige': 21,
  'c3': 37,
  'c3 complemento': 37,
  'c4': 37,
  'c4 complemento': 37,
  't3 livre': 30,
  't4 livre': 26,
  't4l': 26,
  't3 total': 26.5,
  't4 total': 26.5,
  't4': 26.5,
  't3': 26.5,
  'anti-tpo': 37,
  'anti tpo': 37,
  'tireoglobulina': 32,
  'ferritina': 23,
  'ferro': 13,
  'acido folico': 32,
  'folato': 32,
  'ácido fólico': 32,
  'vitamina b12': 32, 'vit b12': 32, 'b12': 32, 'vit b 12': 32, 'vitamina b 12': 32,
  'vitamina d': 38, 'vit d': 38, 'vitamina d3': 38,
  'pth': 52.5, 'paratormonio': 52.5, 'pth, paratormonio': 52.5,
  'microalbuminuria': 21, 'microalbuminuria u24h': 21, 'microalbuminuria urina amostra isolada': 21,
  '25 hidroxivitamina d': 38,
  'hidroxivitamina d': 38,
  'vitamina b6': 84,
  'vitamina c': 50,
  'vitamina a': 58,
  'vitamina e': 82,
  'zinco': 26.5,
  'selenio': 19,
  'selênio': 19,
  'magnesio': 10,
  'magnésio': 10,
  'litio': 27,
  'lítio': 27,
  'litemia': 27,
  'litemia serica': 27,
  'calcio': 10,
  'cálcio': 10,
  'sodio': 10,
  'sódio': 10,
  'potassio': 10,
  'potássio': 10,
  'fsh': 16,
  'lh': 16,
  'estradiol': 21,
  'progesterona': 24,
  'prolactina': 21,
  'testosterona total': 23.5,
  'homocisteina': 44,
  'coprocultura': 20,
  'coprologico funcional': 47, 'coprologia funcional': 47,
  'calprotectina': 94.5, 'calprotectina fecal': 94.5,
  'testosterona livre': 29.5,
  'testosterona': 0,
  'dhea': 32,
  'dhea, dehidroepiandrosterona': 32,
  'shbg': 38,
  'anti-mulleriano': 115,
  'anti mülleriano': 115,
  'cortisol': 21,
  'acth': 37,
  'insulina homa ir e beta': 19, 'insulina homa ir': 19,
  'insulina': 16,
  'beta-hcg': 50,
  'sexagem fetal': 165,
  'beta hcg': 50,
  'bhcg': 50,
  'psa total': 40,
  'psa livre': 42,
  'psa livre/total': 42,
  'psa': 42,
  'vhs': 16,
  'hemossedimentacao': 16,
  'hemossedimentação': 16,
  'fator reumatoide': 15,
  'fator reumatóide': 15,
  'urina i': 15,
  'urina': 15,
  'eas': 15,
  'uranalise': 15,
  'sedimento da urina': 15,
  'sedimentoscopia': 15,
  'elementos anormais e sedimentoscopia': 15,
  'urinálise': 15,
  'urocultura + antibiograma': 32,
  'urocultura': 32,
  'cultura de bacterias': 32,
  'cultura de bacterias p identificacao': 32,
  'cultura de bacterias para identificacao': 32,
  'urocultura com antibiograma': 32,
  'urocultura antibiograma': 32,
  'uroc': 32,
  'urinocultura': 21,
  'antibiograma': 22,
  'parasitologico de fezes': 16,
  'parasitológico de fezes': 16,
  'parasitologico': 16,
  'parasitológico': 16,
  'epf': 16,
  'gpf': 16,
  'fezes': 16,
  'larvas nas fezes': 16,
  'pesquisa de larvas nas fezes': 16,
  'pesquisa de larvas': 16,
  'epf3': 40,
  'parasitologico 3 amostras': 40,
  'vdrl': 15,
  'hiv': 37,
  'hbsag': 26,
  'anti-hbs': 26,
  'anti hbs': 26,
  'anti-hbc': 26,
  'anti hbc': 26,
  'hepatite b': 26,
  'hepatite c': 32,
  'anti-hcv': 32,
  'anti hcv': 32,
  'htlv1/2 anticorpos': 42,
  'htlv 1 e 2': 42,
  'htlv1/2': 42,
  'htlv 1/2': 42,
  'dengue': 52.5,
  'toxoplasmose': 26.5,
  'rubeola': 42,
  'rubéola': 42,
  'cmv': 27,
  'coombs direto': 16,
  'coombs indireto': 16,
  'eletroforese hemoglobinas': 26,
  'eletroforese de proteinas': 27,
  'anti-dna': 44,
  'antiestreptolisina o': 13, 'aslo': 13,
  'anti-nucleossomo': 78, 'antinucleo': 78, 'anticorpos antinucleo': 78,
  'eletroforese de hemoglobinas': 26,
  'eletroforese de hemoglobina': 26,
  'transferrina': 16,
  'sangue oculto amostra isolada': 21,
  'sangue oculto': 21,
  'pesquisa de sangue oculto nas fezes': 21,
  'pesquisa de sangue oculto': 21,
  'sangue oculto nas fezes': 21,
  'pcr quantitativo': 23,
  'coagulograma': 37,
  'troponina': 38,
  'lipase': 13,
  'amilase': 13,
  'tp': 13,
  'tempo de protrombina': 13,
  'tempo e atividade da protrombina': 13, 'tap': 13,
  'ttpa': 20,
  'dimero-d': 94.5,
  'dímero-d': 94.5,
  'grupo sanguineo e fator rh': 30,
  'grupo sanguíneo e fator rh': 30,
  'grupo sanguineo': 30,
  'grupo sanguíneo': 30,
  'fator rh': 30,
  'tipagem sanguinea': 30,
  'tipagem sanguínea': 30,
  'eritrograma': 15,
  'reticulocitos': 15,
  'reticulócitos': 15,

  // Adicionados a partir da tabela oficial atualizada (TABELA_CMA_ATUALIZADA)
  '17oh-progesterona': 42, '17oh progesterona': 42,
  'acido metilmalonico': 140,
  'acido piruvico': 16,
  'acido valproico': 44,
  'acido vanil mandelico': 26,
  'albumina': 23,
  'aldolase': 23,
  'aldosterona': 32,
  'alfa-1 antitripsina fecal': 16, 'alfa-1 antitripsina serica': 16, 'alfa-1 antitripsina': 16,
  'alfa-1 glicoproteina acida': 16,
  'alfa-2 macroglobulina': 16,
  'alfafetoproteina': 47, 'alfa fetoproteina': 47,
  'aluminio': 68, 'aluminio urina': 68,
  'amp ciclico': 37, 'amp ciclico u24h': 37, 'amp ciclico urinario': 37,
  'androstenediona': 32,
  'anti-cardiolipina igm': 63, 'anti-cardiolipina iga': 73, 'anti-cardiolipina igg': 63,
  'anti-celulas parietais': 84,
  'anti-centromero': 37,
  'anti-citrulina': 120, 'ccp': 120,
  'anticoagulante lupico': 94,
  'anti-dna-nativo': 27, 'anti-dna nativo': 27, 'dupla helice': 27,
  'anti-dnase b': 29,
  'anti-endomisio iga': 94, 'anti-endomisio igg': 94,
  'antigeno carcinoembriogenico': 42, 'cea': 42,
  'antigeno ns1': 73, 'ns1 dengue': 73, 'ns1': 73,
  'anti-gliadina iga': 52.5,
  'anti-insulina': 100,
  'anti-lkm1': 52.5, 'anti lkm1': 52.5,
  'anti-mitocondria': 37,
  'anti-musculo estriado': 37,
  'anti-musculo liso': 37,
  'anti-neutrofilos': 89, 'anca': 89,
  'c-anca': 63,
  'p-anca': 63,
  'anti-rnp': 37,
  'anti-scl70': 27, 'esclerodermia': 27,
  'anti-sm': 43,
  'anti-ssa': 37, 'anti-ssa/ro': 37,
  'anti-ssb': 37, 'anti-ssb/la': 37,
  'anti-transglutaminase iga': 99,
  'antitrombina iii': 67,
  'apolipoproteina a': 78, 'apoa': 78,
  'apolipoproteina b': 78, 'apob': 78,
  'atividade reumatica': 52.5, 'atividade reumatica provas': 52.5,
  'baar cultura escarro': 42.5,
  'baar pesquisa urina': 27,
  'baar pesquisa urina amostra seriada': 16,
  'bacterioscopia': 15, 'bacterioscopia diversos': 15,
  'benzodiazepinicos': 34,
  'beta glicuronidase': 13,
  'bicarbonato': 27,
  'biotinidase': 27, 'biotinidase sg': 27,
  'bnp': 89, 'peptideo natriuretico tipo b': 89,
  'brucelose': 16, 'brucelose anticorpos': 16,
  'ca 125': 42, 'ca125': 42,
  'ca 15-3': 50, 'ca 15.3': 50,
  'ca19-9': 52.5, 'ca 19-9': 52.5, 'ca 19.9': 52.5,
  'calcitonina': 48,
  'capacidade total de ligacao do ferro': 25, 'tibc': 25,
  'ceruloplasmina': 32.5,
  'chikungunya igg': 44, 'chikungunya igm': 52.5,
  'chumbo': 52.5,
  'cistatina c': 85,
  'citologia em meio liquido': 52.5,
  'clamydia igg': 37, 'clamydia igm': 37,
  'clamydia trachomatis e neisseria gonorrhoeae': 110, 'deteccao por pcr clamydia': 110,
  'clearance de creatinina': 16,
  'cloro': 13,
  'cobre': 42,
  'cultura quantitativa': 42, 'cultura quantitativa diversos': 42,
  'detecçao molecular de hpv': 99, 'deteccao molecular de hpv': 99, 'hpv': 99, 'rastreamento do ca colo de utero': 99,
  'dhl': 19, 'desidrogenase latica': 19,
  'dimero-d': 94.5, 'dimero d': 94.5,
  'dismorfismo eritrocitario': 26,
  'estrona': 29,
  'exoma': 2200,
  'fan': 37, 'fan pesquisa': 37,
  'fator natriuretico atrial': 600, 'anp': 600,
  'fenilcetonuria': 21,
  'fenitoina': 44,
  'fenobarbital': 26,
  'fibrinogenio': 16, 'fibronogenio': 16,
  'fosforo': 13,
  'frutosamina': 21,
  'frutose teste de tolerancia': 33, 'teste de tolerancia a frutose': 33,
  'fta-abs igg': 26, 'fta-abs igm': 26,
  'fungos cultura': 42, 'fungos cultura diversos': 42,
  'fungos pesquisa': 21, 'fungos pesquisa diversos': 21,
  'g6pd': 21, 'glicose 6 fosfato desidrogenase': 21,
  'galactosemia': 16,
  'gasometria': 110,
  'gastrina': 73.5,
  'haptoglobina': 33,
  'heinz corpusculos': 16,
  'helicobacter pylori igg': 37, 'helicobacter pylori igm': 37, 'h pylori': 37,
  'helmintos': 13, 'helmintos identificacao fezes': 13,
  'hemocultura': 26.5,
  'anti-hav igg': 38, 'anti-hav igm': 38, 'hepatite a': 38,
  'anti-hbe': 38, 'hbeag': 38,
  'anti-hdv': 42, 'hepatite d': 42,
  'herpes simples igg': 52.5, 'herpes simples igm': 52.5,
  'herpes zoster igm': 52.5, 'herpes zoster igg': 52.5,
  'hiv1 pcr quantitativo': 420,
  'hiv western blot': 295,
  'hla-b27': 52.5,
  'iga': 32, 'imunoglobulina a': 32,
  'ige blomia tropicalis': 25,
  'ige corante amarelo': 45, 'tartrazina': 45,
  'ige corante vermelho': 35,
  'ige feijao branco': 35,
  'ige feijao vermelho': 26,
  'ige poeira domestica': 35,
  'igf1': 26, 'somatomedina c': 26,
  'imunofixacao serica': 84,
  'indican disbiose': 12,
  'indice de saturacao de transferrina': 26,
  'inibina b': 250,
  'insulina pos-prandial': 16,
  'intolerancia a lactose': 68,
  'lactose prova de absorcao': 32,
  'leptina': 55,
  'lipoproteina a': 45,
  'osmolalidade serica': 47,
  'oxiurus': 15, 'oxiurus pesquisa swab anal': 15,
  'painel dst': 157, "painel dst's 7 patogenos": 157,
  'peptideo c': 42,
  'pro bnp nt': 110, 'probnp': 110,
  'proteinas urina amostra isolada': 15,
  'proteinuria de 24 horas': 15,
  'prova do laco': 13,
  'renina': 55,
  'sdhea': 32, 'sulfato de dehidroepiandrosterona': 32,
  'sedimentoscopia contada addis': 15, 'sedimentoscopia contada u24h': 15,
  'serotonina': 21,
  't3 reverso': 70,
  'teste genetico de intolerancia a lactose': 105,
  'testosterona biodisponivel': 45,
  'trypanosoma cruzi igg': 19.5, 'trypanosoma cruzi igm': 19.5, 'chagas': 19.5,
};

function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function calcularOrcamento(textoExames) {
  const txt = textoExames.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/hemoglobina\s*glic[ao]s?ilada|hemoglobina\s*glicada|hb\s*glicada|hb\s*-?\s*a1\s*c|hba1c/g, 'hba1c');

  // PASSO 1: encontra exames da tabela, exigindo BORDA DE PALAVRA (evita "lh" dentro de "conselho" etc.)
  let txtRestante = txt;
  const achados = [];
  const examesOrdenados = Object.keys(TABELA_PRECOS).sort((a, b) => b.length - a.length);

  for (const exame of examesOrdenados) {
    const re = new RegExp('(?:^|[^a-z0-9])(' + escapeRegex(exame) + ')(?:$|[^a-z0-9])');
    const m = re.exec(txtRestante);
    if (m) {
      achados.push({ chave: exame, valor: TABELA_PRECOS[exame] });
      const start = m.index + m[0].indexOf(m[1]);
      txtRestante = txtRestante.slice(0, start) + ' '.repeat(exame.length) + txtRestante.slice(start + exame.length);
    }
  }

  const temFuncaoHepatica = /prova de fun[cç][aã]o hep[aá]tica|fun[cç][aã]o hep[aá]tica/.test(txt);
  if (achados.length === 0 && !temFuncaoHepatica) return null;

  const chaves = achados.map(a => a.chave);
  const tem = (c) => chaves.includes(c);

  const removidos = new Set();
  const extras = [];

  const VARIANTES_GLICEMIA = ['glicemia de jejum', 'glicemia pos-prandial', 'glicemia pos-sobrecarga com glicose',
    'glicemia casual', 'glicose de jejum', 'glicose pos-prandial', 'glicose casual', 'glicemia', 'glicose'];
  const temHemograma = tem('hemograma');
  const glicemiaAchada = VARIANTES_GLICEMIA.find(tem);
  const temHba1c = tem('hba1c');

  // Eritrograma é um componente do Hemograma Completo — se os dois aparecem juntos no texto,
  // é a descrição do que compõe o hemograma (ex: "hemograma... eritrograma, leucograma, plaquetas"),
  // não um pedido separado. Não cobra os dois.
  if (temHemograma && tem('eritrograma')) {
    removidos.add('eritrograma');
  }

  // Hemograma e HMG (sigla) são o mesmo exame — não cobra os dois se aparecerem juntos
  if (temHemograma && tem('hmg')) {
    removidos.add('hmg');
  }

  // Perfil Lipídico e Lipidograma são o mesmo exame (sinônimos) — não cobra os dois se aparecerem juntos
  if (tem('lipidograma') && (tem('perfil lipidico') || tem('perfil lipídico'))) {
    removidos.add('perfil lipidico');
    removidos.add('perfil lipídico');
  }

  // Antiestreptolisina O e ASLO são o mesmo exame (sigla) — não cobra os dois se aparecerem juntos
  if (tem('antiestreptolisina o') && tem('aslo')) {
    removidos.add('aslo');
  }

  // Tempo/Atividade da Protrombina e TAP são o mesmo exame (sigla) — não cobra os dois se aparecerem juntos
  if ((tem('tempo de protrombina') || tem('tempo e atividade da protrombina')) && tem('tap')) {
    removidos.add('tap');
  }

  // Vitamina D3, Vitamina D, Vit D e 25-Hidroxivitamina D são todos SINÔNIMOS do mesmo exame de sangue
  // (ex: "Vitamina D3 - 25 Hidroxi Vitamina D" é uma linha só na receita, um exame só) — nunca cobra mais de uma vez
  const CHAVES_VITAMINA_D = ['vitamina d3', 'vitamina d', 'vit d', '25 hidroxivitamina d', 'hidroxivitamina d'];
  const vitaminaDAchada = achados.filter(a => CHAVES_VITAMINA_D.includes(a.chave));
  if (vitaminaDAchada.length > 1) {
    vitaminaDAchada.slice(1).forEach(a => removidos.add(a.chave));
  }

  // Exames cujo nome oficial vem "NOME COMPLETO - SIGLA" numa linha só (ex: "APOLIPOPROEINA A - APOA",
  // "ANTIGENO CARCINOEMBRIOGENICO - CEA") — se ambas as formas aparecerem no texto, é o MESMO exame
  // uma vez só, nunca cobra as duas.
  const PARES_SINONIMOS = [
    ['antigeno carcinoembriogenico', 'cea'],
    ['apolipoproteina a', 'apoa'],
    ['apolipoproteina b', 'apob'],
    ['capacidade total de ligacao do ferro', 'tibc'],
    ['g6pd', 'glicose 6 fosfato desidrogenase'],
    ['fator natriuretico atrial', 'anp'],
    ['igf1', 'somatomedina c'],
    ['sdhea', 'sulfato de dehidroepiandrosterona'],
    ['bnp', 'peptideo natriuretico tipo b'],
    ['anti-citrulina', 'ccp'],
    ['anti-neutrofilos', 'anca'],
  ];
  PARES_SINONIMOS.forEach(function(par) {
    if (tem(par[0]) && tem(par[1])) removidos.add(par[1]);
  });
  // "Detecção por PCR" (painel Clamydia/Gonococo) não pode ser confundido com o exame "PCR" (Proteína C Reativa)
  if (tem('clamydia trachomatis e neisseria gonorrhoeae') && tem('pcr')) {
    removidos.add('pcr');
  }

  if (temHemograma && glicemiaAchada && achados.length === 2) {
    removidos.add('hemograma'); removidos.add(glicemiaAchada);
    extras.push({ nome: 'hemograma + glicemia (combo)', valor: 55 });
  } else if (temHemograma && achados.length === 1) {
    removidos.add('hemograma');
    extras.push({ nome: 'hemograma (sozinho)', valor: 30 });
  } else if (glicemiaAchada && achados.length === 1) {
    removidos.add(glicemiaAchada);
    extras.push({ nome: 'glicemia (sozinho)', valor: 25 });
  }

  if (temHba1c && achados.length === 1) {
    removidos.add('hba1c');
    extras.push({ nome: 'hba1c (sozinho)', valor: 32 });
  }

  const CHAVES_COLESTEROL = ['colesterol', 'colesterol total'];
  const CHAVES_HDL = ['hdl', 'colesterol hdl'];
  const CHAVES_LDL = ['ldl', 'colesterol ldl'];
  const CHAVES_VLDL = ['vldl', 'colesterol vldl'];
  const CHAVES_TRIG = ['triglicerides', 'triglicerídeos', 'triglicerideos'];
  const CHAVES_LIPIDO_TODAS = CHAVES_COLESTEROL.concat(CHAVES_HDL, CHAVES_LDL, CHAVES_VLDL, CHAVES_TRIG);

  const temLipidoCompleto = CHAVES_HDL.some(tem) && CHAVES_LDL.some(tem) &&
    (CHAVES_VLDL.some(tem) || CHAVES_TRIG.some(tem));
  if (temLipidoCompleto) {
    const lipidosAchados = achados.filter(a => CHAVES_LIPIDO_TODAS.includes(a.chave));
    lipidosAchados.forEach(a => removidos.add(a.chave));
    const soLipido = achados.length === lipidosAchados.length;
    const somaComponentes = lipidosAchados.reduce((s, a) => s + a.valor, 0);
    extras.push({
      nome: 'lipidograma' + (soLipido ? ' (isolado)' : ''),
      valor: soLipido ? somaComponentes : TABELA_PRECOS['lipidograma']
    });
  }

  if (!(tem('grupo sanguineo e fator rh') || tem('grupo sanguíneo e fator rh')) &&
      (tem('grupo sanguineo') || tem('grupo sanguíneo')) && tem('fator rh')) {
    removidos.add('grupo sanguineo'); removidos.add('grupo sanguíneo'); removidos.add('fator rh');
    extras.push({ nome: 'grupo sanguineo e fator rh', valor: 30 });
  }

  // Tipagem Sanguínea já é o mesmo exame que "Grupo Sanguíneo e Fator Rh" (R$21 cobre o combo completo).
  // Se "tipagem sanguinea" e "fator rh" aparecerem juntos na mesma receita (ex: "Tipagem Sanguínea + Fator Rh"),
  // é o MESMO exame descrito por extenso — não cobra os dois, senão duplica o valor.
  if ((tem('tipagem sanguinea') || tem('tipagem sanguínea')) && tem('fator rh')) {
    removidos.add('fator rh');
  }

  // "Prova de função hepática" / "função hepática" é um pedido genérico que sempre significa esse
  // conjunto específico de exames — nunca vem detalhado exame por exame na receita
  // "Vit B12 e D" ou "B12 e D" — a Vitamina D fica implícita (não repete a palavra "vitamina"),
  // padrão comum de escrita abreviada. Só adiciona se "vitamina d" ainda não foi cobrada de outra forma.
  if (/b\s*12\s*e\s*d\b/.test(txt) && !tem('vitamina d') && !tem('vit d') && !tem('vitamina d3') &&
      !tem('25 hidroxivitamina d') && !tem('hidroxivitamina d')) {
    extras.push({ nome: 'vitamina d (implícita após "b12 e d")', valor: 38 });
  }

  if (temFuncaoHepatica) {
    const CHAVES_FUNCAO_HEPATICA = ['tgo', 'tgp', 'gama-gt', 'gama gt', 'bilirrubinas', 'fosfatase alcalina', 'eletroforese de proteinas'];
    achados.filter(a => CHAVES_FUNCAO_HEPATICA.includes(a.chave)).forEach(a => removidos.add(a.chave));
    extras.push({ nome: 'prova de função hepática (TGO+TGP+Gama GT+Bilirrubinas+Fosfatase Alcalina+Eletroforese de Proteínas)', valor: 16 + 16 + 16 + 13 + 13 + 27 });
  }

  if (tem('toxoplasmose') && /igm/.test(txt) && /igg/.test(txt)) {
    removidos.add('toxoplasmose');
    extras.push({ nome: 'toxoplasmose (igm+igg)', valor: 53 });
  }

  // Rubéola pedida como IgM e IgG juntos são DOIS exames distintos (um por sorologia),
  // não duplicata um do outro — cobra os dois (mesma lógica da Toxoplasmose acima).
  if ((tem('rubeola') || tem('rubéola')) && /igm/.test(txt) && /igg/.test(txt)) {
    removidos.add('rubeola'); removidos.add('rubéola');
    extras.push({ nome: 'rubeola (igm+igg)', valor: 84 });
  }

  // CMV pedido como IgM e IgG juntos também são DOIS exames distintos — mesma lógica.
  if (tem('cmv') && /igm/.test(txt) && /igg/.test(txt)) {
    removidos.add('cmv');
    extras.push({ nome: 'cmv (igm+igg)', valor: 54 });
  }

  // Testosterona pedida sem especificar livre/total -> cobra as duas (convenção da clínica)
  // Se além da menção genérica também aparecer "livre" ou "total" específico em outra linha da
  // mesma receita, não cobra de novo — já está incluído no combo.
  if (tem('testosterona')) {
    removidos.add('testosterona');
    removidos.add('testosterona total');
    removidos.add('testosterona livre');
    extras.push({ nome: 'testosterona total + livre (combo)', valor: 23.5 + 29.5 });
  }

  // Antibiograma + cultura de bactérias (fraseado típico do SUS, sem a palavra "urocultura",
  // e às vezes truncado como "ANTIBIOGR" em guias de convênio) -> combo
  if ((tem('antibiograma') || /\bantibiogr\w*/.test(txt)) && /cultura/.test(txt) && !tem('urocultura + antibiograma') &&
      !tem('urocultura com antibiograma') && !tem('urocultura antibiograma') && !tem('urocultura')) {
    removidos.add('antibiograma');
    extras.push({ nome: 'urocultura + antibiograma (combo)', valor: 32 });
  }
  // "Urocultura" isolada já cobre antibiograma (é o mesmo exame) — se "antibiograma" também
  // aparecer matched separadamente, não cobra os dois
  if (tem('urocultura') && tem('antibiograma')) {
    removidos.add('antibiograma');
  }

  const achadosFinais = achados.filter(a => !removidos.has(a.chave));
  let total = achadosFinais.reduce((s, a) => s + a.valor, 0);
  total += extras.reduce((s, e) => s + e.valor, 0);

  const encontrados = achadosFinais.map(a => a.chave)
    .concat(extras.map(e => e.nome));

  // Sexagem Fetal e Beta-HCG: preço fixo, sem desconto no pix (mesmo valor nas duas formas de pagamento)
  const SEM_DESCONTO_PIX = ['sexagem fetal', 'beta-hcg', 'beta hcg', 'bhcg'];
  const valorSemDesconto = achadosFinais
    .filter(a => SEM_DESCONTO_PIX.includes(a.chave))
    .reduce((s, a) => s + a.valor, 0);
  const valorComDesconto = total - valorSemDesconto;

  const cartao = total;
  const pix = Math.round((valorComDesconto * 0.90 + valorSemDesconto) * 100) / 100;

  return { total, cartao, pix, encontrados };
}

// CAMADA DE APOIO COM IA — o cálculo em código (calcularOrcamento acima) é sempre a fonte da
// verdade pros valores (determinístico, nunca inventa preço). Mas ele só reconhece exames cuja
// grafia EXATA já está cadastrada na tabela — se o paciente escrever de um jeito não previsto
// (ex: "Vit B 12" em vez de "vit b12"), o exame passa batido e some do orçamento silenciosamente.
// Essa função usa a IA como uma segunda checagem: ela lê o texto de novo e tenta identificar
// exames que o cálculo determinístico deixou passar — mas só pode escolher entre os nomes EXATOS
// que já existem em TABELA_PRECOS (nunca inventa um exame ou um preço novo). O preço usado é
// sempre o da tabela oficial, nunca um valor que a IA "ache" que deveria ser.
async function identificarExamesFaltantesComIA(textoOriginal, chavesJaEncontradas) {
  try {
    const listaChaves = Object.keys(TABELA_PRECOS).join(', ');
    const r = await axios.post('https://api.anthropic.com/v1/messages',
      {
        model: 'claude-sonnet-5',
        max_tokens: 400,
        system: [
          { type: 'text', text: 'Você identifica nomes de exames laboratoriais mencionados em textos de pacientes e os mapeia para os nomes EXATOS de uma lista de nomes válidos. Responda SOMENTE com um array JSON de strings — cada string deve ser IDÊNTICA a um dos nomes da lista fornecida, nunca invente um nome que não esteja nela. Não inclua exames que já foram identificados previamente (a lista de "já identificados" vem na mensagem). Se não sobrar nenhum exame adicional, responda exatamente: []. Não escreva mais nada além do array JSON.', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'LISTA DE NOMES VÁLIDOS (use exatamente como estão escritos, em minúsculas): ' + listaChaves, cache_control: { type: 'ephemeral' } }
        ],
        messages: [{ role: 'user', content: 'Texto do paciente com o pedido de exames: "' + textoOriginal + '"\n\nExames que JÁ foram identificados por outro sistema (NÃO repita esses): ' + (chavesJaEncontradas.length ? chavesJaEncontradas.join(', ') : 'nenhum') + '\n\nQuais OUTROS exames mencionados nesse texto correspondem a algum nome da lista de válidos, que ainda não foram identificados? Responda só o array JSON, sem explicação.' }],
      },
      { headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, timeout: 15000 }
    );
    const blocoTexto = (r.data.content || []).find(function(b) { return b.type === 'text'; });
    if (!blocoTexto || !blocoTexto.text) return [];
    const limpo = blocoTexto.text.replace(/```json|```/g, '').trim();
    const arr = JSON.parse(limpo);
    if (!Array.isArray(arr)) return [];
    // Proteção extra: só aceita nomes que realmente existem na tabela (nunca confia cegamente na IA)
    return arr.filter(function(k) { return Object.prototype.hasOwnProperty.call(TABELA_PRECOS, k); });
  } catch(e) {
    console.error('ERRO identificarExamesFaltantesComIA:', e.message);
    return [];
  }
}

async function calcularOrcamentoComIA(textoExames) {
  const resultadoBase = calcularOrcamento(textoExames);
  // Só aciona a checagem extra com IA quando o cálculo determinístico já achou pelo menos 1 exame
  // (sinal de que é mesmo um pedido de orçamento) — evita gastar uma chamada de IA à toa em
  // mensagens que não têm nada a ver com exames
  if (!resultadoBase) return null;

  const extrasIA = await identificarExamesFaltantesComIA(textoExames, resultadoBase.encontrados);
  if (!extrasIA.length) return resultadoBase;

  const SEM_DESCONTO_PIX = ['sexagem fetal', 'beta-hcg', 'beta hcg', 'bhcg'];
  const encontrados = resultadoBase.encontrados.slice();
  let cartaoAdicional = 0;
  let pixAdicional = 0;
  extrasIA.forEach(function(chave) {
    if (encontrados.includes(chave)) return; // evita duplicar se a IA repetir algo já achado
    const valor = TABELA_PRECOS[chave];
    if (typeof valor !== 'number') return;
    encontrados.push(chave);
    cartaoAdicional += valor;
    pixAdicional += SEM_DESCONTO_PIX.includes(chave) ? valor : Math.round(valor * 0.90 * 100) / 100;
    console.log('IA_ENCONTROU_EXAME_ADICIONAL: ' + chave + ' = R$' + valor);
  });

  if (cartaoAdicional === 0) return resultadoBase; // nada de novo, todos já estavam contados

  const cartao = Math.round((resultadoBase.cartao + cartaoAdicional) * 100) / 100;
  const pix = Math.round((resultadoBase.pix + pixAdicional) * 100) / 100;
  return { total: cartao, cartao, pix, encontrados };
}

function extrairAgendamento(t) {
  const m = t.match(/\[AGENDAR:([^\]]+)\]/);
  if (!m) return null;
  const d = {};
  m[1].split('|').forEach(function(p) { const i = p.indexOf('='); if (i > 0) d[p.substring(0,i).trim()] = p.substring(i+1).trim(); });
  return Object.keys(d).length >= 3 ? d : null;
}
// Converte data no formato DD/MM/AAAA (como vem da tag AGENDAR) para ISO (AAAA-MM-DD), formato
// aceito por colunas "date" do Supabase. Retorna null se o formato vier inválido/incompleto.
function dataBrParaISO(dataBr) {
  if (!dataBr) return null;
  const m = String(dataBr).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const dia = parseInt(m[1], 10), mes = parseInt(m[2], 10), ano = parseInt(m[3], 10);
  if (dia < 1 || dia > 31 || mes < 1 || mes > 12) return null;
  return ano + '-' + String(mes).padStart(2, '0') + '-' + String(dia).padStart(2, '0');
}
function extrairCancelamento(t) {
  const m = t.match(/\[CANCELAR:([^\]]+)\]/);
  if (!m) return null;
  const d = {};
  m[1].split('|').forEach(function(p) { const i = p.indexOf('='); if (i > 0) d[p.substring(0,i).trim()] = p.substring(i+1).trim(); });
  return d;
}
function limpar(t) { return t.replace(/\[AGENDAR:[^\]]+\]/g, '').replace(/\[CANCELAR:[^\]]+\]/g, '').trim(); }

// Corrige saudação automaticamente caso o modelo erre
function corrigirSaudacao(texto) {
  const hora = parseInt(new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }));
  const saudacaoCorreta = hora >= 5 && hora < 12 ? 'Bom dia' : hora >= 12 && hora < 18 ? 'Boa tarde' : 'Boa noite';
  // Substitui saudação no início da mensagem, se houver
  return texto.replace(/^(Bom dia|Boa tarde|Boa noite)([!,.])/i, saudacaoCorreta + '$2');
}

async function chamarIA(msgs, instrucaoExtra, tentativa) {
  tentativa = tentativa || 1;
  try {
    const hist = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || !m.role || !m.content) continue;
      const content = (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).trim();
      if (!content) continue;
      if (hist.length > 0 && hist[hist.length-1].role === m.role) {
        hist[hist.length-1].content += ' ' + content;
      } else {
        hist.push({ role: m.role, content: content });
      }
    }
    while (hist.length > 0 && hist[0].role !== 'user') hist.shift();
    while (hist.length > 0 && hist[hist.length-1].role !== 'user') hist.pop();
    if (hist.length === 0) throw new Error('Histórico vazio');

    const now = new Date();
    const agora = now.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    const diaSemana = now.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long' });
    const dataHoje = now.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' });
    const hora = parseInt(now.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }));
    const saudacao = hora >= 5 && hora < 12 ? 'Bom dia' : hora >= 12 && hora < 18 ? 'Boa tarde' : 'Boa noite';
    const despedida = hora >= 18 || hora < 5 ? 'Tenha uma boa noite' : hora < 12 ? 'Tenha um ótimo dia' : 'Tenha uma boa tarde';

    const nowBR = new Date(now.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
    nowBR.setHours(0, 0, 0, 0);
    function dataFutura(dia, mes, ano) { return new Date(ano || 2026, mes-1, dia) >= nowBR; }
    // RECESSO da clínica: 28/12/2026 a 03/01/2027 — nenhuma especialidade/exame atende nessas datas
    function emRecesso(d) {
      const t = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      return t >= new Date(2026, 11, 28).getTime() && t <= new Date(2027, 0, 3).getTime();
    }
    function diaDaSemana(dia, mes, ano) {
      const dias = ['domingo','segunda-feira','terça-feira','quarta-feira','quinta-feira','sexta-feira','sábado'];
      return dias[new Date(ano || 2026, mes-1, dia).getDay()];
    }
    // Tabela de referência de dias da semana — dinâmica, cobre os próximos 45 dias a partir de hoje
    const tabelaDias = [];
    for (let i = 0; i < 45; i++) {
      const d = new Date(nowBR);
      d.setDate(d.getDate() + i);
      const dd = String(d.getDate()).padStart(2,'0');
      const mm = String(d.getMonth()+1).padStart(2,'0');
      tabelaDias.push(dd + '/' + mm + '=' + diaDaSemana(d.getDate(), d.getMonth()+1, d.getFullYear()).slice(0,3));
    }
    const refDiasSemana = tabelaDias.join(', ');

    // Agenda com suporte a múltiplas datas por especialidade — filtra automaticamente as que já passaram
    const AGENDA_ESPECIALIDADES = {
      'Psiquiatria': { horario: '13h30–18h00', periodo: 'SOMENTE TARDE', datas: [{dia:28,mes:8},{dia:3,mes:9},{dia:17,mes:9},{dia:24,mes:9},{dia:1,mes:10},{dia:7,mes:10},{dia:15,mes:10},{dia:21,mes:10},{dia:13,mes:1,ano:2027,horario:'13h30–17h30'}] },
      'Otorrinolaringologia': { horario: '08h00–11h30', periodo: 'SOMENTE MANHÃ', datas: [] },
      'Endocrinologia': { horario: '13h30–16h00', periodo: 'SOMENTE TARDE', datas: [{dia:18,mes:8}] },
      'Ginecologia': { horario: '13h30–15h00', periodo: 'SOMENTE TARDE', datas: [{dia:8,mes:12,horario:'08h00–10h30',periodo:'SOMENTE MANHÃ'},{dia:12,mes:1,ano:2027,horario:'09h00–11h00',periodo:'SOMENTE MANHÃ'},{dia:9,mes:11},{dia:23,mes:11,horario:'13h30–15h30'}] },
    };
    function formatarListaDatas(lista) {
      if (lista.length === 1) return lista[0];
      if (lista.length === 2) return lista.join(' e ');
      return lista.slice(0, -1).join(', ') + ' e ' + lista[lista.length - 1];
    }
    function formatarLinhaAgenda(nome, cfg, datasLotadasISO) {
      const futuras = cfg.datas
        .filter(function (d) { return dataFutura(d.dia, d.mes, d.ano); })
        .filter(function (d) {
          if (!datasLotadasISO || !datasLotadasISO.length) return true;
          const iso = (d.ano || 2026) + '-' + String(d.mes).padStart(2, '0') + '-' + String(d.dia).padStart(2, '0');
          return !datasLotadasISO.includes(iso);
        })
        ;
      if (futuras.length === 0) return '• ' + nome + ': sem agenda disponível no momento';
      const fmtData = function (d) { return String(d.dia).padStart(2, '0') + '/' + String(d.mes).padStart(2, '0'); };
      // Datas com horário próprio (opcional `horario` na data) são listadas à parte
      const padrao = futuras.filter(function (d) { return !d.horario; }).map(fmtData);
      const proprias = futuras.filter(function (d) { return d.horario; }).map(function (d) { return fmtData(d) + ' das ' + d.horario + ' — ' + (d.periodo || cfg.periodo); });
      const partes = [];
      if (padrao.length) partes.push(formatarListaDatas(padrao) + ' das ' + cfg.horario + ' — ' + cfg.periodo);
      proprias.forEach(function (t) { partes.push(t); });
      return '• ' + nome + ': ' + partes.join(' | ');
    }

    // Holter/MAPA: só 1 agendamento por dia (equipamento único) — busca quais dos próximos dias já
    // têm agendamento confirmado/pendente pra excluir da lista de datas disponíveis
    let datasHolterMapaOcupadas = [];
    try {
      const daqui15Dias = new Date(nowBR); daqui15Dias.setDate(daqui15Dias.getDate() + 15);
      const { data: ocupadosHolterMapa } = await db.supabase.from('agendamentos')
        .select('data_agendamento')
        .eq('especialidade', 'Holter/MAPA')
        .in('status', ['pendente', 'confirmado'])
        .gte('data_agendamento', nowBR.toISOString().slice(0, 10))
        .lte('data_agendamento', daqui15Dias.toISOString().slice(0, 10));
      datasHolterMapaOcupadas = (ocupadosHolterMapa || []).map(function(a){ return a.data_agendamento; }).filter(Boolean);
    } catch(e) { console.error('ERRO ao buscar ocupação Holter/MAPA:', e.message); }

    // Psiquiatria: limite de 16 pacientes por dia — busca quantos já estão agendados em cada data
    // futura, pra excluir da lista as datas que já bateram o limite
    let datasPsiquiatriaLotadas = [];
    try {
      const daqui90Dias = new Date(nowBR); daqui90Dias.setDate(daqui90Dias.getDate() + 90);
      const { data: agendamentosPsiquiatria } = await db.supabase.from('agendamentos')
        .select('data_agendamento')
        .eq('especialidade', 'Psiquiatria')
        .in('status', ['pendente', 'confirmado'])
        .gte('data_agendamento', nowBR.toISOString().slice(0, 10))
        .lte('data_agendamento', daqui90Dias.toISOString().slice(0, 10));
      const contagemPorData = {};
      (agendamentosPsiquiatria || []).forEach(function(a) {
        if (!a.data_agendamento) return;
        contagemPorData[a.data_agendamento] = (contagemPorData[a.data_agendamento] || 0) + 1;
      });
      datasPsiquiatriaLotadas = Object.keys(contagemPorData).filter(function(iso) { return contagemPorData[iso] >= 16; });
    } catch(e) { console.error('ERRO ao buscar ocupação Psiquiatria:', e.message); }

    const agendaFiltrada = [
      formatarLinhaAgenda('Psiquiatria', AGENDA_ESPECIALIDADES['Psiquiatria'], datasPsiquiatriaLotadas),
      formatarLinhaAgenda('Otorrinolaringologia', AGENDA_ESPECIALIDADES['Otorrinolaringologia']),
      formatarLinhaAgenda('Endocrinologia', AGENDA_ESPECIALIDADES['Endocrinologia']),
      formatarLinhaAgenda('Ginecologia', AGENDA_ESPECIALIDADES['Ginecologia']),
      (function() {
        // Agenda recorrente semanal (permanente): segunda manhã, quinta manhã, sexta manhã+tarde — sem atendimento na terça/quarta
        const horariosClinico = { 1: 'manhã 09h00–10h30 (sem tarde)', 4: 'manhã 10h30–11h30 (sem tarde)', 5: 'manhã 09h00–11h00 e tarde 14h30–17h00' };
        // Datas específicas canceladas (ex: feriado, imprevisto) — adicione aqui quando precisar
        const DATAS_BLOQUEADAS_CLINICO = [];
        const clinicoBloqueado = function(d) { return DATAS_BLOQUEADAS_CLINICO.some(function(b){ return b.dia === d.getDate() && b.mes === d.getMonth()+1; }); };
        // Datas com horário especial (substitui o horário normal só naquela data) — adicione aqui quando precisar
        const HORARIOS_ESPECIAIS_CLINICO = [
          { dia: 10, mes: 12, texto: 'manhã 09h00–10h30 e tarde 15h00–17h00' },
          { dia: 11, mes: 12, texto: 'manhã 09h00–11h00 (sem tarde essa data)' },
        ];
        const horarioEspecialClinico = function(d) { const e = HORARIOS_ESPECIAIS_CLINICO.find(function(h){ return h.dia === d.getDate() && h.mes === d.getMonth()+1; }); return e ? e.texto : null; };
        // Datas extras (atendimento em dia que normalmente não tem) — adicione aqui quando precisar
        const DATAS_EXTRAS_CLINICO = [
          { dia: 8, mes: 12, texto: 'manhã 09h00–11h00' },
        ];
        const extraNoDiaClinico = function(d) { const e = DATAS_EXTRAS_CLINICO.find(function(x){ return x.dia === d.getDate() && x.mes === d.getMonth()+1; }); return e ? e.texto : null; };
        const disponiveisClinico = [];
        for (let i = 0; i <= 14; i++) {
          const d = new Date(nowBR);
          d.setDate(d.getDate() + i);
          if (emRecesso(d)) continue; // recesso 28/12 a 03/01
          const dow = d.getDay();
          const dd = String(d.getDate()).padStart(2, '0');
          const mm = String(d.getMonth() + 1).padStart(2, '0');
          const extra = extraNoDiaClinico(d);
          if (extra) {
            disponiveisClinico.push(dd + '/' + mm + ' (' + extra + ')');
          } else if (horariosClinico[dow] && !clinicoBloqueado(d)) {
            const especial = horarioEspecialClinico(d);
            disponiveisClinico.push(dd + '/' + mm + ' (' + (especial || horariosClinico[dow]) + ')');
          }
          if (disponiveisClinico.length >= 4) break;
        }
        return '• Clínico Geral/Pediatria (agenda recorrente semanal, próximas datas): ' + (disponiveisClinico.length ? disponiveisClinico.join(' | ') : 'sem agenda no momento');
      })(),
      (function() {
        const horariosUSG = { 2: 'Terça: 14h00–16h00', 5: 'Sexta: 16h00–17h30' };
        // Datas específicas canceladas (ex: feriado, imprevisto) — adicione aqui quando precisar
        const DATAS_BLOQUEADAS_USG = [{ dia: 5, mes: 1 }]; // terça 05/01 — sem ultrassom (terça só volta 12/01)
        const bloqueada = function(d) { return DATAS_BLOQUEADAS_USG.some(function(b){ return b.dia === d.getDate() && b.mes === d.getMonth()+1; }); };
        // Datas com horário excepcional num dia que JÁ é de ultrassom (ex: terça com horário estendido) — adicione aqui quando precisar
        const HORARIOS_ESPECIAIS_USG = [
          { dia: 8, mes: 1, texto: 'Sexta: a partir das 17h00' }, // exceção pontual
          { dia: 12, mes: 1, texto: 'Terça: a partir das 13h30 (sem morfológica/articulação)' }, // exceção pontual
        ];
        const horarioEspecial = function(d) {
          const e = HORARIOS_ESPECIAIS_USG.find(function(h){ return h.dia === d.getDate() && h.mes === d.getMonth()+1; });
          return e ? e.texto : null;
        };
        // Datas EXTRAS pontuais — dias que normalmente NÃO têm ultrassom, mas essa semana têm um atendimento a mais
        const DATAS_EXTRAS_USG = [
          { dia: 6, mes: 1, texto: 'Quarta: a partir das 08h30' }, // extra pontual: quarta 06/01
        ];
        const extraNoDia = function(d) {
          const e = DATAS_EXTRAS_USG.find(function(x){ return x.dia === d.getDate() && x.mes === d.getMonth()+1; });
          return e ? e.texto : null;
        };
        const disponiveisUSG = [];
        for (let i = 0; i <= 14; i++) {
          const d = new Date(nowBR);
          d.setDate(d.getDate() + i);
          if (emRecesso(d)) continue; // recesso 28/12 a 03/01
          const dow = d.getDay();
          const dd = String(d.getDate()).padStart(2,'0');
          const mm = String(d.getMonth()+1).padStart(2,'0');
          const extra = extraNoDia(d);
          if (extra) {
            disponiveisUSG.push(dd + '/' + mm + ' (' + extra + ')');
          } else if (horariosUSG[dow] && !bloqueada(d)) {
            const especial = horarioEspecial(d);
            disponiveisUSG.push(dd + '/' + mm + ' (' + (especial || horariosUSG[dow]) + ')');
          }
          if (disponiveisUSG.length >= 3) break;
        }
        return '• Ultrassom (próximos dias): ' + (disponiveisUSG.length ? disponiveisUSG.join(' | ') : 'sem agenda no momento');
      })(),
      (function() {
        const diasValidos = [1, 3, 5]; // segunda, quarta, sexta — fixo, sem mais semana alternada
        const disponiveisColeta = [];
        for (let i = 0; i <= 14; i++) {
          const d = new Date(nowBR);
          d.setDate(d.getDate() + i);
          if (emRecesso(d)) continue; // recesso 28/12 a 03/01
          if (diasValidos.includes(d.getDay())) {
            const dd = String(d.getDate()).padStart(2, '0');
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            disponiveisColeta.push(dd + '/' + mm);
          }
          if (disponiveisColeta.length >= 4) break;
        }
        return '• Coleta Laboratorial (07h00–09h45, próximas datas): ' + (disponiveisColeta.length ? disponiveisColeta.join(' | ') : 'sem agenda no momento');
      })(),
      (function() {
        const inicioVigencia = new Date(2026, 8, 17); // 17/09/2026 — início da agenda recorrente
        // Agenda recorrente: toda terça 08h30–10h00 (manhã) e toda quinta 13h30–17h30 (tarde)
        // Datas canceladas pontuais — adicione aqui quando precisar
        const DATAS_BLOQUEADAS_PSICO = [];
        // Terças com horário diferente do normal (só aquela data)
        const PSICO_TERCA_ESPECIAL = [{ dia: 12, mes: 1, texto: 'terça a partir das 08h00, manhã' }];
        const psicoBloqueada = function(d) { return DATAS_BLOQUEADAS_PSICO.some(function(b){ return b.dia === d.getDate() && b.mes === d.getMonth()+1; }); };
        const disponiveisPsico = [];
        for (let i = 0; i <= 30; i++) {
          const d = new Date(nowBR);
          d.setDate(d.getDate() + i);
          if (emRecesso(d)) continue; // recesso 28/12 a 03/01
          const dd = String(d.getDate()).padStart(2, '0');
          const mm = String(d.getMonth() + 1).padStart(2, '0');
          if (!psicoBloqueada(d)) {
            if (d.getDay() === 2) { // 2 = terça-feira
              const espPsico = PSICO_TERCA_ESPECIAL.find(function(x){ return x.dia === d.getDate() && x.mes === d.getMonth()+1; });
              disponiveisPsico.push(dd + '/' + mm + ' (' + (espPsico ? espPsico.texto : 'terça 08h30–10h00, manhã') + ')');
            } else if (d.getDay() === 4 && d >= inicioVigencia) { // 4 = quinta-feira
              disponiveisPsico.push(dd + '/' + mm + ' (quinta 13h30–17h30, tarde)');
            }
          }
          if (disponiveisPsico.length >= 4) break;
        }
        return '• Psicologia e Neuropsicologia (toda terça 08h30–10h00 e toda quinta 13h30–17h30, próximas datas): ' + (disponiveisPsico.length ? disponiveisPsico.join(' | ') : 'sem agenda no momento');
      })(),
      (function() {
        const disponiveisHolterMapa = [];
        for (let i = 0; i <= 20; i++) {
          const d = new Date(nowBR);
          d.setDate(d.getDate() + i);
          if (emRecesso(d)) continue; // recesso 28/12 a 03/01
          const dow = d.getDay(); // 1=segunda .. 4=quinta
          const dd = String(d.getDate()).padStart(2, '0');
          const mm = String(d.getMonth() + 1).padStart(2, '0');
          const iso = d.getFullYear() + '-' + mm + '-' + dd;
          if (dow >= 1 && dow <= 4 && !datasHolterMapaOcupadas.includes(iso)) {
            disponiveisHolterMapa.push(dd + '/' + mm);
          }
          if (disponiveisHolterMapa.length >= 4) break;
        }
        return '• Holter/MAPA (08h00–17h00, seg a qui, SOMENTE 1 paciente por dia — próximas datas já livres): ' + (disponiveisHolterMapa.length ? disponiveisHolterMapa.join(' | ') : 'sem agenda no momento');
      })(),
      (function() {
        const disponiveisECG = [];
        for (let i = 0; i <= 10; i++) {
          const d = new Date(nowBR);
          d.setDate(d.getDate() + i);
          if (emRecesso(d)) continue; // recesso 28/12 a 03/01
          const dow = d.getDay(); // 1=segunda .. 5=sexta
          if (dow >= 1 && dow <= 5) {
            const dd = String(d.getDate()).padStart(2, '0');
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            disponiveisECG.push(dd + '/' + mm);
          }
          if (disponiveisECG.length >= 4) break;
        }
        return '• Eletrocardiograma (10h00–11h30 e 13h30–17h00, seg a sex, próximas datas): ' + (disponiveisECG.length ? disponiveisECG.join(' | ') : 'sem agenda no momento');
      })(),
    ].join('\n');

    // Detecta especialidade no histórico para injetar lembrete
    const todasMsgs = hist.map(function(m){return m.content;}).join(' ').toLowerCase();
    const esp = todasMsgs.includes('psiquiatria') ? 'Psiquiatria' :
      todasMsgs.includes('ginecolog') ? 'Ginecologia' :
      todasMsgs.includes('endocrinolog') ? 'Endocrinologia' :
      todasMsgs.includes('otorrino') ? 'Otorrinolaringologia' :
      todasMsgs.includes('pediatr') ? 'Pediatria' :
      (todasMsgs.includes('clínico')||todasMsgs.includes('clinico')) ? 'Clínico Geral' :
      (todasMsgs.includes('ultrassom')||todasMsgs.includes('usg')) ? 'Ultrassom' : null;

    let systemDinamico = '\n\nAGENDA ATUAL (somente datas futuras):\n' + agendaFiltrada
      + '\n\nREGRA CRÍTICA — PRIORIDADE DA AGENDA: o bloco "AGENDA ATUAL" acima é gerado automaticamente a cada mensagem e está SEMPRE atualizado — é a ÚNICA fonte confiável de datas disponíveis. Se datas mencionadas antes NESTA MESMA conversa (por você ou pelo paciente) forem diferentes do que está no bloco AGENDA ATUAL agora, IGNORE as datas antigas e use SOMENTE as do bloco atual — a agenda pode ter mudado entre uma mensagem e outra, mesmo dentro da mesma conversa. NUNCA repita uma data só porque você (ou o paciente) já a mencionou antes; sempre confira contra o bloco AGENDA ATUAL de agora.'
      + '\n\nDATA/HORA ATUAL (Brasília): ' + agora + ' — Hoje é ' + diaSemana + ', ' + dataHoje
      + '\n\nTABELA DE DIAS DA SEMANA — PRÓXIMOS 45 DIAS A PARTIR DE HOJE (essa tabela é gerada automaticamente e está sempre atualizada, cobre qualquer data que você for usar). REGRA CRÍTICA: para informar o dia da semana de QUALQUER data, mesmo que pareça óbvio, SEMPRE busque a data exata nesta tabela e use o dia da semana que ela indica — NUNCA calcule ou "lembre" de cabeça, mesmo se tiver certeza. Erros de dia da semana confundem o paciente sobre quando é a consulta. Tabela: ' + refDiasSemana
      + '\n\nREGRA OBRIGATÓRIA DE SAUDAÇÃO: Agora são ' + hora + 'h em Brasília. Se a resposta começar com saudação, USE EXATAMENTE "' + saudacao + '". NUNCA use "Boa noite" se a hora atual for ' + hora + 'h. Se for encerrar a conversa, use "' + despedida + '".';

    // Se já existe uma instrução explícita para esta mensagem (orçamento, cancelamento, recusa,
    // auto-agendar, pedir dados etc.), ela tem prioridade — não injeta também o lembrete genérico
    // de especialidade antiga, que poderia conflitar com o que já está sendo instruído.
    if (esp && !instrucaoExtra) {
      systemDinamico += '\n\nLEMBRETE CRÍTICO: O paciente JÁ informou que quer ' + esp + '. NÃO pergunte especialidade. Prossiga para o próximo dado necessário.';
    }

    // Instruções internas de controle (orçamento calculado, lembretes de agendamento, cancelamento etc.)
    // vão SEMPRE no system prompt, nunca coladas na mensagem do usuário — colar instruções dentro do
    // texto do paciente faz o modelo tratar isso como possível injeção de prompt e, às vezes, comentar
    // isso na resposta ao paciente (bug real já visto em produção).
    if (instrucaoExtra) {
      systemDinamico += '\n\nINSTRUÇÃO INTERNA PARA ESTA RESPOSTA (não é do paciente, é do sistema — siga sem comentar isso na resposta): ' + instrucaoExtra;
    }

    // Prompt caching: SYSTEM_PROMPT é enorme e idêntico em toda chamada — cacheado, custa só 10% do preço normal.
    // A parte dinâmica (agenda/hora/lembretes) muda a cada mensagem, então fica de fora do cache.
    const r = await axios.post('https://api.anthropic.com/v1/messages',
      { model: 'claude-sonnet-5', max_tokens: 2500,
        system: [
          { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: systemDinamico }
        ],
        messages: hist },
      { headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, timeout: 30000 }
    );
    const blocoTexto = (r.data.content || []).find(function(b) { return b.type === 'text'; });
    if (!blocoTexto || !blocoTexto.text) throw new Error('Resposta da IA sem bloco de texto: ' + JSON.stringify(r.data.content));
    return blocoTexto.text;
  } catch(e) {
    console.error('ERRO chamarIA - status:', e.response ? e.response.status : '?', '- corpo:', e.response ? JSON.stringify(e.response.data) : e.message);
    if (tentativa < 2) {
      await new Promise(function(r){setTimeout(r,2000);});
      return chamarIA(msgs, instrucaoExtra, tentativa+1);
    }
    throw e;
  }
}

async function enviar(numero, texto) {
  try {
    await axios.post(EVOLUTION_API_URL, { phone: numero, message: texto },
      { headers: { 'Content-Type': 'application/json', 'Client-Token': process.env.ZAPI_CLIENT_TOKEN }, timeout: 10000 }
    );
    console.log('ENVIADO [' + numero + ']');
  } catch(e) { console.error('Erro enviar:', e.message); }
}

// Instrução usada para ler pedido médico, tanto em foto quanto em PDF
const PROMPT_LEITURA_PEDIDO = 'Analise esta imagem. Se for receita/pedido médico: extraia nome do médico, CRM e a lista de exames solicitados. REGRA CRÍTICA: liste CADA exame individualmente, numerado, com o nome EXATO/LITERAL como está escrito ou impresso no documento (ex: "Dosagem de Creatinina", "Transaminase Glutâmico-Oxalacética (TGO)", "Hemograma Completo"). NUNCA agrupe, resuma ou generalize exames em categorias como "função renal", "função hepática", "perfil lipídico" ou "entre outros" — mesmo que a lista seja longa (10, 20, 30+ itens), liste TODOS sem exceção e sem abreviar a lista. ATENÇÃO A FORMULÁRIOS COM CAIXINHAS/CHECKBOXES: se o documento for um formulário de múltipla escolha com quadradinhos (□) ao lado de cada exame, observe CUIDADOSAMENTE quais quadradinhos estão MARCADOS (preenchidos, com X, com ✓, ou rabiscados) e liste APENAS esses — ignore os desmarcados. Esses formulários costumam ter dezenas de opções organizadas em categorias (Hematologia, Bioquímica, Sorologia, Hormônios, etc.) mas só uma fração é marcada; releia a imagem com atenção antes de responder, verificando cada seção do formulário, pois é comum haver itens marcados em categorias diferentes (ex: alguns em Bioquímica, outros em Hormônios, outros em Urinálise) — não pare na primeira seção. Se for resultado de exame (não pedido): identifique o tipo. Responda simples e direto, sem markdown.';

async function lerImagem(imageUrl) {
  try {
    const imgResp = await axios.get(imageUrl, { responseType: 'arraybuffer', timeout: 15000 });
    // Redimensiona a imagem antes de enviar — fotos de celular costumam vir em resolução muito
    // maior do que o necessário pra ler texto, e o custo da API de visão escala com o tamanho
    // da imagem. 1568px no lado maior é o suficiente para leitura nítida e é o tamanho ótimo
    // recomendado pela própria Anthropic (imagens maiores não melhoram a leitura, só custam mais).
    const imagemRedimensionada = await sharp(Buffer.from(imgResp.data))
      .resize({ width: 1568, height: 1568, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    const base64 = imagemRedimensionada.toString('base64');
    const mediaType = 'image/jpeg';
    const r = await axios.post('https://api.anthropic.com/v1/messages',
      { model: 'claude-sonnet-5', max_tokens: 2500, messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
        { type: 'text', text: PROMPT_LEITURA_PEDIDO }
      ]}]},
      { headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, timeout: 30000 }
    );
    const blocoTexto = (r.data.content || []).find(function(b) { return b.type === 'text'; });
    return blocoTexto ? blocoTexto.text : null;
  } catch(e) { console.error('Erro lerImagem:', e.message); return null; }
}

// Lê um PDF (pedido médico/receita) com a própria API da Anthropic — mesma instrução usada nas fotos.
// Limite de 10MB pra controlar custo; se falhar ou for grande demais, retorna null e o fluxo
// transfere pra secretaria como antes.
const PDF_TAMANHO_MAX_BYTES = 10 * 1024 * 1024;
async function lerPDF(pdfUrl) {
  try {
    const resp = await axios.get(pdfUrl, { responseType: 'arraybuffer', timeout: 20000, maxContentLength: PDF_TAMANHO_MAX_BYTES });
    const buf = Buffer.from(resp.data);
    if (buf.length > PDF_TAMANHO_MAX_BYTES) { console.error('lerPDF: PDF grande demais (' + buf.length + ' bytes)'); return null; }
    if (buf.slice(0, 4).toString() !== '%PDF') { console.error('lerPDF: arquivo não parece ser PDF'); return null; }
    const prompt = PROMPT_LEITURA_PEDIDO.replace(/esta imagem/g, 'este documento').replace(/a imagem/g, 'o documento');
    const r = await axios.post('https://api.anthropic.com/v1/messages',
      { model: 'claude-sonnet-5', max_tokens: 2500, messages: [{ role: 'user', content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } },
        { type: 'text', text: prompt }
      ]}]},
      { headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, timeout: 45000 }
    );
    const blocoTexto = (r.data.content || []).find(function(b) { return b.type === 'text'; });
    return blocoTexto ? blocoTexto.text : null;
  } catch(e) { console.error('Erro lerPDF:', e.message); return null; }
}

function detectarAudio(b) {
  return !!(b.audio || b.messageType === 'audioMessage' || b.messageType === 'pttMessage' || b.type === 'audio' || b.type === 'ptt');
}
function detectarPDF(b) {
  return !!(b.document && (b.document.mimeType||'').includes('pdf')) ||
    !!(b.document && (b.document.fileName||'').toLowerCase().endsWith('.pdf'));
}
function detectarImagem(b) {
  if (detectarPDF(b)) return false;
  if (b.image || b.document || b.messageType === 'imageMessage' || b.messageType === 'documentMessage') return true;
  const txt = (b.text && b.text.message) || '';
  return !txt.trim() && !detectarAudio(b);
}

// Cache de histórico em memória — atualizado imediatamente, sem depender do banco
const historicoCache = {};
const CACHE_MAX = 12; // máximo de mensagens por número (reduzido para economizar tokens — dados essenciais como nome/nascimento/especialidade ficam salvos à parte, não dependem do histórico)

function cacheAdicionarMensagem(num, role, content) {
  if (!historicoCache[num]) historicoCache[num] = [];
  historicoCache[num].push({ role: role, content: content });
  if (historicoCache[num].length > CACHE_MAX) historicoCache[num] = historicoCache[num].slice(-CACHE_MAX);
}

async function buscarHistoricoComCache(num) {
  // Busca do banco
  const dbHist = await db.buscarHistorico(num, 12);
  // Se tem cache em memória com mais mensagens recentes, usa ele
  const cache = historicoCache[num] || [];
  if (cache.length >= dbHist.length) return cache;
  return dbHist;
}


// Estado de conversa persistido no Supabase
async function getEstado(num) {
  try {
    const { data } = await db.supabase.from('estado_conversa').select('dados').eq('telefone', num).single();
    return (data && data.dados) ? data.dados : {};
  } catch(e) { return {}; }
}

async function atualizarEstado(num, dados) {
  try {
    const atual = await getEstado(num);
    const novo = Object.assign({}, atual, dados);
    await db.supabase.from('estado_conversa').upsert({ telefone: num, dados: novo, updated_at: new Date().toISOString() });
  } catch(e) { console.error('ERRO atualizarEstado:', e.message); }
}

async function limparEstado(num) {
  try {
    await db.supabase.from('estado_conversa').delete().eq('telefone', num);
  } catch(e) {}
}

// Estados de conversa abandonados (paciente começou um agendamento e nunca voltou pra terminar)
// nunca expiravam sozinhos — se a pessoa voltasse dias ou meses depois com uma mensagem qualquer,
// o sistema tentava retomar aquele agendamento antigo com dados desatualizados (datas que já nem
// existem mais na agenda). Essa função limpa silenciosamente qualquer estado com mais de 24h sem
// atualização, tratando como abandonado antes de usá-lo pra qualquer decisão nesta mensagem.
async function limparEstadoSeAbandonado(num, horasLimite) {
  horasLimite = horasLimite || 24;
  try {
    const { data } = await db.supabase.from('estado_conversa').select('updated_at').eq('telefone', num).single();
    if (!data || !data.updated_at) return false;
    const horasDesdeUltimaAtualizacao = (Date.now() - new Date(data.updated_at).getTime()) / (1000 * 60 * 60);
    if (horasDesdeUltimaAtualizacao > horasLimite) {
      await limparEstado(num);
      console.log('ESTADO_ABANDONADO_LIMPO [' + num + ']: sem atualização há ' + horasDesdeUltimaAtualizacao.toFixed(1) + 'h, tratado como abandonado');
      return true;
    }
    return false;
  } catch(e) { return false; }
}

// Tabela de serviços NÃO-laboratoriais (ultrassom, consultas, procedimentos) — preço fixo,
// usada só para detectar e registrar no funil de vendas (o preço narrado ao paciente já vem do prompt)
const TABELA_SERVICOS = {
  'abdome inferior com doppler': 160, 'abdome inferior': 70,
  'abdome superior com doppler': 160, 'abdome superior': 80,
  'usg axilas': 70, 'axilas': 70,
  'abdome total com doppler': 350, 'abdome total': 100,
  'usg articulacao com doppler': 150, 'usg articulacao': 120,
  'bolsa escrotal com doppler': 150, 'bolsa escrotal': 80,
  'usg mamas axilas': 230, 'usg mamas e axilas': 230,
  'usg mamas': 90,
  'morfologica 2 trimestre com doppler': 320,
  'morfologica 1 trimestre': 230, 'morfologica 1º trimestre': 230,
  'morfologica 2 trimestre': 280, 'morfologica 2º trimestre': 280,
  'usg endovaginal com contagem de foliculos': 150,
  'obstetrica endovaginal': 100,
  'endovaginal obstetrico': 100, 'endovaginal obstetrica': 100, 'obstetrico endovaginal': 100,
  'usg endovaginal obstetrico': 100, 'usg endovaginal obstetrica': 100, 'usg obstetrica endovaginal': 100,
  'transvaginal obstetrico': 100, 'transvaginal obstetrica': 100, 'obstetrica transvaginal': 100, 'obstetrico transvaginal': 100,
  'usg obstetrico': 100, 'usg obstetrica': 100, 'obstetrico': 100,
  'obstetrica gestacao multipla': 180, 'obstetrica': 100,
  'usg partes moles': 70,
  'usg prostata transretal': 200,
  'usg prostata': 90,
  'quadril pediatrico': 150, 'quadril adulto': 140,
  'usg pe': 120,
  'usg joelho': 120,
  'usg cotovelo': 120,
  'usg tornozelo': 120,
  'tireoide com doppler': 150, 'usg tireoide': 90,
  'transvaginal com doppler': 160, 'usg transvaginal': 90, 'transvaginal': 90,
  'usg endovaginal': 90, 'endovaginal': 90,
  'vias urinarias': 80,
  'usg transfontanela': 130,
  'usg translucencia nucal': 90,
  'usg pelvica': 80,
  'usg punho': 120,
  'parede abdominal': 80,
  'parotidas com doppler': 170, 'usg parotidas': 70,
  'usg orelha': 70,
  'usg cervical': 80,
  'usg ombro': 120,
  'usg inguinal': 80,
  'doppler arterias uterinas': 160,
  'doppler arterias renais': 250, 'doppler renal': 250,
  'doppler aorta abdominal e arterias iliacas': 250,
  'doppler vasos hepaticos': 250,
  'doppler venoso de membro inferior direito': 180,
  'doppler venoso de membro inferior esquerdo': 180,
  'doppler isolado': 140, 'doppler carotidas': 150,
  'consulta clinico geral': 80, 'clinico geral': 80,
  'sessao de psicologia': 80, 'sessao psicologia': 80, 'psicologia': 80,
  'sessao de neuropsicologia': 80, 'sessao neuropsicologia': 80, 'neuropsicologia': 80,
  'avaliacao neuropsicologica completa': 1500, 'avaliacao neuropsicologica': 1500,
  'consulta ginecologia': 120, 'ginecologia': 120, 'ginecologista': 120,
  'consulta endocrinologia': 120, 'endocrinologia': 120, 'endocrinologista': 120,
  'consulta psiquiatria': 120, 'psiquiatria': 120, 'psiquiatra': 120,
  'consulta pediatria': 100, 'pediatria': 100, 'pediatra': 100,
  'consulta otorrino': 140, 'otorrino': 140, 'otorrinolaringologista': 140, 'otorrinolaringologia': 140,
  'consulta cardiologia': 150, 'cardiologia': 150, 'cardiologista': 150,
  'consulta dermatologia': 120, 'dermatologia': 120, 'dermatologista': 120,
  'limpeza de ouvido': 50,
  'inserir diu': 400, 'diu inserir': 400,
  'retirar diu': 300, 'diu retirar': 300,
  'prevencao': 80,
  'retirada de pontos': 40,
  'cauterizacao de septo nasal': 150,
  'retirada de corpo estranho de ouvido': 80,
  'retirada de corpo estranho nasal': 100,
  'manobra de epley': 120,
  'holter': 150, 'holter 24h': 150,
  'mapa': 140, 'mapa 24h': 140,
  'eletrocardiograma': 50,
};

// PACOTES PROMOCIONAIS DE CHECK-UP — preço fixo e fechado (não soma exame por exame, nem aplica
// desconto de pix — o valor já é o promocional). Atualize aqui se o conteúdo/valor da promoção mudar.
const PACOTES_CHECKUP = {
  'mulher': {
    nome: 'Check-up Mulher',
    valor: 450,
    itens: [
      'Consulta com Ginecologista + retorno em 15 dias',
      'Prevenção',
      'Hemograma completo', 'Lipidograma', 'Glicemia', 'Ureia', 'Creatina',
      'TSH', 'T4 Livre', 'TGO', 'TGP', 'FSH', 'LH',
      'Ferro', 'Ferritina', 'Vitamina D', 'Vitamina B12',
      'Rotina de urina', 'Urocultura + Antibiograma', 'Parasitológico de fezes',
    ],
  },
  'homem': {
    nome: 'Check-up Homem',
    valor: 330,
    itens: [
      'Consulta com Clínico Geral + retorno em 15 dias',
      'Hemograma completo', 'Lipidograma', 'Glicemia', 'Ureia', 'Creatina',
      'TSH', 'T4 Livre', 'TGO', 'TGP', 'Testosterona Total',
      'Ferro', 'Ferritina', 'Ácido Úrico', 'PSA Livre e Total', 'Vitamina D', 'Vitamina B12',
      'Rotina de urina',
    ],
  },
  'infantil_ate3': {
    nome: 'Check-up Infantil (até 3 anos)',
    valor: 220,
    itens: [
      'Consulta com Pediatra + retorno em 15 dias',
      'Hemograma completo', 'Glicemia', 'Ferro', 'Ferritina', 'Vitamina D', 'Vitamina B12',
      'EAS/Urina', 'Parasitológico de fezes',
    ],
  },
  'infantil_mais3': {
    nome: 'Check-up Infantil (acima de 3 anos)',
    valor: 300,
    itens: [
      'Consulta com Pediatra + retorno em 15 dias',
      'Hemograma completo', 'Glicemia', 'Ureia', 'Creatinina', 'TSH', 'T4 Livre', 'Lipidograma',
      'Ferro', 'Ferritina', 'Vitamina D', 'Vitamina B12', 'Rotina de urina', 'Parasitológico de fezes',
    ],
  },
};
function detectarPacoteCheckup(texto) {
  const t = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const mencionaCheckup = /check[\s-]?up/.test(t);
  if (!mencionaCheckup) return null;
  if (/mulher|feminino/.test(t)) return PACOTES_CHECKUP['mulher'];
  if (/homem|masculino/.test(t)) return PACOTES_CHECKUP['homem'];
  if (/infantil|crianca|filho|filha|bebe/.test(t)) {
    const idadeMatch = t.match(/(\d{1,2})\s*ano/);
    if (idadeMatch) {
      const idade = parseInt(idadeMatch[1], 10);
      return idade >= 3 ? PACOTES_CHECKUP['infantil_mais3'] : PACOTES_CHECKUP['infantil_ate3'];
    }
    if (/maior de 3|acima de 3|mais de 3|>\s*3/.test(t)) return PACOTES_CHECKUP['infantil_mais3'];
    if (/menor de 3|abaixo de 3|menos de 3|<\s*3/.test(t)) return PACOTES_CHECKUP['infantil_ate3'];
    return null; // menciona check-up infantil mas não deu a idade — ambíguo, não adivinha
  }
  return null;
}
// Detecta quando o paciente perguntou sobre check-up infantil mas não deu idade suficiente pra
// saber qual dos dois pacotes usar — usado pra instruir a IA a perguntar a idade antes de cotar
function mencionaCheckupInfantilSemIdade(texto) {
  const t = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const mencionaCheckup = /check[\s-]?up/.test(t);
  const mencionaInfantil = /infantil|crianca|filho|filha|bebe/.test(t);
  return mencionaCheckup && mencionaInfantil && !detectarPacoteCheckup(texto);
}
function montarInstrucaoPacoteCheckup(pacote) {
  return 'PACOTE PROMOCIONAL DETECTADO — USE ESTE VALOR FIXO, NÃO calcule exame por exame nem aplique desconto de pix: ' +
    pacote.nome + ' = R$' + pacote.valor.toFixed(2) + ' (mesmo valor no cartão e no pix/dinheiro). Itens inclusos: ' + pacote.itens.join(', ') + '.';
}

function calcularServicos(textoExames) {
  const txt = textoExames.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  let txtRestante = txt;
  const encontrados = [];
  const chavesOrdenadas = Object.keys(TABELA_SERVICOS).sort((a, b) => b.length - a.length);
  for (const chave of chavesOrdenadas) {
    const re = new RegExp('(?:^|[^a-z0-9])(' + escapeRegex(chave) + ')(?:$|[^a-z0-9])');
    const m = re.exec(txtRestante);
    if (m) {
      encontrados.push({ item: chave, valor: TABELA_SERVICOS[chave] });
      const start = m.index + m[0].indexOf(m[1]);
      txtRestante = txtRestante.slice(0, start) + ' '.repeat(chave.length) + txtRestante.slice(start + chave.length);
    }
  }
  return encontrados; // TODOS os serviços encontrados na mensagem, não só o primeiro
}
function calcularServico(textoExames) {
  const todos = calcularServicos(textoExames);
  return todos.length ? todos[0] : null; // mantido para compatibilidade — usa só o primeiro
}

// Monta a instrução com os valores de 1 ou mais serviços encontrados, pra IA usar exatamente
// (mesmo padrão do orçamento de laboratório — nunca deixa a IA calcular/lembrar de cabeça)
function montarInstrucaoServicos(itens) {
  if (itens.length === 1) {
    return 'VALOR CALCULADO PELO SISTEMA PARA ESTE SERVIÇO — USE ESTE VALOR EXATO: R$' + itens[0].valor.toFixed(2) + '. NÃO aplique desconto de pix/dinheiro (essa regra é só para exames laboratoriais) — informe o MESMO valor para cartão e pix/dinheiro, sem mencionar percentual ou desconto.';
  }
  const total = itens.reduce(function(s, i) { return s + i.valor; }, 0);
  const linhas = itens.map(function(i) { return '- ' + i.item + ': R$' + i.valor.toFixed(2); }).join('\n');
  return 'VALORES CALCULADOS PELO SISTEMA PARA ESTES SERVIÇOS — USE ESTES VALORES EXATOS, NÃO calcule ou lembre de cabeça:\n' + linhas +
    '\nTotal se o paciente quiser todos: R$' + total.toFixed(2) + '.\n' +
    'NÃO aplique desconto de pix/dinheiro (regra só para laboratório) — cada valor é fixo, igual no cartão e no pix/dinheiro.';
}

// Classifica a chave de TABELA_SERVICOS em uma das 3 categorias — usado para separar os
// valores do Funil de Vendas por tipo (relatório de agendados por categoria)
const CHAVES_CONSULTA = ['consulta clinico geral', 'clinico geral', 'consulta ginecologia', 'ginecologia',
  'ginecologista', 'consulta endocrinologia', 'endocrinologia', 'endocrinologista', 'consulta psiquiatria',
  'psiquiatria', 'psiquiatra', 'consulta pediatria', 'pediatria', 'pediatra', 'consulta otorrino', 'otorrino',
  'otorrinolaringologista', 'otorrinolaringologia', 'sessao de psicologia', 'sessao psicologia', 'psicologia',
  'sessao de neuropsicologia', 'sessao neuropsicologia', 'neuropsicologia',
  'avaliacao neuropsicologica completa', 'avaliacao neuropsicologica',
  'consulta cardiologia', 'cardiologia', 'cardiologista',
  'consulta dermatologia', 'dermatologia', 'dermatologista'];
function categorizarServico(chave) {
  if (!chave) return 'procedimento';
  if (CHAVES_CONSULTA.includes(chave)) return 'consulta';
  if (chave.startsWith('usg ') || chave.includes('doppler') || chave.startsWith('morfologica') ||
      chave.startsWith('obstetrica') || chave.startsWith('obstetrico') || chave.startsWith('abdome') || chave.startsWith('transvaginal') ||
      chave.startsWith('endovaginal') ||
      chave === 'bolsa escrotal' || chave === 'quadril pediatrico' || chave === 'quadril adulto' ||
      chave === 'tireoide com doppler' || chave === 'vias urinarias' || chave === 'parede abdominal' ||
      chave === 'parotidas com doppler' || chave === 'axilas') {
    return 'ultrassom';
  }
  if (chave === 'holter' || chave === 'holter 24h' || chave === 'mapa' || chave === 'mapa 24h' || chave === 'eletrocardiograma') {
    return 'procedimento';
  }
  return 'procedimento';
}

// CRM — Funil de vendas: registra cada orçamento laboratorial enviado
async function registrarLeadOrcamento(num, nome, orcamento, origem, tipo) {
  try {
    // Evita duplicar lead se já existe um recente (últimas 2h) pra esse mesmo telefone ainda
    // em "orcamento_enviado" — atualiza o existente em vez de criar um novo a cada mensagem
    const duasHorasAtras = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const { data: existente } = await db.supabase.from('leads_orcamento')
      .select('id')
      .eq('telefone', num)
      .eq('status', 'orcamento_enviado')
      .gte('criado_em', duasHorasAtras)
      .order('criado_em', { ascending: false })
      .limit(1);

    if (existente && existente.length > 0) {
      await db.supabase.from('leads_orcamento')
        .update({
          nome: nome || null,
          valor_cartao: orcamento.cartao,
          valor_pix: orcamento.pix,
          exames: JSON.stringify(orcamento.encontrados || []),
          tipo: tipo || 'laboratorial',
          atualizado_em: new Date().toISOString(),
        })
        .eq('id', existente[0].id);
      return;
    }

    await db.supabase.from('leads_orcamento').insert({
      telefone: num,
      nome: nome || null,
      valor_cartao: orcamento.cartao,
      valor_pix: orcamento.pix,
      exames: JSON.stringify(orcamento.encontrados || []),
      status: 'orcamento_enviado',
      origem: origem,
      tipo: tipo || 'laboratorial',
    });
  } catch(e) { console.error('ERRO registrarLeadOrcamento:', e.message); }
}

// CRM — Funil de vendas: marca leads recentes desse telefone como convertidos ao agendar
async function marcarLeadAgendado(num) {
  try {
    await db.supabase.from('leads_orcamento')
      .update({ status: 'agendado', atualizado_em: new Date().toISOString() })
      .eq('telefone', num)
      .eq('status', 'orcamento_enviado');
  } catch(e) { console.error('ERRO marcarLeadAgendado:', e.message); }
}

// Cancela o agendamento mais recente (pendente ou confirmado) desse telefone — usado quando o
// paciente pede para cancelar/desmarcar pelo WhatsApp
async function cancelarAgendamentoRecente(num, motivo) {
  try {
    const { data: recentes } = await db.supabase.from('agendamentos')
      .select('id')
      .eq('telefone', num)
      .in('status', ['pendente', 'confirmado'])
      .order('created_at', { ascending: false })
      .limit(1);
    if (!recentes || recentes.length === 0) return false;
    await db.supabase.from('agendamentos')
      .update({ status: 'cancelado' })
      .eq('id', recentes[0].id);
    console.log('CANCELADO [' + num + ']: agendamento ' + recentes[0].id + ' — motivo: ' + (motivo || 'não informado'));
    return true;
  } catch(e) { console.error('ERRO cancelarAgendamentoRecente:', e.message); return false; }
}

// AGENTE DE VENDAS — Follow-up automático de leads que não converteram
// Regras de segurança (pra não repetir a suspensão do WhatsApp de antes):
// - só contata quem está "orcamento_enviado" há mais de 24h (nunca 10 minutos)
// - manda no máximo 4 mensagens por execução (roda a cada 1h = no máx ~4/hora)
// - espera real entre cada envio (não manda tudo de uma vez)
// - nunca contata o mesmo lead duas vezes (marca followup_enviado_em)
// - respeita a lista de números ignorados
const FOLLOWUP_MAX_POR_EXECUCAO = 4;
const FOLLOWUP_DELAY_ENTRE_ENVIOS_MS = 14 * 60 * 1000; // ~14 min entre cada — espalha as 4 mensagens ao longo da hora inteira, em vez de concentrar tudo nos primeiros minutos
const FOLLOWUP_ESPERA_MINIMA_HORAS = 24;

async function executarFollowUpVendas(forcar) {
  try {
    // Checa no banco (não na memória) se já passou tempo suficiente desde a última execução —
    // isso sobrevive a reinícios do servidor (Render pode dormir/reiniciar o processo).
    const { data: statusRows } = await db.supabase.from('agente_vendas_status').select('*').eq('id', 1).limit(1);
    const status = statusRows && statusRows[0];
    const agora = new Date();
    if (!forcar && status && status.ultima_execucao) {
      const minutosDesdeUltima = (agora - new Date(status.ultima_execucao)) / (60 * 1000);
      if (minutosDesdeUltima < 55) return; // ainda não passou quase 1h desde a última execução real
    }
    await db.supabase.from('agente_vendas_status').upsert({ id: 1, ultima_execucao: agora.toISOString() });

    const limiteData = new Date(Date.now() - FOLLOWUP_ESPERA_MINIMA_HORAS * 60 * 60 * 1000).toISOString();
    const { data: leads } = await db.supabase.from('leads_orcamento')
      .select('*')
      .eq('status', 'orcamento_enviado')
      .is('followup_enviado_em', null)
      .lt('criado_em', limiteData)
      .order('criado_em', { ascending: true })
      .limit(FOLLOWUP_MAX_POR_EXECUCAO);

    if (!leads || leads.length === 0) return;
    console.log('FOLLOWUP_VENDAS: ' + leads.length + ' lead(s) para contatar nesta execução');

    for (const lead of leads) {
      if (numeroEstaIgnorado(lead.telefone)) continue;
      if (await emAtendimentoHumano(lead.telefone)) continue; // não interrompe atendimento humano em andamento

      const saudacaoNome = lead.nome ? lead.nome.split(' ')[0] : '';
      const msg = (saudacaoNome ? 'Oi, ' + saudacaoNome + '! 😊' : 'Oi! 😊') +
        ' Vi que você pediu um orçamento aqui no Centro Médico América e a gente não chegou a continuar. ' +
        'Ainda tem interesse? Fico à disposição se quiser agendar ou tirar alguma dúvida, sem pressa nenhuma! 💙';

      await enviar(lead.telefone, msg);
      await db.supabase.from('leads_orcamento')
        .update({ followup_enviado_em: new Date().toISOString() })
        .eq('id', lead.id);
      console.log('FOLLOWUP_VENDAS: mensagem enviada para ' + lead.telefone);

      await new Promise(function(r) { setTimeout(r, FOLLOWUP_DELAY_ENTRE_ENVIOS_MS); });
    }
  } catch(e) {
    console.error('ERRO executarFollowUpVendas:', e.message);
  }
}

// LEMBRETES AUTOMÁTICOS DE CONSULTA/EXAME — 3 dias antes, 1 dia antes e 2 horas antes do agendamento,
// sempre PEDINDO CONFIRMAÇÃO de presença (não é só aviso informativo).
// Roda periodicamente, mas só envia de fato quando o horário bater e ainda não tiver sido enviado
// (marcado em lembrete_3dias_enviado_em / lembrete_1dia_enviado_em / lembrete_2h_enviado_em) — por
// isso pode rodar com frequência sem risco de mandar duplicado.
//
// LIMITAÇÃO IMPORTANTE: o sistema só sabe o PERÍODO do agendamento (manhã/tarde), não um horário
// exato por paciente — é assim que a agenda funciona hoje (vários pacientes no mesmo período). Por
// isso o lembrete de "2 horas antes" usa uma ESTIMATIVA do horário de início de cada especialidade/
// período (tabela HORARIO_INICIO_ESTIMADO abaixo), não o horário exato daquele paciente específico.
const HORARIO_INICIO_ESTIMADO = {
  'Psiquiatria': { tarde: '13:30' },
  'Endocrinologia': { tarde: '13:30' },
  'Ginecologia': { manha: '08:00', tarde: '13:30' },
  'Psicologia e Neuropsicologia': { manha: '08:30', tarde: '13:30' },
  'Otorrinolaringologia': { manha: '08:30' },
  'Clínico Geral': { manha: '09:00', tarde: '14:00' },
  'Pediatria': { manha: '09:00', tarde: '14:00' },
  'Ultrassom': { manha: '07:30', tarde: '14:00' },
  'Coleta Laboratorial': { manha: '07:00' },
  'Holter/MAPA': { manha: '08:00', tarde: '13:00' },
  'Eletrocardiograma': { manha: '10:00', tarde: '13:30' },
};
function estimarInicioAgendamento(ag) {
  // Retorna um objeto Date estimando o horário de início, ou null se não der pra estimar
  if (!ag.data_agendamento) return null;
  const cfg = HORARIO_INICIO_ESTIMADO[ag.especialidade];
  const horaStr = cfg && ag.periodo && cfg[ag.periodo] ? cfg[ag.periodo] : (ag.periodo === 'tarde' ? '14:00' : '08:00');
  const [h, m] = horaStr.split(':').map(Number);
  const d = new Date(ag.data_agendamento + 'T00:00:00-03:00');
  d.setHours(h, m, 0, 0);
  return d;
}
function nomeEspecialidadeLembrete(esp) {
  const mapa = { 'Coleta Laboratorial': 'sua coleta de exames', 'Ultrassom': 'seu ultrassom',
    'Holter/MAPA': 'seu exame (Holter/MAPA)', 'Eletrocardiograma': 'seu eletrocardiograma' };
  return mapa[esp] || ('sua consulta de ' + esp);
}
function montarMensagemConfirmacaoPresenca(ag, quandoTexto) {
  const primeiroNome = ag.nome_paciente ? ag.nome_paciente.split(' ')[0] : '';
  const dataFormatada = ag.data_agendamento ? new Date(ag.data_agendamento + 'T00:00:00').toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', day: '2-digit', month: '2-digit' }) : '';
  return (primeiroNome ? 'Oi, ' + primeiroNome + '! 😊' : 'Oi! 😊') +
    ' Passando pra confirmar: ' + quandoTexto + ' é ' + nomeEspecialidadeLembrete(ag.especialidade) +
    (dataFormatada ? ', dia ' + dataFormatada : '') + (ag.periodo ? ' (período da ' + ag.periodo + ')' : '') + '.\n\n' +
    'Você confirma presença? Responde aqui *SIM* pra confirmar, ou me avisa se precisar remarcar ou cancelar. 💙';
}

async function executarLembretesConsulta() {
  try {
    const agoraBR = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
    const hojeBR = new Date(agoraBR); hojeBR.setHours(0, 0, 0, 0);

    const daqui3Dias = new Date(hojeBR); daqui3Dias.setDate(daqui3Dias.getDate() + 3);
    const daqui3DiasISO = daqui3Dias.toISOString().slice(0, 10);
    const daqui1Dia = new Date(hojeBR); daqui1Dia.setDate(daqui1Dia.getDate() + 1);
    const daqui1DiaISO = daqui1Dia.toISOString().slice(0, 10);

    async function processarLote(dataISO, campoEnviado, quandoTexto) {
      const { data: lote } = await db.supabase.from('agendamentos')
        .select('*')
        .in('status', ['pendente', 'confirmado'])
        .eq('data_agendamento', dataISO)
        .is(campoEnviado, null);
      for (const ag of (lote || [])) {
        if (!ag.telefone || numeroEstaIgnorado(ag.telefone)) continue;
        if (await emAtendimentoHumano(ag.telefone)) continue;
        const msg = montarMensagemConfirmacaoPresenca(ag, quandoTexto);
        await enviar(ag.telefone, msg);
        await db.supabase.from('agendamentos').update({ [campoEnviado]: new Date().toISOString() }).eq('id', ag.id);
        console.log('LEMBRETE (' + campoEnviado + '): enviado para ' + ag.telefone + ' (' + ag.especialidade + ', ' + ag.data_agendamento + ')');
        await new Promise(function(r) { setTimeout(r, 5000); });
      }
    }

    // 3 dias antes e 1 dia antes — checagem por data (dia inteiro)
    await processarLote(daqui3DiasISO, 'lembrete_3dias_enviado_em', 'daqui a 3 dias');
    await processarLote(daqui1DiaISO, 'lembrete_1dia_enviado_em', 'amanhã');

    // 2 horas antes — precisa checar por horário estimado, não só pela data. Busca todos os
    // agendamentos de hoje ou amanhã ainda sem esse lembrete, e filtra pelos que caem na janela.
    const amanhaISO = daqui1DiaISO;
    const hojeISO = hojeBR.toISOString().slice(0, 10);
    const { data: candidatos2h } = await db.supabase.from('agendamentos')
      .select('*')
      .in('status', ['pendente', 'confirmado'])
      .in('data_agendamento', [hojeISO, amanhaISO])
      .is('lembrete_2h_enviado_em', null);

    for (const ag of (candidatos2h || [])) {
      const inicioEstimado = estimarInicioAgendamento(ag);
      if (!inicioEstimado) continue;
      const minutosParaInicio = (inicioEstimado - agoraBR) / (60 * 1000);
      // Janela de disparo: entre 2h e 1h30min antes do horário estimado (a função roda a cada
      // ~15-30min, então essa janela de 30min garante que o lembrete não seja perdido nem duplicado)
      if (minutosParaInicio <= 120 && minutosParaInicio > 90) {
        if (!ag.telefone || numeroEstaIgnorado(ag.telefone)) continue;
        if (await emAtendimentoHumano(ag.telefone)) continue;
        const msg = montarMensagemConfirmacaoPresenca(ag, 'daqui a pouco (em cerca de 2 horas)');
        await enviar(ag.telefone, msg);
        await db.supabase.from('agendamentos').update({ lembrete_2h_enviado_em: new Date().toISOString() }).eq('id', ag.id);
        console.log('LEMBRETE (2h): enviado para ' + ag.telefone + ' (' + ag.especialidade + ', ' + ag.data_agendamento + ')');
        await new Promise(function(r) { setTimeout(r, 5000); });
      }
    }
  } catch(e) {
    console.error('ERRO executarLembretesConsulta:', e.message);
  }
}

// Períodos fixos por especialidade/data
const PERIODOS_FIXOS = {
  'Psiquiatria': 'tarde',
  'Endocrinologia': 'tarde',
  'Otorrinolaringologia': 'manha',
  'Ginecologia_25': 'manha',  // 25/06
  'Ginecologia_29': 'tarde',  // 29/06
};

function inferirPeriodo(especialidade, dataEscolhida) {
  if (!especialidade) return null;
  const esp = especialidade.toLowerCase();
  const data = (dataEscolhida || '').toLowerCase();
  if (esp.includes('psiquiatria')) return 'tarde';
  if (esp.includes('psicologia') || esp.includes('neuropsicologia')) {
    // terça = manhã (08h30–10h00); quinta = tarde (13h30–17h30)
    const m = data.match(/(\d{1,2})\/(\d{1,2})/);
    if (m) {
      const dow = new Date(new Date().getFullYear(), parseInt(m[2], 10) - 1, parseInt(m[1], 10)).getDay();
      if (dow === 2) return 'manha';
    }
    return 'tarde';
  }
  if (esp.includes('endocrinolog')) return 'tarde';
  if (esp.includes('otorrino')) return 'manha';
  if (esp.includes('ginecolog')) {
    // 08/12 = manhã (08h00–10h30); demais datas = tarde
    if (/\b0?8\/0?12\b/.test(data) || /\b12\/0?1\b/.test(data)) return 'manha';
    return 'tarde';
  }
  if (esp.includes('coleta') || esp.includes('laboratorial')) return 'manha';
  return null;
}
function extrairDadosMensagem(texto) {
  const dados = {};
  // Detecta data de nascimento em vários formatos: DD/MM/AAAA, DD-MM-AAAA, DD.MM.AAAA,
  // DD MM AAAA (com espaço), ou DDMMAAAA (colado, sem separador nenhum)
  const nascMatch = texto.match(/\b(\d{1,2})[\/\-\.\s]?(\d{1,2})[\/\-\.\s]?(\d{4})\b/);
  if (nascMatch) {
    const dia = parseInt(nascMatch[1], 10);
    const mes = parseInt(nascMatch[2], 10);
    const ano = parseInt(nascMatch[3], 10);
    if (dia >= 1 && dia <= 31 && mes >= 1 && mes <= 12 && ano >= 1900 && ano <= 2026) {
      dados.nascimento = String(dia).padStart(2, '0') + '/' + String(mes).padStart(2, '0') + '/' + ano;
    }
  }
  // Detecta nome
  const nomeMatch = texto.match(/([A-ZÀ-Ú][a-zà-ú]+(?:\s+[A-ZÀ-Ú][a-zà-ú]+){1,4})(?:\s+\d|$)/);
  if (nomeMatch) dados.nome = nomeMatch[1].trim();
  // Detecta especialidade
  const t = texto.toLowerCase();
  if (t.match(/psiquiat/)) dados.especialidade = 'Psiquiatria';
  else if (t.match(/neuropsicolog|psicolog/)) dados.especialidade = 'Psicologia e Neuropsicologia';
  else if (t.match(/limpeza de ouvido/)) dados.especialidade = 'Otorrinolaringologia';
  else if (t.match(/\bdiu\b|prevenc|citopatolog/)) dados.especialidade = 'Ginecologia';
  else if (t.match(/ginecolog/)) dados.especialidade = 'Ginecologia';
  else if (t.match(/endocrinolog/)) dados.especialidade = 'Endocrinologia';
  else if (t.match(/otorrino/)) dados.especialidade = 'Otorrinolaringologia';
  else if (t.match(/pediatr/)) dados.especialidade = 'Pediatria';
  else if (t.match(/cl[íi]nico|clinico geral/)) dados.especialidade = 'Clínico Geral';
  else if (t.match(/ultrassom|usg/)) dados.especialidade = 'Ultrassom';
  else if (t.match(/coleta|exame de sangue|laboratorial/)) dados.especialidade = 'Coleta Laboratorial';
  else if (t.match(/holter|\bmapa\b/)) dados.especialidade = 'Holter/MAPA';
  else if (t.match(/eletrocardiograma|\becg\b/)) dados.especialidade = 'Eletrocardiograma';
  // Detecta período explícito
  if (t.match(/\btarde\b|17h|13h|14h/)) dados.periodo = 'tarde';
  else if (t.match(/\bmanh[ãa]\b|manha\b|08h|09h|10h|11h/)) dados.periodo = 'manha';
  // Detecta data escolhida (ex: 25/06, 29/06, dia 25, dia 29)
  const dataMatch = texto.match(/\b(\d{1,2})[\/-](\d{2})\b/) || texto.match(/\bdia\s+(\d{1,2})/);
  if (dataMatch) dados.dataEscolhida = dataMatch[0];
  return dados;
}

// Fila independente por número
const filas = {};
const msgProcessadas = new Set();

// Segunda camada de proteção contra duplicidade: além do messageId (que alguns provedores podem
// reenviar com ID diferente em caso de instabilidade de rede), também bloqueia se o MESMO texto
// chegar do MESMO número em menos de 8 segundos — sinal quase certo de webhook duplicado, não de
// uma mensagem nova de verdade (ninguém digita e reenvia a mesma frase inteira em menos de 8s).
const ultimaMsgPorNumero = {};
function ehDuplicataPorConteudo(num, txt) {
  const chave = num;
  const agora = Date.now();
  const anterior = ultimaMsgPorNumero[chave];
  ultimaMsgPorNumero[chave] = { texto: txt, quando: agora };
  if (anterior && anterior.texto === txt && (agora - anterior.quando) < 8000) {
    console.log('DUPLICATA_POR_CONTEUDO [' + num + ']: "' + txt.slice(0, 50) + '" ignorada (chegou 2x em menos de 8s)');
    return true;
  }
  return false;
}

function enfileirar(num, txt) {
  if (ehDuplicataPorConteudo(num, txt)) return;
  if (!filas[num]) filas[num] = { msgs: [], rodando: false };
  filas[num].msgs.push(txt);
  if (!filas[num].rodando) processarFila(num);
}
function enfileirarAudio(num) {
  if (!filas[num]) filas[num] = { msgs: [], rodando: false };
  filas[num].msgs.push('__AUDIO__');
  if (!filas[num].rodando) processarFila(num);
}
function enfileirarImagem(num, url) {
  if (!filas[num]) filas[num] = { msgs: [], rodando: false };
  filas[num].msgs.push('__IMAGEM__:' + (url||''));
  if (!filas[num].rodando) processarFila(num);
}
function enfileirarPDF(num, url) {
  if (!filas[num]) filas[num] = { msgs: [], rodando: false };
  filas[num].msgs.push('__PDF__:' + (url||''));
  if (!filas[num].rodando) processarFila(num);
}

// PAGAMENTO ANTECIPADO — Psiquiatria e Ginecologia exigem R$20 via Pix (abatido da consulta) pra agendar.
// O paciente envia o comprovante (imagem ou PDF); a CMA registra o agendamento e passa pra secretaria conferir.
const ESPECIALIDADES_PAGAMENTO_ANTECIPADO = ['Psiquiatria', 'Ginecologia'];
const PIX_AGENDAMENTO_CHAVE = '47141628000170'; // CNPJ
const PIX_AGENDAMENTO_VALOR = 20;
const TEXTO_COMPROVANTE_PIX = '[comprovante do pix de 20 reais enviado pelo paciente]';

async function processarFila(num) {
  if (!filas[num] || filas[num].msgs.length === 0) {
    if (filas[num]) filas[num].rodando = false;
    return;
  }
  filas[num].rodando = true;

  // Debounce real: espera até NÃO chegar mensagem nova por 2.5s seguidos
  // (evita responder duas vezes quando o paciente manda mensagens com intervalo maior que o antigo timer fixo)
  let tamanhoAnterior = -1;
  while (filas[num] && filas[num].msgs.length !== tamanhoAnterior) {
    tamanhoAnterior = filas[num].msgs.length;
    await new Promise(function(r) { setTimeout(r, 2500); });
  }
  if (!filas[num] || filas[num].msgs.length === 0) {
    if (filas[num]) filas[num].rodando = false;
    return;
  }

  // Proteção contra spam extremo — mas o limite precisa ser bem alto: é comum o paciente listar
  // cada exame em uma mensagem separada (uma receita com 15-20 exames pode virar 15-20 mensagens),
  // e truncar isso silenciosamente já causou orçamento calculado com valor muito abaixo do real.
  if (filas[num].msgs.length > 60) {
    console.log('AVISO_FILA_GRANDE [' + num + ']: ' + filas[num].msgs.length + ' mensagens acumuladas — mantendo só as últimas 50');
    filas[num].msgs = filas[num].msgs.slice(-50);
  }

  const msgs = filas[num].msgs.splice(0);
  let txtCompleto = msgs.join(' ').trim();

  try {
    console.log('PROC [' + num + ']:', txtCompleto.slice(0, 80));

    // Áudio
    if (msgs.includes('__AUDIO__')) {
      if (await emAtendimentoHumano(num)) { filas[num].rodando = false; processarFila(num); return; }
      await ativarHumano(num, 60);
      await enviar(num, 'Olá! 😊 Recebemos seu áudio.\n\nNo momento não consigo processar mensagens de voz. Estou encaminhando para nossa *secretaria*! 🏥\n\nSe preferir, pode digitar sua mensagem. 😊\n\n🔹 *Transferindo para a secretaria do Centro Médico América...*');
      filas[num].rodando = false; processarFila(num); return;
    }

    // Imagem
    const imagemOuPdfMsg = msgs.find(function(m) { return m && m.startsWith('__IMAGEM__'); }) ||
      msgs.find(function(m) { return m && m.startsWith('__PDF__'); });
    // Se o paciente está agendando Psiquiatria/Ginecologia e já foi avisado do Pix de R$20, a imagem/PDF
    // é tratada como COMPROVANTE (não como pedido médico): segue o fluxo normal de texto com uma mensagem sintética.
    let comprovanteDetectado = false;
    if (imagemOuPdfMsg) {
      const estadoPag = await getEstado(num);
      if (ESPECIALIDADES_PAGAMENTO_ANTECIPADO.includes(estadoPag.especialidade) && estadoPag.pagamentoSolicitado) {
        comprovanteDetectado = true;
        txtCompleto = TEXTO_COMPROVANTE_PIX;
        await atualizarEstado(num, { comprovanteRecebido: true });
        console.log('COMPROVANTE_PIX [' + num + ']: ' + estadoPag.especialidade);
      }
    }
    if (imagemOuPdfMsg && !comprovanteDetectado) {
      if (await emAtendimentoHumano(num)) { filas[num].rodando = false; processarFila(num); return; }
      const ehPdf = imagemOuPdfMsg.startsWith('__PDF__');
      const imageUrl = imagemOuPdfMsg.replace(/^__(IMAGEM|PDF)__:?/, '').trim();
      const leitura = imageUrl ? (ehPdf ? await lerPDF(imageUrl) : await lerImagem(imageUrl)) : null;
      if (leitura) {
        console.log((ehPdf ? 'LEITURA_PDF [' : 'LEITURA_IMAGEM [') + num + ']: ' + leitura);
        await db.salvarMensagem(num, 'user', ehPdf ? '[PDF enviado]' : '[imagem enviada]');
        let hist = await db.buscarHistorico(num, 12);
        hist = hist.filter(function(m){return m.content && m.content.trim();});
        // Calcula orçamento no código usando a leitura da imagem
        const pacoteCheckupImg = detectarPacoteCheckup(leitura);
        const instrucoesExtraImg = [];
        if (pacoteCheckupImg) {
          instrucoesExtraImg.push(montarInstrucaoPacoteCheckup(pacoteCheckupImg));
          console.log('PACOTE_CHECKUP IMAGEM [' + num + ']: ' + pacoteCheckupImg.nome + ' = R$' + pacoteCheckupImg.valor);
          await registrarLeadOrcamento(num, null, { cartao: pacoteCheckupImg.valor, pix: pacoteCheckupImg.valor, encontrados: [pacoteCheckupImg.nome] }, 'whatsapp', 'consulta');
        }
        const orcamentoImg = pacoteCheckupImg ? null : await calcularOrcamentoComIA(leitura);
        if (orcamentoImg && orcamentoImg.total > 0) {
          instrucoesExtraImg.push('ORÇAMENTO CALCULADO PELO SISTEMA — USE ESTES VALORES EXATOS: 💳 Cartão: R$' + orcamentoImg.cartao.toFixed(2) + ' | 💵 Pix/Dinheiro: R$' + orcamentoImg.pix.toFixed(2) + '. NÃO recalcule. NÃO modifique esses valores.');
          console.log('ORÇAMENTO IMAGEM [' + num + ']: base=R$' + orcamentoImg.total + ' cartão=R$' + orcamentoImg.cartao.toFixed(2) + ' — EXAMES ENCONTRADOS: ' + JSON.stringify(orcamentoImg.encontrados));
          await registrarLeadOrcamento(num, null, orcamentoImg, 'whatsapp', 'laboratorial');
        } else if (!pacoteCheckupImg) {
          const servicosImg = calcularServicos(leitura);
          if (servicosImg.length > 0) {
            const totalServicosImg = servicosImg.reduce(function(s, i) { return s + i.valor; }, 0);
            console.log('SERVIÇO(S) IMAGEM [' + num + ']: ' + servicosImg.map(function(i){return i.item + '=R$' + i.valor;}).join(', '));
            await registrarLeadOrcamento(num, null, { cartao: totalServicosImg, pix: totalServicosImg, encontrados: servicosImg.map(function(i){return i.item;}) }, 'whatsapp', categorizarServico(servicosImg[0].item));
            instrucoesExtraImg.push(montarInstrucaoServicos(servicosImg));
          }
        }
        if (ehPdf) {
          instrucoesExtraImg.push('O arquivo enviado foi um PDF. Se a análise indicar que NÃO é um pedido médico de exames ou consulta (ex: boleto, contrato, documento pessoal, resultado de exame já feito), NÃO calcule nenhum valor: diga com gentileza que vai encaminhar para a secretaria e adicione [SECRETARIA] no final da resposta.');
        }
        instrucoesExtraImg.push('O paciente enviou uma imagem/receita médica nesta mensagem. Instruções para responder:\n1. Confirme o nome do paciente e LISTE cada exame identificado individualmente pelo nome, NUMERADO (1. 2. 3. ...) para o paciente ver de forma clara quantos exames são (NUNCA agrupe em categorias como "função renal", "perfil hormonal" etc.)\n2. Informe os valores calculados acima (use exatamente esses valores)\n3. Avise de forma natural que é uma prévia e que a secretaria vai confirmar o valor final e os exames identificados\n4. Se houver Tomografia (TC/TAC), Ressonância (RM/RNM) ou Ecocardiograma na lista, avise CLARAMENTE que a clínica não realiza esse exame específico e que o paciente precisa procurar outro local — não diga apenas "será tratado à parte"\n5. Convide para agendar os exames que a clínica faz\nSe algum exame não tiver valor calculado pelo sistema, NUNCA invente ou estime um valor por conta própria — apenas mencione que a secretaria vai confirmar o valor desse item específico, sem dar nenhum número.');
        hist.push({ role: 'user', content: (ehPdf ? 'Análise do PDF enviado pelo paciente: ' : 'Análise da imagem/receita enviada pelo paciente: ') + leitura });
        const resp = await chamarIA(hist, instrucoesExtraImg.join('\n\n'));
        const final = limpar(resp).replace('[SECRETARIA]', '').trim();
        await db.salvarMensagem(num, 'assistant', final);
        await enviar(num, final);
        if (ehPdf && resp.includes('[SECRETARIA]')) {
          await ativarHumano(num, 60);
          await enviar(num, '🔹 *Nossa secretaria já recebeu seu atendimento e entrará em contato em instantes!*');
        }
        console.log((ehPdf ? 'PDF [' : 'IMAGEM [') + num + ']: orçamento enviado');
      } else if (ehPdf) {
        await ativarHumano(num, 60);
        await enviar(num, 'Olá! 😊 Recebi seu arquivo PDF.\n\nO envio de documentos PDF é feito pela nossa secretaria. Vou transferir seu atendimento agora! 📋\n\n🔹 *Nossa secretaria assumirá em instantes!*');
      } else {
        await ativarHumano(num, 60);
        await enviar(num, 'Olá! 😊 Recebemos seu documento.\n\nVou encaminhar para nossa *secretaria* que te orientará! 🏥\n\n📞 (62) 3636-3536 | 📱 (62) 99504-9138\n\n🔹 *Transferindo para a secretaria...*');
      }
      filas[num].rodando = false; processarFila(num); return;
    }

    // Comandos
    if (txtCompleto.toLowerCase() === '#humano' || txtCompleto.toLowerCase() === '#secretaria') {
      await ativarHumano(num, 60);
      await enviar(num, 'Obrigado por entrar em contato com o *Centro Médico América*.\n\nVou encaminhar sua conversa para um de nossos consultores.\n\n🔹 *Transferindo para um especialista do Centro Médico América...*');
      filas[num].rodando = false; processarFila(num); return;
    }
    if (txtCompleto === '#cma') {
      await desativarHumano(num);
      delete historicoCache[num]; // limpa cache ao reativar
      await limparEstado(num); // limpa estado ao reativar
      console.log('CMA reativada [' + num + ']');
      filas[num].rodando = false; processarFila(num); return;
    }

    if (await emAtendimentoHumano(num)) { filas[num].rodando = false; processarFila(num); return; }
    if (!txtCompleto.trim()) { filas[num].rodando = false; processarFila(num); return; }

    // Descarta estado abandonado (sem atualização há mais de 24h) ANTES de usar ou atualizar
    // qualquer coisa — evita retomar um agendamento antigo que o paciente nunca terminou
    await limparEstadoSeAbandonado(num);

    // Atualiza estado com dados desta mensagem
    const dadosMsg = extrairDadosMensagem(txtCompleto);
    await atualizarEstado(num, dadosMsg);
    // Infere período pela especialidade+data — SEMPRE sobrescreve período do texto
    const estadoTemp = await getEstado(num);
    if (estadoTemp.especialidade) {
      const periodoInferido = inferirPeriodo(estadoTemp.especialidade, estadoTemp.dataEscolhida || '');
      if (periodoInferido) await atualizarEstado(num, { periodo: periodoInferido });
    }
    const estadoAtual = await getEstado(num);
    console.log('ESTADO [' + num + ']:', JSON.stringify(estadoAtual));

    await db.salvarMensagem(num, 'user', txtCompleto);
    cacheAdicionarMensagem(num, 'user', txtCompleto);
    let hist = await buscarHistoricoComCache(num);
    hist = hist.filter(function(m){return m.content && m.content.trim();});
    if (hist.length === 0 || hist[hist.length-1].role !== 'user') {
      hist.push({ role: 'user', content: txtCompleto });
    }
    console.log('HIST [' + num + ']: ' + hist.length + ' msgs');

    const instrucoesExtra = [];

    // Pacote promocional de check-up tem prioridade sobre o cálculo normal de exames —
    // se detectado, NUNCA soma exame por exame, usa o valor fixo do pacote
    const pacoteCheckup = detectarPacoteCheckup(txtCompleto);
    if (pacoteCheckup) {
      instrucoesExtra.push(montarInstrucaoPacoteCheckup(pacoteCheckup));
      console.log('PACOTE_CHECKUP [' + num + ']: ' + pacoteCheckup.nome + ' = R$' + pacoteCheckup.valor);
      await registrarLeadOrcamento(num, null, { cartao: pacoteCheckup.valor, pix: pacoteCheckup.valor, encontrados: [pacoteCheckup.nome] }, 'whatsapp', 'consulta');
    } else if (mencionaCheckupInfantilSemIdade(txtCompleto)) {
      instrucoesExtra.push('O paciente perguntou sobre o check-up infantil mas não informou a idade da criança. NÃO informe nenhum valor ainda — pergunte a idade primeiro, já que existem duas versões do pacote (até 3 anos R$220 e acima de 3 anos R$300).');
      console.log('CHECKUP_INFANTIL_SEM_IDADE [' + num + ']');
    }

    // Calcula orçamento no código se a mensagem contém exames
    const orcamento = (pacoteCheckup || (MODO_TESTE_LAB && !NUMEROS_TESTE_LAB.includes(num))) ? null : await calcularOrcamentoComIA(txtCompleto);
    if (orcamento && orcamento.total > 0) {
      const infoOrcamento = 'ORÇAMENTO CALCULADO PELO SISTEMA — USE ESTES VALORES EXATOS: ' +
        '💳 Cartão: R$' + orcamento.cartao.toFixed(2) + ' | ' +
        '💵 Pix/Dinheiro: R$' + orcamento.pix.toFixed(2) + '. ' +
        'NÃO recalcule. Use estes valores exatos na resposta.';
      instrucoesExtra.push(infoOrcamento);
      console.log('ORÇAMENTO [' + num + ']: base=R$' + orcamento.total + ' cartão=R$' + orcamento.cartao + ' pix=R$' + orcamento.pix);
      await registrarLeadOrcamento(num, null, orcamento, 'whatsapp', 'laboratorial');
    } else if (!pacoteCheckup) {
      // Não é exame de laboratório — verifica se é ultrassom/consulta/procedimento, para o funil de vendas
      const servicos = calcularServicos(txtCompleto);
      if (servicos.length > 0) {
        const totalServicos = servicos.reduce(function(s, i) { return s + i.valor; }, 0);
        console.log('SERVIÇO(S) [' + num + ']: ' + servicos.map(function(i){return i.item + '=R$' + i.valor;}).join(', '));
        await registrarLeadOrcamento(num, null, { cartao: totalServicos, pix: totalServicos, encontrados: servicos.map(function(i){return i.item;}) }, 'whatsapp', categorizarServico(servicos[0].item));
        instrucoesExtra.push(montarInstrucaoServicos(servicos));
      }
    }

    // Detecta se o paciente está recusando/adiando o agendamento nesta mensagem
    const respostaSeca = txtCompleto.trim().toLowerCase().replace(/[.!?]+$/, '');
    const recusouAgendar = /n[ãa]o quero (agendar|marcar)|n[ãa]o vou agendar|agora n[ãa]o|n[ãa]o agora|depois eu (agendo|marco|confirmo)|vou pensar|s[óo] confirmar depois|talvez depois|ainda n[ãa]o/i.test(txtCompleto)
      || ['nao', 'não', 'nops', 'nao quero', 'não quero'].includes(respostaSeca);

    // Detecta pedido de cancelamento — tem prioridade sobre qualquer lembrete de especialidade/assunto antigo
    const pediuCancelamento = /cancelar|desmarcar|n[ãa]o vou (conseguir|poder) (ir|comparecer)|n[ãa]o (vou|posso|consigo) ir\b|n[ãa]o (vou|posso|consigo) comparecer|remarcar/i.test(txtCompleto);

    if (pediuCancelamento) {
      // Pedido de cancelamento tem prioridade máxima — limpa qualquer estado de agendamento em
      // aberto e instrui a IA a tratar o cancelamento, SEM reconfirmar o agendamento antigo nem
      // responder a qualquer outro assunto pendente no histórico.
      await limparEstado(num);
      instrucoesExtra.push('INSTRUÇÃO CRÍTICA: O paciente está pedindo para CANCELAR/DESMARCAR um agendamento, ou avisando que não vai conseguir comparecer. Isso tem prioridade sobre qualquer outro assunto do histórico (ex: dúvidas de jejum, outra especialidade). NÃO reconfirme o agendamento antigo. Confirme o cancelamento de forma acolhedora e gere a tag [CANCELAR:motivo=X].');
      console.log('PEDIU_CANCELAMENTO [' + num + ']');
    } else if (recusouAgendar) {
      // Limpa o "empurrão" de nome/nascimento para não insistir nas próximas mensagens também
      await atualizarEstado(num, { periodo: null, dataEscolhida: null });
      instrucoesExtra.push('INSTRUÇÃO: O paciente disse que não quer agendar agora. Responda de forma acolhedora, SEM insistir, SEM pedir nome ou data de nascimento. Apenas avise que fica à disposição quando ele quiser agendar.');
      console.log('RECUSOU_AGENDAR [' + num + ']');
    } else if (orcamento && orcamento.total > 0) {
      // A mensagem atual trouxe um orçamento de exames laboratoriais — assunto claramente novo/diferente.
      // NÃO empurra lembrete/pedir-dados/auto-agendar de uma especialidade antiga (ex: Psiquiatria) que
      // ainda estava em aberto no estado — isso confundiria o paciente misturando os dois assuntos.
      console.log('NOVO_ASSUNTO_LAB [' + num + ']: ignorando lembrete de especialidade antiga nesta resposta');
    } else {

    // Antes de decidir se falta algum dado, tenta recuperar nome/nascimento que já apareceram
    // antes na MESMA conversa (ex: paciente já fez um agendamento minutos atrás e agora quer
    // marcar outro) — evita pedir de novo algo que o estado só "esqueceu" por ter sido limpo
    // após o agendamento anterior.
    if (estadoAtual.especialidade && (!estadoAtual.nome || !estadoAtual.nascimento)) {
      const textoHistoricoRecente = hist.filter(function(m){ return m.role === 'user'; }).map(function(m){ return m.content; }).join(' ');
      const dadosDoHistorico = extrairDadosMensagem(textoHistoricoRecente);
      const recuperado = {};
      if (!estadoAtual.nome && dadosDoHistorico.nome) recuperado.nome = dadosDoHistorico.nome;
      if (!estadoAtual.nascimento && dadosDoHistorico.nascimento) recuperado.nascimento = dadosDoHistorico.nascimento;
      if (Object.keys(recuperado).length > 0) {
        await atualizarEstado(num, recuperado);
        Object.assign(estadoAtual, recuperado);
        console.log('DADOS_RECUPERADOS_DO_HISTORICO [' + num + ']: ' + JSON.stringify(recuperado));
      }
    }

    // Verifica se tem todos os dados para agendar automaticamente
    const temTudo = estadoAtual.especialidade && estadoAtual.nome && estadoAtual.nascimento && estadoAtual.periodo;

    // Proteção contra loop de reconfirmação/reperguntas: se o estado ficou "preso" com uma especialidade
    // definida (ex: por uma falha anterior em limpar o estado após o agendamento já ter sido concluído),
    // NUNCA force um novo [AGENDAR] nem peça dados de novo sem antes checar se esse agendamento JÁ existe.
    // Sem essa checagem, QUALQUER mensagem futura do paciente (até um simples "oi") reacionaria o fluxo
    // de agendamento e pediria dados ou reenviaria a confirmação repetidamente, para sempre, até alguém
    // rodar #cma manualmente. Isso vale tanto quando já tem todos os dados quanto quando falta alguma coisa.
    let jaAgendadoAnteriormente = false;
    if (estadoAtual.especialidade) {
      const { data: agendamentoExistente } = await db.supabase.from('agendamentos')
        .select('id')
        .eq('telefone', num)
        .eq('especialidade', estadoAtual.especialidade)
        .in('status', ['pendente', 'confirmado'])
        .limit(1);
      jaAgendadoAnteriormente = !!(agendamentoExistente && agendamentoExistente.length > 0);
      if (jaAgendadoAnteriormente) {
        const especialidadeAntiga = estadoAtual.especialidade;
        // Autocorrige o estado preso — limpa para não repetir essa checagem em toda mensagem futura
        await limparEstado(num);
        estadoAtual.especialidade = null; estadoAtual.nome = null; estadoAtual.nascimento = null;
        estadoAtual.periodo = null; estadoAtual.dataEscolhida = null;
        console.log('ESTADO_PRESO_CORRIGIDO [' + num + ']: agendamento de ' + especialidadeAntiga + ' já existia, estado limpo sem reenviar confirmação ou repetir pergunta');
      }
    }

    // Pagamento antecipado (Psiquiatria/Ginecologia): marca que o paciente já foi avisado do Pix, pra que
    // uma imagem/PDF enviada a seguir seja tratada como comprovante
    const exigePagamento = ESPECIALIDADES_PAGAMENTO_ANTECIPADO.includes(estadoAtual.especialidade) && !jaAgendadoAnteriormente;
    const aguardandoComprovante = exigePagamento && !estadoAtual.comprovanteRecebido;
    if (exigePagamento) {
      if (!estadoAtual.pagamentoSolicitado) { await atualizarEstado(num, { pagamentoSolicitado: true }); }
      instrucoesExtra.push('PAGAMENTO ANTECIPADO OBRIGATÓRIO (' + estadoAtual.especialidade + '): para agendar, o paciente paga R$' + PIX_AGENDAMENTO_VALOR + ',00 via Pix (chave CNPJ: ' + PIX_AGENDAMENTO_CHAVE + '), valor ABATIDO da consulta (no dia paga só o restante, R$100,00). Informe isso de forma natural se ainda não informou. ' +
        (estadoAtual.comprovanteRecebido ? 'O comprovante JÁ foi enviado pelo paciente.' : 'O comprovante ainda NÃO foi enviado: NÃO gere a tag [AGENDAR] e NÃO diga "Seu atendimento foi confirmado!" até o paciente enviar o comprovante.'));
      console.log('PAGAMENTO_ANTECIPADO [' + num + ']: ' + estadoAtual.especialidade + (estadoAtual.comprovanteRecebido ? ' (comprovante recebido)' : ' (aguardando comprovante)'));
    }

    if (temTudo && !jaAgendadoAnteriormente && aguardandoComprovante) {
      instrucoesExtra.push('DADOS COLETADOS — FALTA O PAGAMENTO: nome=' + estadoAtual.nome + ' | nascimento=' + estadoAtual.nascimento + ' | especialidade=' + estadoAtual.especialidade + ' | periodo=' + estadoAtual.periodo + '. NÃO gere a tag [AGENDAR] ainda e NÃO escreva "Seu atendimento foi confirmado!". Repita a data e o horário escolhidos, informe o Pix de R$' + PIX_AGENDAMENTO_VALOR + ',00 (chave CNPJ ' + PIX_AGENDAMENTO_CHAVE + '), diga que o valor é abatido da consulta, peça para enviar o comprovante aqui e avise que a secretaria confirma o agendamento após conferir o pagamento.');
      console.log('AGUARDANDO_COMPROVANTE [' + num + ']:', estadoAtual.especialidade, estadoAtual.nome);
    } else if (temTudo && !jaAgendadoAnteriormente && exigePagamento && estadoAtual.comprovanteRecebido) {
      instrucoesExtra.push('COMPROVANTE RECEBIDO — REGISTRE O AGENDAMENTO: nome=' + estadoAtual.nome + ' | nascimento=' + estadoAtual.nascimento + ' | especialidade=' + estadoAtual.especialidade + ' | periodo=' + estadoAtual.periodo + '. Gere a tag [AGENDAR:nome=' + estadoAtual.nome + '|nascimento=' + estadoAtual.nascimento + '|especialidade=' + estadoAtual.especialidade + '|convenio=particular|periodo=' + estadoAtual.periodo + '|data=DD/MM/AAAA] com a data exata que o paciente escolheu (do histórico). Responda agradecendo, dizendo que recebeu o comprovante e que a secretaria vai conferir o pagamento e confirmar o agendamento em instantes. NÃO escreva "Seu atendimento foi confirmado!". Adicione [SECRETARIA] no final.');
      console.log('AUTO-AGENDAR COM COMPROVANTE [' + num + ']:', estadoAtual.especialidade, estadoAtual.nome, estadoAtual.nascimento, estadoAtual.periodo);
    } else if (temTudo && !jaAgendadoAnteriormente) {
      instrucoesExtra.push('DADOS COLETADOS - FINALIZE O AGENDAMENTO: nome=' + estadoAtual.nome + ' | nascimento=' + estadoAtual.nascimento + ' | especialidade=' + estadoAtual.especialidade + ' | periodo=' + estadoAtual.periodo + '. Gere a tag [AGENDAR:nome=' + estadoAtual.nome + '|nascimento=' + estadoAtual.nascimento + '|especialidade=' + estadoAtual.especialidade + '|convenio=particular|periodo=' + estadoAtual.periodo + '] e confirme com a mensagem de sucesso.');
      console.log('AUTO-AGENDAR [' + num + ']:', estadoAtual.especialidade, estadoAtual.nome, estadoAtual.nascimento, estadoAtual.periodo);
    } else if (!jaAgendadoAnteriormente && estadoAtual.especialidade && estadoAtual.periodo) {
      // Tem especialidade e período — só falta nome/nascimento
      const faltaNome = !estadoAtual.nome;
      const faltaNasc = !estadoAtual.nascimento;
      const oque = faltaNome && faltaNasc ? 'nome completo e data de nascimento juntos (ex: João Silva 15/03/1990)' : faltaNome ? 'nome completo' : 'data de nascimento';
      instrucoesExtra.push('INSTRUÇÃO: Especialidade=' + estadoAtual.especialidade + ', período=' + estadoAtual.periodo + (estadoAtual.dataEscolhida ? ', data=' + estadoAtual.dataEscolhida : '') + '. NÃO pergunte especialidade, data ou período. APENAS peça: ' + oque + '.');
      console.log('PEDIR_DADOS [' + num + ']: falta=' + oque);
    } else if (!jaAgendadoAnteriormente && estadoAtual.especialidade) {
      instrucoesExtra.push('LEMBRETE: Especialidade já definida: ' + estadoAtual.especialidade + '. NÃO pergunte especialidade.' + (estadoAtual.periodo ? ' Período: ' + estadoAtual.periodo + '.' : '') + (estadoAtual.dataEscolhida ? ' Data: ' + estadoAtual.dataEscolhida + '.' : ''));
      console.log('LEMBRETE [' + num + ']: esp=' + estadoAtual.especialidade);
    }
    }

    const resp = await chamarIA(hist, instrucoesExtra.length ? instrucoesExtra.join('\n\n') : null);
    const ag = extrairAgendamento(resp);
    if (!ag && /atendimento foi confirmado/i.test(resp)) {
      console.error('ALERTA_CONFIRMACAO_SEM_TAG [' + num + ']: a resposta mostrou a mensagem de confirmação ao paciente, mas a tag [AGENDAR:...] não foi gerada ou não pôde ser lida — esse agendamento provavelmente NÃO foi salvo no banco. Resposta completa: ' + resp);
    }
    if (ag) {
      const ontemISO = new Date(Date.now() - 24*60*60*1000).toISOString();
      const { data: jaExiste } = await db.supabase.from('agendamentos').select('id').eq('telefone', num).eq('especialidade', ag.especialidade).gte('created_at', ontemISO).limit(1);
      if (!jaExiste || jaExiste.length === 0) {
        await db.salvarAgendamento({ nome_paciente: ag.nome, data_nascimento: ag.nascimento||null, telefone: num, especialidade: ag.especialidade, convenio: 'particular', periodo: ag.periodo, origem: 'whatsapp' });
        console.log('AGENDADO:', ag.nome, ag.especialidade);
        const dataISO = dataBrParaISO(ag.data);
        if (dataISO) {
          const { data: recemCriado } = await db.supabase.from('agendamentos').select('id').eq('telefone', num).eq('especialidade', ag.especialidade).order('created_at', { ascending: false }).limit(1);
          if (recemCriado && recemCriado[0]) {
            await db.supabase.from('agendamentos').update({ data_agendamento: dataISO }).eq('id', recemCriado[0].id);
          }
        } else {
          console.log('AVISO: agendamento de ' + ag.nome + ' (' + ag.especialidade + ') sem data válida na tag — lembrete automático não poderá ser enviado para este agendamento.');
        }
      }
      await marcarLeadAgendado(num);
    }
    const canc = extrairCancelamento(resp);
    if (canc) {
      await cancelarAgendamentoRecente(num, canc.motivo);
    }

    const pedirSecretaria = resp.includes('[SECRETARIA]');
    const final = corrigirSaudacao(limpar(resp).replace('[SECRETARIA]','').replace(/🔹.*?transferindo.*?[\n\r]?/gi,'').trim());
    await db.salvarMensagem(num, 'assistant', final);
    cacheAdicionarMensagem(num, 'assistant', final);
    await enviar(num, final);
    // Limpa estado após agendamento confirmado
    if (ag) await limparEstado(num);

    if (pedirSecretaria) {
      await ativarHumano(num, 60);
      await enviar(num, '🔹 *Nossa secretaria já recebeu seu atendimento e entrará em contato em instantes!*');
    }
    console.log('OK [' + num + ']');
  } catch(e) {
    console.error('ERRO [' + num + ']:', e.message);
    // Falha ao processar (ex: IA indisponível, sem crédito): avisa o paciente e passa pra secretaria
    // em vez de deixar a mensagem sem nenhuma resposta.
    try {
      await ativarHumano(num, 60);
      await enviar(num, 'Olá! 😊 Estamos com uma instabilidade rápida no atendimento automático.\n\nJá avisei nossa *secretaria*, que vai te atender em instantes! 🏥\n\n📞 (62) 3636-3536 | 📱 (62) 99504-9138');
      console.log('FALLBACK_SECRETARIA [' + num + ']: paciente avisado e transferido após erro');
    } catch(e2) { console.error('ERRO fallback [' + num + ']:', e2.message); }
  }

  filas[num].rodando = false;
  processarFila(num);
}

// Webhook
const webhookLogs = [];
app.get('/webhook', function(req, res) { res.sendStatus(200); });
app.post('/webhook', function(req, res) {
  res.sendStatus(200);
  const b = req.body;
  webhookLogs.unshift({ time: new Date().toISOString(), phone: b.phone, type: b.messageType||b.type||'text', text: b.text && b.text.message, imageUrl: b.image && b.image.imageUrl });
  if (webhookLogs.length > 50) webhookLogs.pop();

  if (b.type !== 'ReceivedCallback') return;
  if (b.isGroup || b.isNewsletter) return;
  if (b.waitingMessage || b.isStatusReply) return;
  const num = b.phone || '';
  if (!num || num.includes('@lid') || num.includes('-group')) return;
  if (numeroEstaIgnorado(num)) return;
  if (MODO_TESTE && !NUMEROS_TESTE_LAB.includes(num)) return;

  // Deduplica por messageId
  const msgId = b.messageId || '';
  if (msgId && msgProcessadas.has(msgId)) { console.log('DUP [' + msgId + ']'); return; }
  if (msgId) { msgProcessadas.add(msgId); setTimeout(function(){msgProcessadas.delete(msgId);}, 10*60*1000); }

  // Secretaria humana digitou
  if (b.fromMe && !b.fromApi) {
    const t = (b.text && b.text.message) || '';
    if (t.trim() !== '#cma') {
      ativarHumano(num, 10).then(function(){ console.log('SECRETARIA [' + num + ']: CMA pausada 10min'); });
    }
    return;
  }
  if (b.fromApi) return;

  if (detectarAudio(b)) { enfileirarAudio(num); return; }
  if (detectarPDF(b)) { enfileirarPDF(num, (b.document && b.document.documentUrl) || ''); return; }
  if (detectarImagem(b)) {
    const url = (b.image && b.image.imageUrl) || (b.document && b.document.documentUrl) || '';
    enfileirarImagem(num, url); return;
  }

  const txt = (b.text && b.text.message) || '';
  if (!txt.trim()) return;
  enfileirar(num, txt);
});

app.get('/webhook-logs', function(req, res) { res.json(webhookLogs); });

app.get('/setup-zapi', async function(req, res) {
  try {
    const r = await axios.put(
      'https://api.z-api.io/instances/3F3F8C9C08E0135E5F3B6653CAD29060/token/64D60F31AD6196D01A97A0D3/update-webhook-received',
      { value: 'https://america-bot.onrender.com/webhook' },
      { headers: { 'Content-Type': 'application/json', 'Client-Token': process.env.ZAPI_CLIENT_TOKEN } }
    );
    res.json({ ok: true, resultado: r.data });
  } catch(e) {
    res.json({
      erro: e.message,
      status: e.response ? e.response.status : null,
      corpo_resposta_zapi: e.response ? e.response.data : null,
      client_token_configurado: !!process.env.ZAPI_CLIENT_TOKEN,
      client_token_tamanho: process.env.ZAPI_CLIENT_TOKEN ? process.env.ZAPI_CLIENT_TOKEN.length : 0
    });
  }
});

app.get('/api/agendamentos', async function(req, res) {
  try { res.json(await db.buscarAgendamentos({ status: req.query.status, limite: parseInt(req.query.limite)||50 })); }
  catch(e) { res.status(500).json({ erro: e.message }); }
});
app.get('/api/pacientes', async function(req, res) {
  try { const r = await db.supabase.from('pacientes').select('*').order('created_at',{ascending:false}); res.json(r.data||[]); }
  catch(e) { res.status(500).json({ erro: e.message }); }
});
app.patch('/api/agendamentos/:id', async function(req, res) {
  try { await db.atualizarStatus(req.params.id, req.body.status); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ erro: e.message }); }
});
app.get('/api/metricas', async function(req, res) {
  try { res.json(await db.buscarMetricas()); }
  catch(e) { res.status(500).json({ erro: e.message }); }
});
app.post('/api/chat', async function(req, res) {
  try {
    const tel = req.body.telefone || 'dashboard';
    const msg = req.body.mensagem;
    if (!msg) return res.status(400).json({ erro: 'mensagem obrigatória' });
    await db.salvarMensagem(tel, 'user', msg);
    let hist = await db.buscarHistorico(tel, 12);
    if (!hist.length || hist[hist.length-1].role !== 'user') hist.push({ role: 'user', content: msg });

    const instrucoesExtraChat = [];

    // Pacote promocional de check-up tem prioridade sobre o cálculo normal de exames
    const pacoteCheckupChat = detectarPacoteCheckup(msg);
    if (pacoteCheckupChat) {
      instrucoesExtraChat.push(montarInstrucaoPacoteCheckup(pacoteCheckupChat));
      console.log('PACOTE_CHECKUP CHAT [' + tel + ']: ' + pacoteCheckupChat.nome + ' = R$' + pacoteCheckupChat.valor);
      await registrarLeadOrcamento(tel, null, { cartao: pacoteCheckupChat.valor, pix: pacoteCheckupChat.valor, encontrados: [pacoteCheckupChat.nome] }, 'chat', 'consulta');
    } else if (mencionaCheckupInfantilSemIdade(msg)) {
      instrucoesExtraChat.push('O paciente perguntou sobre o check-up infantil mas não informou a idade da criança. NÃO informe nenhum valor ainda — pergunte a idade primeiro, já que existem duas versões do pacote (até 3 anos R$220 e acima de 3 anos R$300).');
      console.log('CHECKUP_INFANTIL_SEM_IDADE CHAT [' + tel + ']');
    }
    // Calcula orçamento no código (mesmo comportamento do fluxo de WhatsApp) — NUNCA deixa a IA calcular de cabeça
    const orcamentoChat = pacoteCheckupChat ? null : await calcularOrcamentoComIA(msg);
    if (orcamentoChat && orcamentoChat.total > 0) {
      instrucoesExtraChat.push('ORÇAMENTO CALCULADO PELO SISTEMA — USE ESTES VALORES EXATOS: ' +
        '💳 Cartão: R$' + orcamentoChat.cartao.toFixed(2) + ' | ' +
        '💵 Pix/Dinheiro: R$' + orcamentoChat.pix.toFixed(2) + '. ' +
        'NÃO recalcule. Use estes valores exatos na resposta.');
      console.log('ORÇAMENTO CHAT [' + tel + ']: base=R$' + orcamentoChat.total + ' cartão=R$' + orcamentoChat.cartao + ' pix=R$' + orcamentoChat.pix);
      await registrarLeadOrcamento(tel, null, orcamentoChat, 'chat', 'laboratorial');
    } else if (!pacoteCheckupChat) {
      const servicosChat = calcularServicos(msg);
      if (servicosChat.length > 0) {
        const totalServicosChat = servicosChat.reduce(function(s, i) { return s + i.valor; }, 0);
        console.log('SERVIÇO(S) CHAT [' + tel + ']: ' + servicosChat.map(function(i){return i.item + '=R$' + i.valor;}).join(', '));
        await registrarLeadOrcamento(tel, null, { cartao: totalServicosChat, pix: totalServicosChat, encontrados: servicosChat.map(function(i){return i.item;}) }, 'chat', categorizarServico(servicosChat[0].item));
        instrucoesExtraChat.push(montarInstrucaoServicos(servicosChat));
      }
    }

    const resp = await chamarIA(hist, instrucoesExtraChat.length ? instrucoesExtraChat.join('\n\n') : null);
    const ag = extrairAgendamento(resp);
    if (ag) {
      await db.salvarAgendamento({ nome_paciente: ag.nome, data_nascimento: ag.nascimento||null, telefone: tel, especialidade: ag.especialidade, convenio: 'particular', periodo: ag.periodo, origem: 'chat' });
      const dataISOChat = dataBrParaISO(ag.data);
      if (dataISOChat) {
        const { data: recemCriadoChat } = await db.supabase.from('agendamentos').select('id').eq('telefone', tel).eq('especialidade', ag.especialidade).order('created_at', { ascending: false }).limit(1);
        if (recemCriadoChat && recemCriadoChat[0]) {
          await db.supabase.from('agendamentos').update({ data_agendamento: dataISOChat }).eq('id', recemCriadoChat[0].id);
        }
      }
      await marcarLeadAgendado(tel);
    }
    const canc = extrairCancelamento(resp);
    if (canc) {
      await cancelarAgendamentoRecente(tel, canc.motivo);
    }
    const final = limpar(resp);
    await db.salvarMensagem(tel, 'assistant', final);
    res.json({ resposta: final, agendamento: ag||null, cancelamento: canc||null });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.post('/api/funil/followup', async function(req, res) {
  try {
    await executarFollowUpVendas(!!req.body.forcar);
    res.json({ ok: true, mensagem: 'Follow-up executado (respeitando o limite de ' + FOLLOWUP_MAX_POR_EXECUCAO + ' mensagens por execução).' });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.post('/api/lembretes/executar', async function(req, res) {
  try {
    await executarLembretesConsulta();
    res.json({ ok: true, mensagem: 'Lembretes de consulta verificados e enviados (2 dias antes e no dia).' });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.patch('/api/funil/:id', async function(req, res) {
  try {
    await db.supabase.from('leads_orcamento')
      .update({ status: req.body.status, atualizado_em: new Date().toISOString() })
      .eq('id', req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.get('/api/funil', async function(req, res) {
  try {
    // Marca automaticamente como "perdido" quem recebeu orçamento há mais de 7 dias e não agendou
    const seteDiasAtras = new Date(Date.now() - 7*24*60*60*1000).toISOString();
    await db.supabase.from('leads_orcamento')
      .update({ status: 'perdido', atualizado_em: new Date().toISOString() })
      .eq('status', 'orcamento_enviado')
      .lt('criado_em', seteDiasAtras);

    const r = await db.supabase.from('leads_orcamento').select('*').order('criado_em', { ascending: false }).limit(1000);
    const leads = r.data || [];
    const convertidosPeloAgente = leads.filter(function(l){ return l.status === 'agendado' && l.followup_enviado_em; });
    const resumo = {
      orcamento_enviado: leads.filter(function(l){ return l.status === 'orcamento_enviado'; }).length,
      agendado: leads.filter(function(l){ return l.status === 'agendado'; }).length,
      perdido: leads.filter(function(l){ return l.status === 'perdido'; }).length,
      total: leads.length,
      contatados_pelo_agente: leads.filter(function(l){ return l.followup_enviado_em; }).length,
      convertidos_pelo_agente: convertidosPeloAgente.length,
      valor_convertido_pelo_agente: convertidosPeloAgente.reduce(function(s,l){ return s + Number(l.valor_cartao || 0); }, 0),
    };
    res.json({ resumo: resumo, leads: leads });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

// RELATÓRIOS — agendados por semana/mês, separados por categoria, com valores
// Contagens vêm da tabela agendamentos (fonte confiável — só existe registro lá quando o
// agendamento foi de fato confirmado com a tag [AGENDAR:...]).
// Valores vêm do Funil (leads_orcamento, status='agendado'), separados pelo campo "tipo"
// que passamos a salvar em cada lead (laboratorial | ultrassom | consulta | procedimento).
const ESPECIALIDADES_CONSULTA = ['Clínico Geral', 'Endocrinologia', 'Ginecologia', 'Otorrinolaringologia', 'Pediatria', 'Psiquiatria'];

app.get('/api/relatorios', async function(req, res) {
  try {
    const tipoPeriodo = req.query.periodo === 'mes' ? 'mes' : 'semana';
    const dataRef = req.query.data ? new Date(req.query.data) : new Date();

    let inicio, fim;
    if (tipoPeriodo === 'semana') {
      const dow = dataRef.getDay();
      const diffSeg = dow === 0 ? -6 : 1 - dow;
      inicio = new Date(dataRef); inicio.setDate(dataRef.getDate() + diffSeg); inicio.setHours(0, 0, 0, 0);
      fim = new Date(inicio); fim.setDate(inicio.getDate() + 7);
    } else {
      inicio = new Date(dataRef.getFullYear(), dataRef.getMonth(), 1);
      fim = new Date(dataRef.getFullYear(), dataRef.getMonth() + 1, 1);
    }

    // Contagens — a partir de agendamentos confirmados de verdade
    const { data: agendamentosData } = await db.supabase.from('agendamentos')
      .select('*')
      .gte('created_at', inicio.toISOString())
      .lt('created_at', fim.toISOString());
    const listaAgendamentos = agendamentosData || [];

    const porEspecialidade = {};
    let totalConsultas = 0, totalUltrassom = 0, totalLab = 0, totalOutros = 0;

    listaAgendamentos.forEach(function(a) {
      const esp = a.especialidade || 'Não informado';
      if (ESPECIALIDADES_CONSULTA.includes(esp)) {
        totalConsultas++;
        porEspecialidade[esp] = (porEspecialidade[esp] || 0) + 1;
      } else if (esp === 'Ultrassom') {
        totalUltrassom++;
      } else if (esp === 'Coleta Laboratorial') {
        totalLab++;
      } else {
        totalOutros++;
      }
    });

    // Valores — a partir do Funil, leads já convertidos (status='agendado') no período
    const { data: leadsData } = await db.supabase.from('leads_orcamento')
      .select('*')
      .eq('status', 'agendado')
      .gte('atualizado_em', inicio.toISOString())
      .lt('atualizado_em', fim.toISOString());
    const listaLeads = leadsData || [];

    const valores = { laboratorial: 0, ultrassom: 0, consulta: 0, procedimento: 0 };
    listaLeads.forEach(function(l) {
      const tipo = valores.hasOwnProperty(l.tipo) ? l.tipo : 'procedimento';
      valores[tipo] += Number(l.valor_cartao || 0);
    });
    const valorTotal = valores.laboratorial + valores.ultrassom + valores.consulta + valores.procedimento;

    res.json({
      periodo: { tipo: tipoPeriodo, inicio: inicio.toISOString().slice(0, 10), fim: new Date(fim.getTime() - 1).toISOString().slice(0, 10) },
      total_agendamentos: listaAgendamentos.length,
      consultas: { total: totalConsultas, valor: valores.consulta, por_especialidade: porEspecialidade },
      ultrassom: { total: totalUltrassom, valor: valores.ultrassom },
      laboratorial: { total: totalLab, valor: valores.laboratorial },
      procedimentos: {
        total: totalOutros,
        valor: valores.procedimento,
        aviso: 'Procedimentos ainda não têm fluxo de agendamento confirmado no bot — este total tende a ficar em 0 até essa etapa ser implementada.'
      },
      valor_total_geral: valorTotal,
    });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.get('/api/dashboard', async function(req, res) {
  try {
    const hoje = new Date().toISOString().slice(0,10);
    const [agHoje, totalMsgs, totalPac, agReceita, ultimasMsgs] = await Promise.all([
      db.supabase.from('agendamentos').select('*').gte('created_at', hoje+'T00:00:00').lte('created_at', hoje+'T23:59:59'),
      db.supabase.from('mensagens_whatsapp').select('*',{count:'exact',head:true}).gte('created_at', hoje+'T00:00:00'),
      db.supabase.from('pacientes').select('*',{count:'exact',head:true}),
      db.supabase.from('agendamentos').select('valor').gte('created_at', hoje+'T00:00:00').eq('status','confirmado'),
      db.supabase.from('mensagens_whatsapp').select('*').order('created_at',{ascending:false}).limit(5),
    ]);
    res.json({ consultasHoje:(agHoje.data||[]).length, msgsHoje:totalMsgs.count||0, totalPacientes:totalPac.count||0, receitaHoje:(agReceita.data||[]).reduce(function(s,r){return s+(r.valor||0);},0), agendamentosHoje:agHoje.data||[], ultimasMensagens:ultimasMsgs.data||[] });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.get('/api/whatsapp', async function(req, res) {
  try { const r = await db.supabase.from('mensagens_whatsapp').select('*').order('created_at',{ascending:false}).limit(100); res.json(r.data||[]); }
  catch(e) { res.status(500).json({ erro: e.message }); }
});

app.get('/test-db', async function(req, res) {
  try {
    const t = 'teste_'+Date.now();
    await db.salvarMensagem(t, 'user', 'teste');
    await new Promise(function(r){setTimeout(r,300);});
    const hist = await db.buscarHistorico(t, 5);
    await db.supabase.from('conversas').delete().eq('telefone', t);
    res.json({ ok: true, salvou: hist.length > 0 });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.get('/test-quark', async function(req, res) {
  try {
    const QUARK_HEADERS = {
      'Content-Type': 'application/json',
      'Auth-token': 'bgdWIDWVoYDQBtFLLlblOQpDoalqBbWXJbezRxVhbujmivbakllRWcAoHcxMHqbk',
      'X-Chave-Key': '5196e91382b959a96f18aa61485c30de2a6b9f42241d4b0d5b3fe5426758dc95',
      'X-Secret-Key': 'f7c217f2aeeef1ea6fc2db2aa22a028dee1246989e52c21866515b2de25bbecb'
    };
    const BASE = 'https://api.quark.tec.br/clinic/ext';
    const r = await axios.get(BASE + '/v1/procedimentos', { headers: QUARK_HEADERS, timeout: 10000 });
    res.json({ ok: true, total: Array.isArray(r.data) ? r.data.length : '?', amostra: Array.isArray(r.data) ? r.data.slice(0,5) : r.data });
  } catch(e) {
    res.status(500).json({ erro: e.message, status: e.response ? e.response.status : null, data: e.response ? e.response.data : null });
  }
});

app.get('/', function(req, res) { res.json({ status: 'online', agente: 'CMA v3', uptime: Math.floor(process.uptime())+'s' }); });
app.listen(PORT, function() {
  console.log('América — CMA v3 | Porta: ' + PORT + ' | Online');
  // Agente de vendas: roda a cada 1 hora, verifica se tem leads pra contatar (respeitando os limites de segurança)
  setInterval(executarFollowUpVendas, 10 * 60 * 1000);
  executarFollowUpVendas(); // já checa uma vez assim que o servidor sobe (não espera 10 min pro primeiro check)
  setInterval(executarLembretesConsulta, 20 * 60 * 1000); // checa lembretes a cada 20min (precisão necessária pro lembrete de 2h antes)
  executarLembretesConsulta();
});
