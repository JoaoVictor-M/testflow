# TestFlow - Quality Management

O **TestFlow** é uma plataforma completa e containerizada para gerenciamento de testes de software, controle de evidências e métricas de qualidade.

[![License: AGPL v3 + Commons Clause](https://img.shields.io/badge/License-AGPL_v3_%2B_Commons_Clause-blue.svg)](LICENSE)

---

## 🚀 Funcionalidades
*   **Gestão de Projetos e Demandas**: Controle total do ciclo de vida, agrupando funcionalidades em níveis lógicos e organizados.
*   **Evidências**: Envio de vários arquivos de uma vez (até 50 MB cada, em 14 tipos permitidos), pré-visualização no navegador e uma pasta por demanda no servidor.
*   **Duplicação de cenários**: A cópia leva só os textos do teste e nasce `Aguardando`, sem link do erro.
*   **Perfis de acesso**: Autenticação por JWT e três perfis: Administradores, Analistas e Visualizadores (só leitura). *Só administradores gerenciam contas; analistas apenas consultam a lista, e o último administrador não pode ser rebaixado nem excluído.*
*   **Auditoria**: Painel para administradores consultarem quem criou, editou ou excluiu projetos, demandas, cenários, usuários e evidências, ou mudou as URLs permitidas, com a comparação do antes e do depois.
*   **Infraestrutura**: Nginx como proxy reverso, MongoDB para os dados e um volume para os arquivos de evidência.

Este README descreve apenas o que a versão atual entrega. Funcionalidades planejadas só entram aqui depois de entregues.

Consulte o histórico de versões em [CHANGELOG.md](https://github.com/JoaoVictor-M/testflow/blob/main/CHANGELOG.md).

---

## 📦 Instalação do Deploy para Produção

Suba o sistema em produção em poucas linhas:
```bash
git clone https://github.com/JoaoVictor-M/testflow-prod.git testflow && cd testflow
cp .env.example .env   # defina JWT_SECRET e FRONTEND_URL
docker compose up -d
```

As imagens mais recentes do Github Container Registry (`ghcr.io`) sobem por padrão em modo HTTPS (`NGINX_TLS_MODE=https`), exigindo certificados válidos em `certificados/`. Para operar apenas em HTTP na porta `80` (ambiente local ou atrás de terminação TLS externa), defina explicitamente `NGINX_TLS_MODE=http` no `.env` antes de subir.

As três imagens da aplicação executam sem root. O backend roda com sistema de arquivos raiz somente leitura, sem capabilities (`cap_drop: ALL`) e `no-new-privileges`, escrevendo apenas em `/evidencias_testes`, no volume persistente de configuração (`backend-config`) e em `/tmp`. Antes de iniciar o backend (UID/GID 1000), o
Compose executa um serviço pontual que ajusta a propriedade do bind `evidencias_testes`. Ele não
apaga arquivos nem troca volumes, funciona também em atualizações e não precisa de script externo.
Somente esse serviço de preparação executa como root, sem rede e com acesso de escrita ao bind.

O modo padrão do Nginx é HTTPS (`NGINX_TLS_MODE=https`): coloque o certificado `.crt` e a chave `.key` em `certificados/`. O nginx usa UID/GID
101 e precisa ler ambos. Se os certificados estiverem ausentes, incompletos ou ilegíveis, o serviço falha ao iniciar em vez de cair para HTTP. Ao atualizar uma instalação com chave `root:root` e modo `0600`, ajuste
o grupo e a leitura antes de subir o serviço (o nginx informa um erro explícito se não puder ler):

```bash
sudo chgrp 101 certificados certificados/*.crt certificados/*.key
sudo chmod 750 certificados
sudo chmod 640 certificados/*.crt certificados/*.key
```

Configure `.env` a partir de `.env.example`: `FRONTEND_URL=https://testflow.example.com/testflow`
define a URL pública única usada nos links de e-mail e permite derivar automaticamente a origem
`https://testflow.example.com` tanto para o CORS quanto para o Nginx. Para liberar origens extras
no CORS, use `CORS_ALLOWED_ORIGINS` (lista separada por vírgula contendo apenas `esquema://host[:porta]`,
sem caminho nem `*`). Se `FRONTEND_URL` usar HTTP no modo `https`, defina explicitamente `NGINX_PUBLIC_ORIGIN=https://testflow.example.com`.
A origem explícita tem prioridade e aceita somente hostname válido e porta entre 1 e 65535,
sem caminho ou barra final. Sem ambas as configurações, o padrão local é `https://localhost`.
O redirecionamento preserva o caminho e usa essa origem confiável; o proxy envia o host do upstream.
As portas públicas continuam 80/443 (internas 8080/8443). Não há fallback HTTP automático: em instalações novas ou migradas sem certificados locais (atrás de terminação TLS externa ou uso local), defina explicitamente `NGINX_TLS_MODE=http` no `.env`.

### Envio de e-mail (SMTP)

O operador define em `SMTP_ALLOWED_HOSTS`, no `.env`, os destinos permitidos como `host:porta` separados por vírgula
(ex.: `smtp.example.com:587`); depois de mudar, recrie o backend. O `admin` escolhe um deles em **Configurações
Globais**. Sem a lista, só vale o par `SMTP_HOST`/`SMTP_PORT` do ambiente do backend, que o Compose não repassa: na
pilha Docker, informe `SMTP_ALLOWED_HOSTS`, inclusive ao atualizar uma instalação que já envia e-mail. A conexão é sempre
cifrada: TLS desde o início (porta 465, opção **Usar conexão segura**) ou STARTTLS obrigatório (porta 587), com o
certificado validado. Servidor sem TLS ou com certificado não confiável não recebe mensagem nem senha. Para uma CA
própria, salve o certificado público dela em PEM, aponte `SMTP_CA_FILE` no `.env` e recrie o backend. Ao atualizar uma
instalação, confira o servidor com **Enviar e-mail de teste**, que envia apenas para o e-mail do próprio administrador.

### Acesso ao MongoDB e política de autenticação

O MongoDB não publica porta no host e o backend valida `MONGO_URI`, `MONGO_ALLOWED_HOSTS` e `MONGO_AUTH_POLICY` antes de abrir conexão (a porta interna no Compose é fixa em `3000`, alinhada ao proxy Nginx). Quando `MONGO_AUTH_POLICY` está ausente, o padrão é **`required`** (exige credenciais em `MONGO_URI`):

- **Nova instalação (padrão `required`):** defina `MONGO_INITDB_ROOT_USERNAME`, `MONGO_INITDB_ROOT_PASSWORD`, `MONGO_APP_USERNAME` e `MONGO_APP_PASSWORD` no `.env` (o script de inicialização cria o usuário da aplicação com permissão restrita `readWrite` somente em `testflow-db`), aponte `MONGO_URI` com as credenciais da aplicação (`?authSource=testflow-db`) e mantenha `MONGO_AUTH_POLICY=required` (ou omita a variável).
- **Instalação antiga (volume `mongo-data` já criado sem autenticação):** não altere o banco existente; defina `MONGO_AUTH_POLICY=legacy-no-auth` no `.env` antes de subir a versão atualizada para continuar lendo e gravando os mesmos dados na rede interna isolada.
- **Destinos permitidos:** por padrão o backend aceita apenas o host `mongodb-service` na `MONGO_URI`. Para outro servidor de banco, liste os hosts aprovados em `MONGO_ALLOWED_HOSTS`.

### Primeiro administrador

Não existe conta padrão. Numa instalação nova, o TestFlow abre a tela **Bem-vindo ao TestFlow**, que
pede um código de ativação gerado por quem administra o servidor (Linux ou Windows):

```bash
docker compose exec backend-service node setup-code.js
```

O código vale por 15 minutos e serve uma única vez; gerar outro substitui o anterior. Na tela, informe
nome completo, e-mail, senha e o código. O usuário é gerado a partir do nome (por exemplo,
`joao.mello`) e, concluída a configuração, entre pela tela de login normal. Não é preciso SMTP.

Depois disso a configuração não reabre, mesmo que não reste nenhum Administrador, e o comando passa a
recusar a emissão. Instalações que já têm usuários não mudam: continuam com as contas atuais, e a
variável `TESTFLOW_ADMIN_PASSWORD_HASH`, se ainda estiver no `.env`, pode ser removida.

### Recuperar a senha de um Administrador sem e-mail

Quando não há SMTP, ou o e-mail do cadastro está errado, quem administra o servidor gera um código
para **uma conta de Administrador**, informando o usuário dela (Linux ou Windows):

```bash
docker compose exec backend-service node recovery-code.js joao.mello
```

Entregue o código ao titular por um canal em que a organização confie, depois de confirmar quem está
pedindo. Em **Esqueceu a senha?**, ele escolhe **Sem acesso ao e-mail? Use um código local**, informa
usuário, código e a senha nova, e entra pela tela de login normal. Depois, corrija o e-mail em
**Gerenciamento > Usuários**.

O código vale por 15 minutos, serve uma única vez e só para a conta indicada; gerar outro substitui o
anterior. Usá-lo encerra as sessões abertas da conta. A Auditoria registra a emissão e o uso, sem o
código. Ter o perfil de Administrador no TestFlow não permite gerar códigos: é preciso acesso ao
servidor. Este comando não é o de primeira configuração e não cria contas.

### Chave JWT, migração e rotação

O backend exige `JWT_SECRET` no `.env` (ou no ambiente do container) com pelo menos 32 bytes. Sem uma chave válida, o serviço não inicia e registra o erro de configuração sem expor valores. Gere uma chave forte antes de subir:

```bash
openssl rand -hex 32
```

Grave o resultado no `.env` como `JWT_SECRET=<chave-gerada>`.

- **Migração de instalações existentes:** se o `.env` anterior não definia `JWT_SECRET`, defina uma chave nova antes de subir a versão atualizada.
- **Rotação da chave:** para rotacionar `JWT_SECRET`, atualize o valor no `.env` e reinicie a aplicação (`docker compose up -d`).
- **Efeito em sessões existentes:** ao migrar ou rotacionar `JWT_SECRET`, todos os tokens emitidos com a chave anterior deixam de ser aceitos imediatamente; usuários conectados precisarão fazer login novamente. Nenhum dado do banco ou de evidências é afetado.

---

## 🔄 Como Atualizar o Sistema

Quando uma nova versão estiver disponível, verifique se `JWT_SECRET` já está definido no `.env` (veja **Chave JWT, migração e rotação** acima) e, caso a instalação não tenha certificados em `certificados/`, defina `NGINX_TLS_MODE=http` no `.env` antes de subir. Em seguida, execute os comandos abaixo dentro da pasta do projeto:
```bash
docker compose down
docker rmi ghcr.io/joaovictor-m/testflow-backend:latest ghcr.io/joaovictor-m/testflow-frontend:latest ghcr.io/joaovictor-m/testflow-nginx:latest 2>/dev/null
docker compose up -d
```

Isso garante que as imagens antigas sejam removidas e as novas sejam baixadas do registro. Seus dados (banco e evidências) serão preservados.

---

## 💾 Backup e Restauração

O backup junta o banco e as evidências num único arquivo criptografado com [age](https://github.com/FiloSottile/age). O servidor guarda só a chave **pública**; a chave privada fica fora dele e do Git.

1. Em outra máquina, gere o par: `age-keygen -o age-identity.txt`. Guarde `age-identity.txt` em local seguro.
2. No `.env`, defina `BACKUP_AGE_RECIPIENT` com a chave pública (a linha `age1...` do arquivo gerado).
3. Crie a pasta de destino (`mkdir backups`; o UID 1000 precisa poder gravar nela, e o arquivo sai com modo 0600 desse UID) e rode `docker compose --profile tools run --rm backup`. O arquivo `backups/testflow-<data>.tar.age` aparece ao final. `BACKUP_DIR` muda a pasta de destino.

A restauração nunca sobrescreve os dados em uso: ela cria um banco novo e preenche uma pasta vazia.
```bash
scripts/restore.sh backups/testflow-<data>.tar.age --identity age-identity.txt --network testflow_default \
  --mongo-uri mongodb://mongodb-service:27017 --db testflow-db-restaurado --evidence-dir ./evidencias-restauradas
```

---

## 🗑️ Como Desinstalar / Zerar o Sistema

Caso precise limpar completamente o banco de dados do TestFlow (voltar ao estado zero, formato de fábrica) ou excluí-lo por completo de sua máquina/servidor, o procedimento é extremamente simples por conta de sua natureza *containerizada*. Os comandos abaixo **removem apenas os recursos do TestFlow**, sem afetar outros containers ou projetos no mesmo servidor.

**Para apenas derrubar a aplicação (mantendo os dados salvos):**
```bash
docker compose down
```

**Para desinstalar completamente (Atenção: Ação Irreversível):**
Remove containers, volumes (banco de dados), imagens baixadas e a pasta do projeto.

*No Linux/Mac:*
```bash
docker compose down -v --rmi all && cd .. && rm -rf testflow
```
*No Windows (PowerShell):*
```powershell
docker compose down -v --rmi all ; cd .. ; Remove-Item -Recurse -Force testflow
```

---

## 🛠️ Desenvolvimento (Para Code Maintainers)

Suba o ambiente local em Docker (recarga automática; API em `http://localhost:3000`, front em `http://localhost:5173/testflow/`):

```bash
git clone git@github.com:JoaoVictor-M/testflow.git && cd testflow
sh scripts/dev.sh up
```

O `scripts/dev.sh` usa um projeto Compose isolado (`testflow-dev`), prepara `.env` e ativa os git hooks. Antes de enviar alterações, rode `scripts/check.sh quality` (ou `scripts/check.sh all` para mudanças em segurança, dados ou infraestrutura).

Consulte o [guia de desenvolvimento](docs/desenvolvimento.md) (pastas, comandos, alvos do `check.sh` e pipelines) e a [política de entradas de build](docs/build-inputs.md).

`scripts/check.sh e2e` roda o Playwright (login, projeto, demanda e cenário, mais os contratos da API) e `scripts/check.sh dast` roda o ZAP baseline (`.zap/baseline.yaml`, falha em alerta Medium ou acima); os dois sobem uma stack descartável com as imagens de produção e HTTPS num certificado gerado a cada execução.

---

## 📜 Licença e Termos de Uso (Open Source)

O TestFlow é distribuído organicamente sob a licença **GNU AGPLv3** acrescida da **Commons Clause**. 

*   **O que você pode fazer:** Baixar, instalar em sua infraestrutura, modificar, fazer *fork* e utilizar gratuitamente para uso corporativo, equipe de QA pessoal ou fins educacionais.
*   **O que você NÃO pode fazer:** Vender o TestFlow (original ou suas modificações) e oferecê-lo como software provido como serviço pago (SaaS / Cloud Hosting comercial) a terceiros.
*   **Obrigatório:** Qualquer uso, modificação ou redistribuição deve manter os créditos ao desenvolvedor original **João Victor Melo**. A atribuição deve ser preservada em todas as cópias, versões modificadas e trabalhos derivados.
