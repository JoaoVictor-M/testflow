// Comandos de quem opera o servidor, rodados dentro do contêiner. A saída padrão leva apenas o
// código; os avisos vão para a saída de erro.
const mongoose = require('mongoose');
const { getRuntimeConfig } = require('../config/runtime');

const printCode = (code, minutes) => {
    process.stderr.write(`Código válido por ${minutes} minutos e para um único uso. ` +
        'Um novo código substitui o anterior.\n');
    process.stdout.write(`${code}\n`);
};

const refuse = (reason) => {
    process.stderr.write(`${reason}\n`);
    process.exitCode = 1;
};

const withDatabase = async (command) => {
    try {
        await mongoose.connect(getRuntimeConfig().mongoUri, { serverSelectionTimeoutMS: 10000 });
        try {
            await command();
        } finally {
            await mongoose.disconnect();
        }
    } catch (error) {
        refuse(`Não foi possível emitir o código (${error.code ?? error.name}).`);
    }
};

module.exports = { printCode, refuse, withDatabase };
