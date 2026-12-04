// Fila em memória para testes sem banco: guarda só o que continua pendente.
const PendingEmail = require('../../models/PendingEmail');

const fakeQueue = (mock) => {
    const queued = [];
    let nextId = 0;
    mock.method(PendingEmail, 'create', async (email) => {
        const entry = { _id: nextId += 1, ...email };
        queued.push(entry);
        return entry;
    });
    mock.method(PendingEmail, 'deleteOne', async ({ _id }) => {
        const index = queued.findIndex((entry) => entry._id === _id);
        if (index !== -1) queued.splice(index, 1);
    });
    mock.method(PendingEmail, 'updateOne', async ({ _id }, { $set }) => {
        Object.assign(queued.find((entry) => entry._id === _id), $set);
    });
    return queued;
};

module.exports = { fakeQueue };
