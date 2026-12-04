const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true,
        maxlength: 100
    },
    username: {
        type: String,
        required: [true, 'O nome precisa ter letras ou números para gerar o usuário.'],
        unique: true,
        trim: true
    },
    email: {
        type: String,
        // Contas anteriores ao campo continuam editáveis; contas novas sempre o informam.
        required() {
            return this.isNew || this.isModified('email');
        },
        unique: true,
        trim: true,
        lowercase: true,
        // Só quando muda: um valor antigo fora do formato não pode travar outras gravações.
        validate: {
            validator(value) {
                return !this.isModified('email') || /^[^\s@]+@[^\s@]+$/.test(value);
            },
            message: 'Endereço de email inválido.'
        }
    },
    password: {
        type: String,
        required: true
    },
    role: {
        type: String,
        enum: ['admin', 'viewer', 'analyst'],
        default: 'viewer'
    },
    createdAt: {
        type: Date,
        default: Date.now
    },
    resetPasswordToken: String,
    resetPasswordExpires: Date,
    // Recuperação por código local: só o hash fica guardado.
    recoveryCodeHash: String,
    recoveryCodeExpires: Date,
    sessionVersion: {
        type: Number,
        default: 0
    }
});

// Hash password before saving
userSchema.pre('save', async function (next) {
    // Gravação repetida depois de uma recusa não pode gerar o hash do hash.
    if (!this.isModified('password') || this.password === this.$locals.passwordHash) return next();

    try {
        const salt = await bcrypt.genSalt(10);
        this.password = await bcrypt.hash(this.password, salt);
        this.$locals.passwordHash = this.password;
        next();
    } catch (err) {
        next(err);
    }
});

// Method to compare passwords
userSchema.methods.comparePassword = async function (candidatePassword) {
    return bcrypt.compare(candidatePassword, this.password);
};

module.exports = mongoose.model('User', userSchema);
