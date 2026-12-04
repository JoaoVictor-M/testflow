const normalize = (part) => part.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Só antecipa o usuário que o nome vai gerar (primeiro nome e último sobrenome); quem grava é o servidor.
export const previewUsername = (name) => {
    const parts = name.split(/\s+/).map(normalize).filter(Boolean);
    return parts.length > 1 ? `${parts[0]}.${parts.at(-1)}` : parts[0] ?? '';
};
