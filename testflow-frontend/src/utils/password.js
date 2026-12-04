export const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
// Acima disso o bcrypt ignora o restante.
export const PASSWORD_MAX_LENGTH = 72;
export const PASSWORD_HINT = 'Ao menos 8 caracteres, com maiúscula, minúscula, número e um destes: @ $ ! % * ? &';

// Motivo para não enviar a senha nova, ou texto vazio se ela serve.
export const passwordProblem = (password, confirmation) => {
    if (password !== confirmation) return 'As senhas não coincidem.';
    return PASSWORD_REGEX.test(password) ? '' : 'A senha não atende aos requisitos.';
};
