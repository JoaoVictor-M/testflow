const crypto = require('crypto');

const generatePassword = (length = 12) => {
    const charset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()";
    let password = "";
    for (let i = 0, n = charset.length; i < length; ++i) {
        password += charset.charAt(crypto.randomInt(0, n));
    }
    return password;
};

// Mesmos requisitos que as telas de senha mostram; 72 é o limite que o bcrypt considera.
const isAcceptablePassword = (password) => /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,72}$/
    .test(password);

module.exports = { generatePassword, isAcceptablePassword };
