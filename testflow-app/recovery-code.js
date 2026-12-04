// Emite o código que redefine a senha de um Administrador, sem depender de e-mail:
//   docker compose exec backend-service node recovery-code.js <usuário>
const { RECOVERY_TTL_MINUTES, issueRecoveryCode } = require('./services/localRecovery');
const { printCode, refuse, withDatabase } = require('./services/operatorCommand');

const REFUSALS = new Map([
    ['notFound', 'Conta não encontrada: nenhum código é emitido.'],
    ['notAdmin', 'Só contas com perfil Administrador usam a recuperação local.']
]);

const username = process.argv[2]?.trim();

if (!username) {
    refuse('Informe o usuário da conta: node recovery-code.js <usuário>');
} else {
    withDatabase(async () => {
        const { outcome, code } = await issueRecoveryCode(username);
        if (outcome !== 'issued') return refuse(REFUSALS.get(outcome));
        return printCode(code, RECOVERY_TTL_MINUTES);
    });
}
