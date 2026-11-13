"""Prepare an auditable, non-sending Posta import from the supplied workbook."""
import collections
import csv
import hashlib
import json
import re
import unicodedata
from pathlib import Path
from urllib.parse import unquote

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
SOURCE = Path('/Users/pedroaugusto/Downloads/historico_clientes_rhcursos (1).xlsx')
OUT = ROOT / 'data/imports/historico-20261019'
OUT.mkdir(parents=True, exist_ok=True)

def norm(value):
    return ''.join(c for c in unicodedata.normalize('NFD', str(value or '').lower()) if unicodedata.category(c) != 'Mn')

# Match only course titles, not mailboxes, organizations or unqualified body text.
RULES = {
    'eSocial': r'e[\s-]*social',
    'EFD-Reinf': r'reinf',
    'DCTFWeb': r'dctf\s*web',
    'FGTS Digital': r'fgts',
    'GFIP e SEFIP': r'gfip|sefip',
    'DIRF': r'dirf',
    'Departamento Pessoal': r'departamento\s*pessoal|administracao de pessoal|rotinas trabalhistas|rotinas de pessoal|ctps|afastamento medico|desligamento voluntario',
    'Folha de Pagamento': r'folha|calculos? trabalhistas|calculo.*trabalhista',
    'Legislação Trabalhista': r'reforma trabalhista|legislacao trabalhista|direito.*trabalh|lei\s*13[.,]?467|teletrabalho|jornada.*trabalho|acordo coletivo|reintegracao ao trabalho|divisores de horas|terceirizacao|preposto|reclamatoria|contratos de trabalho|consultoria trabalhista|lei trabalhista',
    'Previdenciário': r'previdenci|aposentador|rpps|rgps|fap|rat\b',
    'SST e Normas Regulamentadoras': r'\bsst\b|seguranca.*trabalho|saude.*trabalho|cip[ae]|nr\s*[-–]?\s*\d|ergonomia|brigada|biosseguranca|primeiros socorros|pre.hospitalar|pgr psicossocial|seguranca comportamental',
    'Tributário e Retenções': r'tribut|retenc|impostos?|icms|iss\b|irrf|inss|pis\b|cofins|csll|lucro real|lucro presumido|escrituracao fiscal|treinamento fiscal|gestao fiscal',
    'Contabilidade': r'contabil|contabeis|ecd\b|ecf\b|m c a s p|mcasp|ativo imobilizado|demonstracoes financeiras|controladoria|livro caixa',
    'SIAFI e Orçamento Público': r'siafi|tesouro gerencial|orcament|suprimento de fundos|empenho|receita publica|execucao financeira|conformidade de (registro|gestao)',
    'Licitações e Contratos Públicos': r'licitac|termo.*referencia|projeto.*basico|edita[l i]|contratos? administrativ|contratac.*public|contratacao direta|lei\s*14[.,]?133|fiscalizacao.*contrato|gestao.*contrato|contrato.*gestao|sancoes administrativas|pregao|pregoeiro|agente de contratacao|empresas estatais|dispensa eletronica|\betp\b|planilha.*(prec|cust)|pesquisa de preco',
    'Compras e Fornecedores': r'compras|comprador|fornecedor|suprimentos',
    'Liderança e Gestão': r'lider|gerencia|gestores|gestao de equipes|gestao de pessoas|gestao estrategica|coaching|motivac|desenvolvimento de equipe|trabalho em equipe|gestao comportamental',
    'Recursos Humanos': r'recursos humanos|\brh\b|desenvolvimento de pessoas|\bt&d\b|\btd&e\b|programas de treinamento',
    'Recrutamento e Seleção': r'recrutamento|selecao|entrevista.*competenc',
    'Cargos e Salários': r'cargos|salarios|carreira|remunerac|pccs',
    'Competências e Desempenho': r'gestao por competenc|avaliacao.*desempenho|nine box|talentos|clima organizacional',
    'Comunicação e Relações Interpessoais': r'comunicac|relacoes interpessoais|conflito|inteligencia emocional|oratoria|assertiv|relacionamento interpessoal|escutatoria|escuta ativa|relacionamento profissional|media training',
    'Atendimento ao Público': r'atendimento|recepcion|ouvidoria',
    'Redação e Português': r'redacao|portugues|pareceres tecnicos|relatorios.*tecnic|elaboracao de pareceres|escrita|gramatica',
    'Excel e Informática': r'\bexcel(?=\b|\d)|vba|informatica|operador de computador|power\s*bi|ms\s*project',
    'Finanças': r'financeir|financas|contas a pagar|contas a receber|fluxo de caixa|tesouraria',
    'Gestão de Processos e Projetos': r'gestao.*processos|gestao.*projetos|mapeamento.*processos|bpm|agilidade|scrum|planejamento estrategico|gestao de riscos',
    'Administração e Secretariado': r'assistente administrativo|secretari|gestao.*arquiv|gestao documental|rotinas administrativas|reunioes eficazes|gestao do tempo|administracao do tempo',
    'Logística e Patrimônio': r'almoxarif|logistic|patrimon|estoques|materiais|armazem|deposito fechado',
    'Marketing e Vendas': r'marketing|vendas|negocios|empreendedor',
    'Educação e Treinamento': r'professor|educac|aprendizagem|multiplicadores|pedagog|instrutor',
    'Tecnologia e Governança': r'itil|cobit|pontos de funcao|tecnologia da informacao|seguranca da informacao|governanca|iso/iec\s*20000',
    'LGPD e Proteção de Dados': r'lgpd|protecao de dados',
    'Prevenção ao Assédio': r'assedio',
    'Engenharia e Manutenção': r'engenharia|manutencao predial|facilities|edificacoes|terrenos urbanos',
    'Qualidade': r'qualidade in company|gestao da qualidade',
    'Direito Administrativo': r'lindb|lei\s*840',
    'Saúde': r'hospitalar|\bsus\b|doacao de orgaos',
    'Formação Profissional': r'magarefe|cabeleireir|barbeir|comandos eletricos|confeita|sobrancelha|drywall|placa solar|manicure|pedicure|mecanica|pintura|cadista|carpinteir|eletricista|hidraulico|padeiro|pedreiro|soldador|refrigeracao|garcom|costureir|pizzaiolo|salgadeiro|biscoitos|formacao profissional|qualificacao profissional|auxiliar agricola|auxiliar de cozinha|camareira',
}

def topics(title):
    text = norm(title)
    result = [name for name, pattern in RULES.items() if re.search(pattern, text)]
    if not result:
        result = ['Tema a confirmar'] if re.search(r'nao.?identific|nao.?definid|nao.?especific|titulo ausente|portfolio|cursos diversos|multiplos|nao.?fechado|nao.?escolhido|nao detalhado|nao informado|nao recuperado|sem curso individualizado|consulta de cronogramas|temas indisponiveis|cotacao de\s*\d+|adaptadas aos objetivos|^capacitacao in company$|^trilhas para pac$|^2022$|^sest senat$|^valec$', text) else ['Outros temas documentados']
    return result

def split(value):
    return [s.strip() for s in str(value or '').split(';') if s.strip()]

wb = openpyxl.load_workbook(SOURCE, read_only=True, data_only=True)
clients = list(wb['Clientes'].values)[1:]
courses = list(wb['Cursos'].values)[1:]
by_group = collections.defaultdict(list)
for row_no, row in enumerate(courses, 2):
    by_group[row[1]].append({'historyId': row[2], 'title': row[3], 'topics': topics(row[3]), 'situation': row[4], 'modality': row[7], 'firstMessageUTC': row[15], 'lastMessageUTC': row[16], 'references': split(row[17]), 'limitation': row[18], 'sourceRow': row_no})

existing_ui = json.loads((OUT / 'contatos-existentes-ui.json').read_text())
existing = {}
email_re = re.compile(r'[A-Z0-9.!#$%&\x27*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9.-]*[A-Z0-9])?\.[A-Z]{2,}', re.I)
for row in existing_ui:
    match = email_re.search(row[0])
    if match:
        existing[match.group().lower()] = {'display':row[0], 'status':row[1], 'tag':row[2], 'source':row[3]}

contacts = {}
exceptions = []
normalizations = []
occurrences = 0
for row_no, row in enumerate(clients, 2):
    emails = split(row[4])
    if not emails:
        exceptions.append({'sheet':'Clientes', 'row':row_no, 'groupId':row[1], 'reason':'Sem email comercial', 'value':''})
    for raw in emails:
        email = unquote(raw).strip().lower()
        email = re.sub(r'^(?:e-mail|email|mailto):\s*', '', email).strip()
        if email != raw.strip().lower():
            normalizations.append({'sourceRow':row_no,'original':raw,'email':email,'reason':'Decodificação de escape de URL e retirada do rótulo e-mail; sem alteração do endereço'})
        if not email_re.fullmatch(email) or '..' in email or any(part.startswith('-') or part.endswith('-') for part in email.split('@')[-1].split('.')):
            exceptions.append({'sheet':'Clientes', 'row':row_no, 'groupId':row[1], 'reason':'Email requer revisão; não corrigido por suposição', 'value':raw})
            continue
        if email.endswith('@rhcursos.com.br'):
            exceptions.append({'sheet':'Clientes', 'row':row_no, 'groupId':row[1], 'reason':'Endereço interno da RH Cursos', 'value':raw})
            continue
        occurrences += 1
        c = contacts.setdefault(email, {'email':email, 'name':str(row[0])[:150], 'groups':[], 'history':[], 'existing':existing.get(email), 'consent':True, 'consentSource':'Confirmação explícita do proprietário neste chat em 19/10/2026'})
        c['groups'].append({'id':row[1], 'label':row[0], 'sourceRow':row_no, 'namesAsProvided':row[3]})
        c['history'].extend(by_group[row[1]])

for c in contacts.values():
    c['history'] = list({h['historyId']:h for h in c['history']}.values())
    c['tags'] = sorted({'Histórico: ' + t for h in c['history'] for t in h['topics']})
    c['modalityTags'] = sorted({'Modalidade histórica: ' + t for t, pat in [('In company',r'in\s*company'),('Online',r'online|on.line|ead|remot|distancia'),('Presencial',r'presencial')] if any(re.search(pat,norm(h['modality'])) for h in c['history'])})
    known = [h for h in c['history'] if h['topics'] != ['Tema a confirmar']]
    ranked = sorted(known or c['history'], key=lambda h:str(h['lastMessageUTC'] or ''), reverse=True)
    latest = ranked[0] if ranked else None
    c['primaryTag'] = 'Histórico: ' + latest['topics'][0] if latest else 'Histórico: Tema a confirmar'
    c['primaryHistoryId'] = latest['historyId'] if latest else None
    c['associationScope'] = 'Histórico do grupo comercial; a planilha não vincula cada email a cada solicitação individual.'
    c['multipleTopics'] = len([t for t in c['tags'] if 'Tema a confirmar' not in t]) > 1
    c['source'] = 'Histórico RH Cursos; ' + ','.join(g['id'] for g in c['groups'])
    c['futureMetadata'] = any(str(h['lastMessageUTC'] or '')[:10] > '2026-10-19' for h in c['history'])

payload = {'source':str(SOURCE),'sourceSHA256':hashlib.sha256(SOURCE.read_bytes()).hexdigest(),'status':'prepared_not_imported','contacts':sorted(contacts.values(),key=lambda c:c['email']), 'exceptions':exceptions,'normalizations':normalizations}
(OUT/'classificacao.json').write_text(json.dumps(payload,ensure_ascii=False,indent=2,default=str))
with (OUT/'contatos-tag-principal.csv').open('w',newline='',encoding='utf-8-sig') as f:
    writer=csv.writer(f); writer.writerow(['nome','email','tag'])
    writer.writerows([c['name'],c['email'],c['primaryTag']] for c in payload['contacts'])
with (OUT/'mapa-completo.csv').open('w',newline='',encoding='utf-8-sig') as f:
    writer=csv.writer(f); writer.writerow(['email','grupos','tag_principal','todas_tags_historicas','modalidades_historicas','historicos','ja_cadastrado','escopo','consentimento_novo'])
    writer.writerows([c['email'],'; '.join(g['id'] for g in c['groups']),c['primaryTag'],'; '.join(c['tags']),'; '.join(c['modalityTags']),'; '.join(h['historyId'] for h in c['history']),'Sim' if c['existing'] else 'Não',c['associationScope'],c['consentSource']] for c in payload['contacts'])
with (OUT/'excecoes.csv').open('w',newline='',encoding='utf-8-sig') as f:
    writer=csv.DictWriter(f,fieldnames=['sheet','row','groupId','reason','value']);writer.writeheader();writer.writerows(exceptions)
summary = {'sourceGroups':len(clients),'sourceHistories':len(courses),'validEmailOccurrences':occurrences,'uniqueEmails':len(contacts),'repeatedEmailsConsolidated':occurrences-len(contacts),'existingInPosta':sum(bool(c['existing']) for c in contacts.values()),'newContacts':sum(not c['existing'] for c in contacts.values()),'multipleTopics':sum(c['multipleTopics'] for c in contacts.values()),'exceptions':dict(collections.Counter(e['reason'] for e in exceptions)),'primarySegments':dict(collections.Counter(c['primaryTag'] for c in contacts.values())),'allTopicSegments':dict(collections.Counter(t for c in contacts.values() for t in c['tags'])),'futureMetadataContacts':sum(c['futureMetadata'] for c in contacts.values()),'imported':False}
(OUT/'resumo.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2))
for path in OUT.iterdir():
    if path.is_file(): path.chmod(0o600)
print(json.dumps(summary,ensure_ascii=False,indent=2))
