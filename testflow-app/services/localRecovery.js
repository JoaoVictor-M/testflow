// Recuperação de uma conta de Administrador sem e-mail: quem autoriza é quem opera o servidor.
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const { generateCode, hashCode, matchesCode } = require('../utils/oneTimeCode');
const { logAudit } = require('./auditService');

const RECOVERY_TTL_MINUTES = 15;
// O operador não é uma conta do TestFlow.
const OPERATOR = { name: 'Operador do servidor' };

// Substitui o código anterior da conta.
const issueRecoveryCode = async (username) => {
    const account = await User.findOne({ username }, 'username role').lean();
    if (!account) return { outcome: 'notFound' };
    if (account.role !== 'admin') return { outcome: 'notAdmin' };

    const code = generateCode();
    await User.updateOne({ _id: account._id }, { $set: {
        recoveryCodeHash: hashCode(code),
        recoveryCodeExpires: new Date(Date.now() + RECOVERY_TTL_MINUTES * 60 * 1000)
    } });
    await logAudit('UPDATE', 'User', account._id, OPERATOR, {
        summary: `Código de recuperação local emitido para ${account.username}.`
    });
    return { outcome: 'issued', code };
};

// Troca a senha e gasta o código numa só gravação, que também encerra sessões e links anteriores.
const redeemRecoveryCode = async ({ username, code, newPassword }) => {
    const account = await User.findOne({ username }, 'recoveryCodeHash').lean();
    if (!account || !matchesCode(code, account.recoveryCodeHash)) return false;

    const password = await bcrypt.hash(newPassword, 10);
    const recovered = await User.findOneAndUpdate(
        {
            _id: account._id,
            role: 'admin',
            recoveryCodeHash: account.recoveryCodeHash,
            recoveryCodeExpires: { $gt: new Date() }
        },
        {
            $set: { password, resetPasswordToken: null, resetPasswordExpires: null },
            $unset: { recoveryCodeHash: '', recoveryCodeExpires: '' },
            $inc: { sessionVersion: 1 }
        },
        { new: true, projection: 'name username' }
    ).lean();
    if (!recovered) return false;

    await logAudit('UPDATE', 'User', recovered._id,
        { userId: recovered._id, name: recovered.name, username: recovered.username },
        { summary: 'Senha redefinida com código de recuperação local.' });
    return true;
};

module.exports = { RECOVERY_TTL_MINUTES, issueRecoveryCode, redeemRecoveryCode };
