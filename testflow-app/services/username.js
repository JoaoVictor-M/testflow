const User = require('../models/User');

const normalize = (part) => part.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Primeiro nome e último sobrenome; vazio se o nome não tiver letras nem números.
const baseUsername = (name = '') => {
    const parts = name.split(/\s+/).map(normalize).filter(Boolean);
    return parts.length > 1 ? `${parts[0]}.${parts.at(-1)}` : parts[0] ?? '';
};

const isVariantOf = (username, base) => username.startsWith(base) && /^\d*$/.test(username.slice(base.length));

// Usuário livre para o nome. A conta informada mantém o dela se já servir ao nome.
const usernameFor = async (name, account) => {
    const base = baseUsername(name);
    if (!base) return '';
    if (account?.username && isVariantOf(account.username, base)) return account.username;
    let username = base;
    for (let suffix = 1; await User.exists({ username }); suffix += 1) username = `${base}${suffix}`;
    return username;
};

const wasTaken = (error) => error.code === 11000 && Boolean(error.keyPattern?.username);

// Deriva o usuário do nome e grava; se outra escrita o tomar no meio, o índice único recusa e
// tenta o próximo.
const saveWithUsername = async (user, save) => {
    const current = { username: user.username };
    for (;;) {
        const username = await usernameFor(user.name, current);
        if (!username) throw new Error('O nome precisa ter letras ou números para gerar o usuário.');
        user.username = username;
        try {
            return await save();
        } catch (error) {
            if (!wasTaken(error)) throw error;
        }
    }
};

module.exports = { saveWithUsername, usernameFor };
