// Cada operação declara os campos que aceita e o tipo de cada um; o resto é recusado antes de
// qualquer consulta. Vem depois da autorização: quem não pode chamar a rota não recebe 400.
const isText = (value) => typeof value === 'string';
const isNames = (value) => Array.isArray(value) && value.every(isText);

const KINDS = new Map([
    ['text', isText],
    ['flag', (value) => typeof value === 'boolean'],
    // Vazio vale como porta não informada; o formulário devolve texto e o legado pode ter número.
    ['port', (value) => value === '' || ((isText(value) || Number.isInteger(value))
        && /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535)],
    ['list', Array.isArray],
    ['names', isNames],
    ['id', (value) => isText(value) && /^[a-f0-9]{24}$/i.test(value)],
    ['hours', (value) => Number.isFinite(value) && value >= 0],
    ['steps', (value) => isNames(value) && value.some((step) => step.trim())],
    ['date', (value) => isText(value) && /^\d{4}-\d{2}-\d{2}$/.test(value)],
    ['time', (value) => isText(value) && /^\d{2}:\d{2}$/.test(value)]
]);

const matches = (kind, value) => KINDS.get(kind)(value);
const refuse = (res, message) => res.status(400).json({ message });

// Motivo da recusa de um objeto frente ao contrato, ou null se ele serve.
const contractError = (data, fields) => {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return 'Formato inválido.';
    const contract = new Map(Object.entries(fields));
    const entries = Object.entries(data);
    if (entries.some(([name]) => !contract.has(name))) return 'A requisição tem campos não permitidos.';
    const invalid = entries.find(([name, value]) => !matches(contract.get(name), value));
    return invalid ? `Valor inválido no campo ${invalid[0]}.` : null;
};

const acceptBody = (fields, required = []) => (req, res, next) => {
    const body = req.body ?? {};
    const error = contractError(body, fields);
    if (error) return refuse(res, error);
    const sent = new Map(Object.entries(body));
    if (required.some((name) => !sent.get(name))) return refuse(res, 'Campos obrigatórios ausentes.');
    req.body = body;
    return next();
};

// Filtro vazio vale como ausente; parâmetros fora do contrato são ignorados, pois não gravam nada.
const acceptQuery = (fields) => (req, res, next) => {
    const invalid = Object.entries(fields).find(([name, kind]) => {
        const value = req.query[name]; // eslint-disable-line security/detect-object-injection
        return Boolean(value) && !matches(kind, value);
    });
    return invalid ? refuse(res, `Filtro inválido: ${invalid[0]}.`) : next();
};

const requireIds = (req, res, next) => (Object.values(req.params).every((value) => matches('id', value))
    ? next()
    : refuse(res, 'Identificador inválido.'));

module.exports = { acceptBody, acceptQuery, contractError, requireIds };
