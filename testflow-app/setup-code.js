// Emite o código de ativação da primeira configuração. Só roda dentro do contêiner:
//   docker compose exec backend-service node setup-code.js
// A saída padrão leva apenas o código; os avisos vão para a saída de erro.
const mongoose = require('mongoose');
const { getRuntimeConfig } = require('./config/runtime');
const { CODE_TTL_MINUTES, issueSetupCode } = require('./services/setup');

const main = async () => {
    await mongoose.connect(getRuntimeConfig().mongoUri, { serverSelectionTimeoutMS: 10000 });
    try {
        const code = await issueSetupCode();
        if (!code) {
            process.stderr.write('Esta instalação já foi configurada: nenhum código é emitido.\n');
            process.exitCode = 1;
            return;
        }
        process.stderr.write(`Código de ativação, válido por ${CODE_TTL_MINUTES} minutos e para um único uso. ` +
            'Um novo código substitui o anterior.\n');
        process.stdout.write(`${code}\n`);
    } finally {
        await mongoose.disconnect();
    }
};

main().catch((error) => {
    process.stderr.write(`Não foi possível emitir o código (${error.code ?? error.name}).\n`);
    process.exitCode = 1;
});
