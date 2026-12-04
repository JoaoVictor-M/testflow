// Emite o código de ativação da primeira configuração:
//   docker compose exec backend-service node setup-code.js
const { printCode, refuse, withDatabase } = require('./services/operatorCommand');
const { CODE_TTL_MINUTES, issueSetupCode } = require('./services/setup');

withDatabase(async () => {
    const code = await issueSetupCode();
    if (!code) return refuse('Esta instalação já foi configurada: nenhum código é emitido.');
    return printCode(code, CODE_TTL_MINUTES);
});
