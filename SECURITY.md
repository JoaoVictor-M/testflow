# Relatório de Segurança do TestFlow

Este documento detalha as configurações, middlewares e práticas de segurança atualmente implementadas no projeto TestFlow, separadas por camada de aplicação, indicando a categoria da **OWASP Top 10** que cada prática atende.

---

## 1. Segurança de Infraestrutura e Redes (Nginx e Docker)

A borda da aplicação é protegida utilizando Nginx configurado com rigorosas políticas de criptografia:
- **Redirecionamento para HTTPS:** quando há certificado TLS, o tráfego HTTP na porta 80 é redirecionado com código 301 para a porta 443 (HTTPS). Sem certificado, o Nginx serve apenas HTTP. (Mitigação para interceptação de dados passivos).
- **HSTS (HTTP Strict Transport Security):** Adicionado `Strict-Transport-Security "max-age=31536000; includeSubDomains" always;`. Impede ataques de *downgrade* de protocolo e força o navegador a lembrar de exigir HTTPS.
- **Desativação de Protocolos Inseguros:** Somente `TLSv1.2` e `TLSv1.3` são aceitos. Protocolos antigos e vulneráveis (SSLv3, TLSv1.0, TLSv1.1) estão desativados (Proteção contra vulnerabilidades como *POODLE* e *BEAST*).
- **Hardening de Ciphers:** Adotado `HIGH:!aNULL:!MD5` com preferência para ciphers do lado do servidor (`ssl_prefer_server_ciphers on`).

## 2. Segurança no Backend (Node.js/Express)

O servidor Backend atua primariamente mitigando os riscos listados no **OWASP Top 10**.

### 2.1. Proteção contra Injeção e Cross-Site Scripting (XSS)
- **Helmet.js (CSP e Headers HTTP):** A aplicação usa a biblioteca de segurança mais renomada em Node (`helmet`). 
  - Há uma **Content Security Policy (CSP)** com `default-src 'none'` e liberação explícita das origens de script, estilo, imagem, fonte e conexão que o front usa.
  - Cabeçalhos de rastreamento do backend (`x-powered-by`) são ocultados para dificultar reconhecimento da tecnologia ("fingerprinting").
- **Proteção Cross-Origin (CORS Restrito):** O CORS valida explicitamente as origens confiáveis (`FRONTEND_URL`), rejeitando solicitações de domínios maliciosos. (Mitigação do **OWASP A01:2021-Broken Access Control** e **A05:2021-Security Misconfiguration**).

### 2.2. Autenticação e Gestão de Sessão
- **Hashes Seguros com Bcrypt:** As senhas **nunca** são salvas em texto puro. É utilizado o algoritmo *Bcrypt* com "salt" automático gerado na própria base (`bcrypt.hash(this.password, salt)`), tornando os ataques por "Rainbow Tables" ineficazes (Atende ao **OWASP A02:2021-Cryptographic Failures** e **OWASP A07:2021-Identification and Authentication Failures**).
- **JSON Web Tokens (JWT):** A sessão utiliza JWT de viajem sem estado (stateless), com tokens assinados com segredos no nível do sistema operacional (variáveis `.env`).
- **Senhas:** a tela de redefinição de senha exige no mínimo 8 caracteres, com maiúscula, minúscula, número e caractere especial (@$!%*?&).

### 2.3. Controle de Acesso e Auditoria
- **Role-Based Access Control (RBAC):** Uso do `roleMiddleware(['admin', 'analyst'])` para as rotas que alteram dados; o perfil `viewer` é só leitura (Atende ao **OWASP A01:2021-Broken Access Control**).
- **Logs de Auditoria (AuditLog):** As criações, edições e exclusões de Projetos, Demandas, Cenários e Usuários são registradas no banco rastreando o `userId` de origem responsável, o dado "*novo*" gerado e o dado "*velho*". Isso é o alicerce para o **OWASP A09:2021-Security Logging and Monitoring Failures**. Se os dados são sensíveis, campos como senhas são deletados ativamente da cópia (`cleanAuditData`).

---

## 3. Segurança em CI/CD (DevSecOps)

O projeto incorpora uma esteira de **Integração e Entrega Contínuas (CI/CD)** via *GitHub Actions* (`develop.yml`), garantindo que testes de segurança rodem automaticamente a cada *push* (mudança) na branch de desenvolvimento. 

A esteira de segurança (workflow `develop`) aborda quatro pilares essenciais:

### 3.1. SCA (Software Composition Analysis)
- **Dependency Scanning:** Utilizando validação nativa (`npm audit`) para o Backend e Frontend.
- **Objetivo:** O script varre o *package-lock.json* e o *node_modules* em busca de dependências ou bibliotecas de terceiros que possuam falhas conhecidas registradas em bancos de dados CVEs (Atende ao **OWASP A06:2021-Vulnerable and Outdated Components**).

### 3.2. SAST (Static Application Security Testing)
- **Inspeção de Código Estático:** Semgrep CE com regras OWASP Top 10, Node.js, JavaScript, React e segredos (`scripts/check.sh sast`), além do ESLint (`scripts/check.sh lint`).
- **Objetivo:** Encontrar vulnerabilidades (como variáveis inseguras ou funções de parse perigosas) diretamente no código-fonte construído pelos desenvolvedores *antes* mesmo de executar a aplicação.

### 3.3. Container Security Scan 
- **Trivy Scanner:** a imagem final do Backend (`scripts/check.sh image-scan`) e, na release, as três imagens publicadas (`scan-prod`) são escaneadas pela ferramenta da *Aqua Security*.
- **Objetivo:** Procurar vulnerabilidades do sistema base e dos pacotes do container. Qualquer severidade falha o job.

### 3.4. DAST (Dynamic Application Security Testing)
- **OWASP ZAP (Zed Attack Proxy):** roda só contra uma stack descartável, com banco temporário e contas sintéticas, depois que o backend responde pronto em `/ready`.
- **Baseline** (`scripts/check.sh dast`): navega o front pelo Nginx com TLS e aplica as regras passivas; alerta de risco médio ou maior falha.
- **Completo** (`scripts/check.sh dast-full`): varredura ativa da raiz do backend e, depois, da API descrita em `.zap/endpoints.json`, sem sessão e com os perfis Visualizador, Analista e Administrador. Um teste do backend mantém esse catálogo igual às rotas registradas e ao acesso de cada perfil; a varredura falha se algum endpoint do perfil não for alcançado. Só nessa stack descartável os limites de tentativas são elevados, para que os ataques cheguem aos endpoints; os limites em si são cobertos pelos testes do backend. Os relatórios ficam nos *Artifacts* da Action, mesmo em falha.

### 3.5. O que bloqueia uma versão

A release reexecuta todos os jobs da `develop` e só publica se todos passarem.

| Verificação | Falha quando |
|---|---|
| `quality` | teste, build ou cobertura falham; há qualquer aviso do ESLint |
| `secrets`, `sast` | há qualquer achado |
| `sca` / `audit` | dependência alta ou crítica / `npm audit` em qualquer severidade |
| `iac` | achado do Hadolint ou do Actionlint, achado alto ou crítico do Trivy, action sem SHA |
| `integration`, `e2e` | backup, restauração ou fluxo de tela falham |
| `image-scan`, `scan-prod` | vulnerabilidade de qualquer severidade na imagem |
| `dast`, `dast-full` | alerta do ZAP ou cobertura incompleta, conforme a seção 3.4 |

### 3.6. Exceções de scanner

- Só para falso positivo ou risco aceito pelo dono do repositório, sempre para uma única regra e com a justificativa ao lado. O limite de um gate não é reduzido.
- Na mesma linha ou na linha anterior: `owner=<login> expires=AAAA-MM-DD`, com no máximo 180 dias.
- `scripts/check.sh exceptions` (parte do `quality`) falha em exceção sem dono, vencida ou genérica. Vencida a data, a exceção é removida ou revista em um novo pull request.

### 3.7. Versões fixadas e permissões

- Actions são fixadas pelo SHA do commit, com a versão em comentário. O Dependabot propõe semanalmente, na `develop` e após sete dias de publicação, atualizações de actions, pacotes npm, Dockerfiles e Compose.
- As imagens dos scanners e das ferramentas de teste, fixadas por digest em `scripts/`, são renovadas a cada release.
- Os workflows partem de `contents: read`; só os jobs de publicação e de release pedem escrita.
- `GHCR_PAT` precisa apenas de `write:packages`. `PROD_REPO_TOKEN` deve ser um token restrito ao repositório de produção, com `contents: write`. Ambos com data de expiração.

---

## 4. Diretrizes Seguidas

Todas essas abordagens consolidam-se fortemente com as seguintes diretrizes de segurança modernas da indústria de engenharia de software:

1. **Defense in Depth (Defesa em Profundidade):** O Frontend valida entradas, o Nginx redireciona HTTP para HTTPS quando há certificado, o middleware recusa acessos sem token ou sem o perfil exigido e as senhas ficam guardadas só como hash bcrypt.
2. **Principle of Least Privilege (Princípio do Menor Privilégio):** O perfil Visualizador (`viewer`) não consegue chamar as rotas de escrita, porque o middleware exige `admin` ou `analyst`.
3. **OWASP (Open Worldwide Application Security Project):** A implementação trata XSS (via CSP), configuração de CORS, armazenamento de senhas (bcrypt), configuração do Nginx (HSTS e TLS 1.2/1.3) e registro de auditoria de projetos, demandas, cenários e usuários.

## 5. Resumo

Esta é a lista das práticas implementadas na versão atual (Helmet, TLS, perfis de acesso, JWT, bcrypt, registro de auditoria e a esteira com SCA, SAST, Trivy e ZAP). Ela descreve o que existe, não garante a ausência de falhas; o documento é revisado a cada versão.
