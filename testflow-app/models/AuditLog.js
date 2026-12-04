const mongoose = require('mongoose');

const actorSchema = new mongoose.Schema({ name: String, username: String }, { _id: false });

const auditLogSchema = new mongoose.Schema({
    action: {
        type: String,
        enum: ['CREATE', 'UPDATE', 'DELETE'],
        required: true
    },
    entity: {
        type: String,
        required: true
    },
    entityId: {
        type: mongoose.Schema.Types.ObjectId,
        // A allowlist é um arquivo, sem documento a apontar.
        required() { return this.entity !== 'Allowlist'; }
    },
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        // Quem opera o servidor não tem conta: o evento leva só o retrato do autor.
        required() { return !this.actor?.name?.trim() && !this.actor?.username?.trim(); }
    },
    // Retrato de quem agiu, no momento do evento; registros anteriores não têm.
    actor: actorSchema,
    details: {
        type: mongoose.Schema.Types.Mixed,
        default: {}
    },
    createdAt: {
        type: Date,
        default: Date.now
    }
});

auditLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model('AuditLog', auditLogSchema);
