// Cada operação declara os campos que aceita e o tipo de cada um; o resto é recusado antes de
// qualquer consulta. Vem depois da autorização: quem não pode chamar a rota não recebe 400.
const isText = (value) => typeof value === 'string';
const isNames = (value) => Array.isArray(value) && value.every(isText);

const KINDS = new Map([
    ['text', isText],
    ['names', isNames],
    ['id', (value) => isText(value) && /^[a-f0-9]{24}$/i.test(value)],
    ['hours', (value) => Number.isFinite(value) && value >= 0],
    ['steps', (value) => isNames(value) && value.some((step) => step.trim())],
    ['date', (value) => isText(value) && /^\d{4}-\d{2}-\d{2}$/.test(value)],
    ['time', (value) => isText(value) && /^\d{2}:\d{2}$/.test(value)]
]);

const matches = (kind, value) => KINDS.get(kind)(value);
const refuse = (res, message) => res.status(400).json({ message });

const acceptBody = (fields, required = []) => {
    const contract = new Map(Object.entries(fields));
    return (req, res, next) => {
        const body = req.body ?? {};
        const entries = Object.entries(body);
        if (Array.isArray(body) || entries.some(([name]) => !contract.has(name))) {
            return refuse(res, 'A requisição tem campos não permitidos.');
        }
        const invalid = entries.find(([name, value]) => !matches(contract.get(name), value));
        if (invalid) return refuse(res, `Valor inválido no campo ${invalid[0]}.`);
        const sent = new Map(entries);
        if (required.some((name) => !sent.get(name))) return refuse(res, 'Campos obrigatórios ausentes.');
        req.body = body;
        return next();
    };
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

module.exports = { acceptBody, acceptQuery, requireIds };
