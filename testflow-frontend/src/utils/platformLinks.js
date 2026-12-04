const MAX_LINK_LENGTH = 2048;

const hasControlChars = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const hasUnsafePercentEncoding = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] !== '%') continue;
    const hex = value.slice(i + 1, i + 3);
    if (hex.length !== 2 || !/^[0-9a-fA-F]{2}$/.test(hex)) return true;
    const byte = parseInt(hex, 16);
    if (byte <= 0x1f || byte === 0x7f || byte === 0x5c) return true;
    i += 2;
  }
  return false;
};

const extractRawPath = (rawUrl) => {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) return '';
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const pathStart = afterScheme.indexOf('/');
  if (pathStart === -1) return '/';
  const rest = afterScheme.slice(pathStart);
  const endIdx = rest.search(/[?#]/);
  return endIdx === -1 ? rest : rest.slice(0, endIdx);
};

const isUnsafeSegment = (segment) => {
  if (segment === '.' || segment === '..') return true;
  let current = segment;
  for (let pass = 0; pass < 2; pass += 1) {
    let decoded;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || hasControlChars(decoded)) {
      return true;
    }
    if (decoded === current) break;
    current = decoded;
  }
  return false;
};

const hasUnsafePathSegments = (rawUrl, parsedPathname) => {
  const rawPath = extractRawPath(rawUrl);
  for (const segment of rawPath.split('/')) {
    if (isUnsafeSegment(segment)) return true;
  }
  for (const segment of parsedPathname.split('/')) {
    if (isUnsafeSegment(segment)) return true;
  }
  return false;
};

const parseStrictHttpUrl = (rawUrl) => {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > MAX_LINK_LENGTH) return null;
  if (rawUrl !== rawUrl.trim() || /\s/.test(rawUrl) || rawUrl.includes('\\') || hasControlChars(rawUrl)) return null;
  if (hasUnsafePercentEncoding(rawUrl)) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  if (hasUnsafePathSegments(rawUrl, parsed.pathname)) return null;
  return parsed;
};

export const isSafeHttpUrl = (rawUrl) => {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && Boolean(parsed.hostname)
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
};

const matchesPlatformBaseUrl = (candidateUrl, baseUrl) => {
  if (candidateUrl.protocol !== baseUrl.protocol) return false;
  if (candidateUrl.hostname !== baseUrl.hostname) return false;
  if (candidateUrl.port !== baseUrl.port) return false;

  if (baseUrl.search) {
    if (candidateUrl.pathname !== baseUrl.pathname) return false;
    if (baseUrl.search.endsWith('=')) {
      if (!candidateUrl.search.startsWith(baseUrl.search)) return false;
      const value = candidateUrl.search.slice(baseUrl.search.length);
      return value.length > 0 && !value.startsWith('&') && !value.includes('&');
    }
    return candidateUrl.search.startsWith(`${baseUrl.search}&`) && candidateUrl.search.length > baseUrl.search.length + 1;
  }

  const basePathPrefix = baseUrl.pathname.endsWith('/') ? baseUrl.pathname : `${baseUrl.pathname}/`;
  if (!candidateUrl.pathname.startsWith(basePathPrefix)) return false;
  const pathRemainder = candidateUrl.pathname.slice(basePathPrefix.length);
  return pathRemainder.length > 0 || candidateUrl.search.length > 1;
};

export const composePlatformUrl = (rawBaseUrl, rawComplement) => {
  const baseUrl = parseStrictHttpUrl(typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : '');
  if (!baseUrl) {
    return { ok: false, message: 'Plataforma selecionada possui URL base inválida.' };
  }

  const complement = typeof rawComplement === 'string' ? rawComplement.trim() : '';
  if (!complement) {
    return { ok: false, message: 'Informe o identificador ou complemento do link.' };
  }
  if (/\s/.test(complement) || complement.includes('\\') || hasControlChars(complement) || hasUnsafePercentEncoding(complement)) {
    return { ok: false, message: 'O identificador/complemento contém caracteres inválidos.' };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(complement) || complement.startsWith('//')) {
    return { ok: false, message: 'Informe apenas o identificador/complemento, não uma URL completa.' };
  }

  let candidateRaw;
  if (baseUrl.search) {
    if (baseUrl.search.endsWith('=')) {
      if (complement.includes('&')) {
        return { ok: false, message: 'O identificador não pode conter parâmetros extras (&).' };
      }
      candidateRaw = `${baseUrl.href}${complement}`;
    } else {
      candidateRaw = `${baseUrl.href}&${complement.replace(/^&/, '')}`;
    }
  } else {
    const normalizedBase = baseUrl.pathname.endsWith('/')
      ? baseUrl.href
      : `${baseUrl.origin}${baseUrl.pathname}/${baseUrl.search}`;
    const cleanComplement = complement.startsWith('/') ? complement.slice(1) : complement;
    if (!cleanComplement) {
      return { ok: false, message: 'Informe o identificador ou complemento do link.' };
    }
    candidateRaw = `${normalizedBase}${cleanComplement}`;
  }

  const candidateUrl = parseStrictHttpUrl(candidateRaw);
  if (!candidateUrl || !matchesPlatformBaseUrl(candidateUrl, baseUrl)) {
    return { ok: false, message: 'O link resultante não é permitido pela plataforma selecionada.' };
  }

  return { ok: true, url: candidateUrl.href };
};

export const matchPlatformUrl = (rawLink, catalog) => {
  if (!rawLink || !catalog || typeof catalog !== 'object') return null;
  const candidateUrl = parseStrictHttpUrl(rawLink);
  if (!candidateUrl) return null;

  const entries = Object.entries(catalog)
    .map(([platform, rawBase]) => {
      const baseUrl = parseStrictHttpUrl(typeof rawBase === 'string' ? rawBase.trim() : '');
      return baseUrl ? { platform, baseUrl } : null;
    })
    .filter(Boolean)
    .sort((a, b) => {
      const aHasSearch = a.baseUrl.search.length > 0 ? 1 : 0;
      const bHasSearch = b.baseUrl.search.length > 0 ? 1 : 0;
      if (aHasSearch !== bHasSearch) return bHasSearch - aHasSearch;
      const pathDiff = b.baseUrl.pathname.length - a.baseUrl.pathname.length;
      if (pathDiff !== 0) return pathDiff;
      return b.baseUrl.href.length - a.baseUrl.href.length;
    });

  for (const { platform, baseUrl } of entries) {
    if (!matchesPlatformBaseUrl(candidateUrl, baseUrl)) continue;
    if (baseUrl.search) {
      const prefixLen = baseUrl.search.endsWith('=') ? baseUrl.search.length : baseUrl.search.length + 1;
      return {
        platform,
        complement: `${candidateUrl.search.slice(prefixLen)}${candidateUrl.hash}`,
      };
    }
    const basePathPrefix = baseUrl.pathname.endsWith('/') ? baseUrl.pathname : `${baseUrl.pathname}/`;
    const pathRemainder = candidateUrl.pathname.slice(basePathPrefix.length);
    return {
      platform,
      complement: `${pathRemainder}${candidateUrl.search}${candidateUrl.hash}`,
    };
  }
  return null;
};
