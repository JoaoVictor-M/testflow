// Código que o operador emite no servidor e o titular digita no navegador.
const crypto = require('crypto');

// Sem 0, O, 1 e I, que se confundem ao copiar.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const generateCode = () => Array.from({ length: 4 }, () => Array.from(
    { length: 5 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
).join('')).join('-');

// 100 bits aleatórios: um hash rápido basta, não há o que adivinhar por dicionário.
const hashCode = (code) => crypto.createHash('sha256')
    .update(code.toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .digest('hex');

// Comparação em tempo constante, feita aqui e não na consulta ao banco.
const matchesCode = (code, codeHash = '') => {
    const expected = Buffer.from(codeHash, 'hex');
    const actual = Buffer.from(hashCode(code), 'hex');
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
};

module.exports = { generateCode, hashCode, matchesCode };
