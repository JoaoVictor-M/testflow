// Campos cujo valor nunca vai para o log, qualquer que seja o conteúdo.
const SENSITIVE_KEY = /pass|token|secret|authorization|cookie|e-?mail|smtp|html|payload|body|buffer/i;
const EMAIL_IN_TEXT = /[^\s@<>"']+@[^\s@<>"']+/g;
const MAX_DEPTH = 5;
const MAX_STACK_FRAMES = 8;

// A mensagem de um erro pode trazer valores enviados pelo usuário (e-mail, trecho do corpo):
// o log guarda só o tipo, o código e os pontos da pilha.
const serializeError = (error) => ({
    name: error.name,
    code: error.code,
    stack: String(error.stack ?? '').split('\n').map((line) => line.trim())
        .filter((line) => line.startsWith('at ')).slice(0, MAX_STACK_FRAMES),
});

const sanitizeObject = (value, depth, ancestors) => {
    // ObjectId, Date e documentos do Mongoose definem a própria forma em JSON.
    if (typeof value.toJSON === 'function') return sanitize(value.toJSON(), depth + 1, ancestors);
    if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1, ancestors));
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
        [key, SENSITIVE_KEY.test(key) ? '[redacted]' : sanitize(item, depth + 1, ancestors)]));
};

// `ancestors` guarda só o caminho até o valor atual: referência circular vira '[omitido]', mas o
// mesmo objeto citado em dois lugares sai nos dois.
const sanitize = (value, depth = 0, ancestors = new Set()) => {
    if (typeof value === 'string') return value.replace(EMAIL_IN_TEXT, '[email]');
    if (value instanceof Error) return serializeError(value);
    if (value === null || typeof value !== 'object') return value;
    if (ancestors.has(value) || depth >= MAX_DEPTH) return '[omitido]';
    ancestors.add(value);
    try {
        return sanitizeObject(value, depth, ancestors);
    } finally {
        ancestors.delete(value);
    }
};

module.exports = { sanitize };
