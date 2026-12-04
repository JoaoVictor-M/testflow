db = db.getSiblingDB('testflow-db');

// Provisiona o usuário de aplicação com privilégio mínimo quando informado no ambiente
// (executa apenas na primeira inicialização de um volume novo).
var appUser = process.env.MONGO_APP_USERNAME;
var appPassword = process.env.MONGO_APP_PASSWORD;
var rootUser = process.env.MONGO_INITDB_ROOT_USERNAME;
var validAppUser = /^[A-Za-z0-9._-]{3,64}$/;

if (appUser || appPassword) {
    if (!appUser || !appPassword) {
        print('>>> PRE-LOAD: ERRO: defina MONGO_APP_USERNAME e MONGO_APP_PASSWORD juntos.');
        quit(1);
    }
    if (!validAppUser.test(appUser)) {
        print('>>> PRE-LOAD: ERRO: MONGO_APP_USERNAME inválido (use 3 a 64 caracteres: letras, dígitos, ., _ ou -).');
        quit(1);
    }
    if (rootUser && appUser === rootUser) {
        print('>>> PRE-LOAD: ERRO: MONGO_APP_USERNAME deve ser distinto de MONGO_INITDB_ROOT_USERNAME.');
        quit(1);
    }
    if (appPassword.length < 16) {
        print('>>> PRE-LOAD: ERRO: MONGO_APP_PASSWORD deve ter pelo menos 16 caracteres.');
        quit(1);
    }
    if (db.getUser(appUser)) {
        print('>>> PRE-LOAD: Usuário de aplicação do MongoDB já existe.');
    } else {
        db.createUser({
            user: appUser,
            pwd: appPassword,
            roles: [{ role: 'readWrite', db: 'testflow-db' }]
        });
        print('>>> PRE-LOAD: Usuário de aplicação do MongoDB criado com permissão readWrite em testflow-db.');
    }
}

// No application account is created here: the first administrator is registered on the TestFlow
// setup screen, with a code issued on the server (see README, "Primeiro administrador").
